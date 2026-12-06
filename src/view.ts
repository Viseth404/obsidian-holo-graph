import { ItemView, Menu, Notice, TFile, debounce, getAllTags, normalizePath, type WorkspaceLeaf } from "obsidian";
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { DynamicLines, DynamicPoints, PointShape, ShellBuilder, createShellMaterial, radialTexture, toColor } from "./gl";
import {
  DAY_MS, FRONTMATTER_RE, TAU, add, edgeKey, front, hash01, lerpOnSphere, mentionRegExp, norm, randUnit, rnd,
  scale, sleep, sph, type Projected, type Vec3,
} from "./math";
import { MODES, MODE_KEYS, paletteFor, type ModeKey, type Palette } from "./modes";
import type HoloGraphPlugin from "./main";

export const VIEW_TYPE_HOLO_GRAPH = "holo-graph-view";

interface GraphNode {
  id: string;
  label: string;
  kind: "note" | "tag";
  file: TFile | null;
  /** Position from the force layout (Navigator, Sentinel). */
  home: Vec3;
  /** Position in the Architect blueprint. */
  bp: Vec3;
  /** Current drawn position, eased toward home or bp. */
  p: Vec3;
  v: Vec3;
  deg: number;
  age: number;
  group: string;
  sx: number;
  sy: number;
  z: number;
  hidden: boolean;
  /** Dragged into place by the user; the layout leaves it where it is. */
  pinned: boolean;
  /** Position inside its own cluster sphere (galaxy and cluster views). */
  local: Vec3;
  vl: Vec3;
  /** Index into `clusters`. */
  cluster: number;
}
interface GraphEdge { s: GraphNode; t: GraphNode; k: string }
interface Ghost { id: string; src: GraphNode; off: Vec3 }
interface Suggestion { s: GraphNode; t: GraphNode; why: string }
interface Spark { lat: number; lon: number; r: number; v: number }
interface Cluster {
  index: number;
  name: string;
  /** Id of the most linked note, used to find the cluster again after a rebuild. */
  hubId: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Galaxy position and radius before fitting to the screen. */
  rawCenter: Vec3;
  rawRadius: number;
  center: Vec3;
  radius: number;
  /** Screen position and radius from the last frame, for picking. */
  sx: number;
  sy: number;
  sr: number;
}
interface Bridge { a: Cluster; b: Cluster; count: number }
type ViewLevel = "sphere" | "galaxy" | "cluster";
interface ColorSet { rgb: THREE.Color; hot: THREE.Color; bgInner: THREE.Color; bgOuter: THREE.Color }

const colorSet = (): ColorSet => ({
  rgb: new THREE.Color(), hot: new THREE.Color(), bgInner: new THREE.Color(), bgOuter: new THREE.Color(),
});

const scratchRgb = { r: 0, g: 0, b: 0 };
/** "r,g,b" (0-255, sRGB) for canvas strings. */
const cssRgb = (c: THREE.Color): string => {
  c.getRGB(scratchRgb, THREE.SRGBColorSpace);
  return `${Math.round(scratchRgb.r * 255)},${Math.round(scratchRgb.g * 255)},${Math.round(scratchRgb.b * 255)}`;
};

const easeOutCubic = (x: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);

export class HoloGraphView extends ItemView {
  private plugin: HoloGraphPlugin;

  private nodes: GraphNode[] = [];
  private edges: GraphEdge[] = [];
  private ghosts: Ghost[] = [];
  private groups: string[] = [];
  private suggestions: Suggestion[] = [];
  private byId = new Map<string, GraphNode>();
  private edgeKeys = new Set<string>();
  private fresh = new Map<string, number>();
  private labelDeg = -1;
  private sparks: Spark[] = [];

  /* Three.js scene: `flip` mirrors z so the old projection math (viewer at -z) still holds. */
  private renderer: THREE.WebGLRenderer | null = null;
  private composer: EffectComposer | null = null;
  private bloom: UnrealBloomPass | null = null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(40, 1, 0.1, 50);
  private readonly flip = new THREE.Group();
  private readonly world = new THREE.Group();
  private readonly shellMaterial = createShellMaterial();
  private readonly edgeLines = new DynamicLines();
  private readonly nodePoints = new DynamicPoints();
  private readonly sparkPoints = new DynamicPoints(1024);
  private shellObjects: THREE.Object3D[] = [];
  private shellFull: THREE.Object3D | null = null;
  private shellLite: THREE.Object3D | null = null;
  private shellPanels: THREE.Object3D | null = null;
  private shellGrid: THREE.Object3D | null = null;
  private ringSpins: Array<{ object: THREE.Object3D; speed: number }> = [];
  private meridian: THREE.Line | null = null;
  private coreOuter: THREE.Sprite | null = null;
  private coreInner: THREE.Sprite | null = null;
  private textures: THREE.Texture[] = [];
  private readonly color = colorSet();
  private readonly targetColor = colorSet();
  private readonly clearColor = new THREE.Color();

  private rotY = 0;
  private rotX = -0.25;
  private targetY: number | null = null;
  private targetX: number | null = null;
  private zoom = 1;
  private zoomTarget = 1;
  private zoomBeforeFocus = 1;
  private focusZoomed = false;
  private introAt = -1e9;
  private modeAt = -1e9;
  private shownMode: ModeKey | null = null;
  private autoSpin = true;
  private idleAt = 0;
  private scanAt = performance.now();
  private cY = 1; private sY = 0; private cX = 1; private sX = 0;
  private R = 1; private CX = 0; private CY = 0;
  private W = 1; private H = 1;

  private hover: GraphNode | null = null;
  private dragNode: GraphNode | null = null;
  private hoverCluster: Cluster | null = null;
  private clusters: Cluster[] = [];
  private bridges: Bridge[] = [];
  private clusterShells: THREE.Group[] = [];
  private clusterFrames = 0;
  private level: ViewLevel = "sphere";
  private clusterIndex = -1;
  private clusterHub = "";
  private navEl!: HTMLElement;
  private focus: GraphNode | null = null;
  private query = "";
  private pathA: GraphNode | null = null;
  private pathB: GraphNode | null = null;
  private path: GraphNode[] = [];

  private layoutFrames = 0;
  private scanToken = 0;
  private scanning = false;
  private frames = 0;
  private fpsT = performance.now();
  private raf = 0;
  private resizeObserver: ResizeObserver | null = null;

  private canvas!: HTMLCanvasElement;
  private overlayCanvas!: HTMLCanvasElement;
  private overlay!: CanvasRenderingContext2D;
  private titleEl!: HTMLElement;
  private subEl!: HTMLElement;
  private clockEl!: HTMLElement;
  private statsEl!: HTMLElement;
  private abilityEl!: HTMLElement;
  private panelEl!: HTMLElement;
  private hintEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private modeButtons: HTMLButtonElement[] = [];

  private readonly requestRebuild = debounce(() => this.rebuildGraph(), 400, true);

  constructor(leaf: WorkspaceLeaf, plugin: HoloGraphPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string { return VIEW_TYPE_HOLO_GRAPH; }
  getDisplayText(): string { return "Holo graph"; }
  getIcon(): string { return "globe"; }

  private get mode(): ModeKey { return this.plugin.settings.mode; }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("holo-root");

    this.canvas = root.createEl("canvas", { cls: "holo-canvas" });
    this.overlayCanvas = root.createEl("canvas", { cls: "holo-overlay" });
    const overlay = this.overlayCanvas.getContext("2d");
    if (!overlay) throw new Error("Canvas 2D is not available");
    this.overlay = overlay;
    root.createDiv({ cls: "holo-scanlines" });

    const topLeft = root.createDiv({ cls: "holo-hud holo-top-left" });
    this.titleEl = topLeft.createDiv({ cls: "holo-big" });
    this.subEl = topLeft.createDiv({ cls: "holo-muted holo-sub" });
    const topRight = root.createDiv({ cls: "holo-hud holo-top-right" });
    this.clockEl = topRight.createDiv({ cls: "holo-big" });
    this.statsEl = topRight.createDiv({ cls: "holo-muted holo-stats" });

    const bar = root.createDiv({ cls: "holo-modes" });
    this.modeButtons = MODE_KEYS.map((key) => {
      const button = bar.createEl("button");
      button.createSpan({ text: MODES[key].label });
      button.createEl("small", { text: MODES[key].tagline });
      button.dataset.mode = key;
      button.addEventListener("click", () => { void this.setMode(key); });
      return button;
    });

    const ui = root.createDiv({ cls: "holo-ui" });
    const input = ui.createEl("input", { attr: { placeholder: "Search notes…", type: "text" } });
    input.addEventListener("input", () => { this.query = input.value.trim().toLowerCase(); });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && this.query) {
        const match = (n: GraphNode): boolean => n.label.toLowerCase().includes(this.query);
        const hit = this.visibleNodes().find(match) ?? (this.level === "cluster" ? this.nodes.find(match) : undefined);
        if (hit) this.clickNode(hit);
      }
      if (event.key === "Escape") {
        input.value = "";
        this.query = "";
        this.clearSelection();
      }
    });
    this.abilityEl = ui.createDiv({ cls: "holo-ability" });

    this.panelEl = root.createDiv({ cls: "holo-panel" });
    this.hintEl = root.createDiv({ cls: "holo-hud holo-bottom holo-muted" });
    this.navEl = root.createDiv({ cls: "holo-nav" });
    this.emptyEl = root.createDiv({ cls: "holo-empty" });
    this.emptyEl.createDiv({ cls: "holo-big", text: "No linked data" });
    this.emptyEl.createDiv({ cls: "holo-muted", text: "Create notes and connect them with [[links]] to light up the core." });

    this.initRenderer();
    this.buildShell();
    this.rebuildGraph();
    const threshold = this.plugin.settings.galaxyThreshold;
    if (threshold > 0 && this.nodes.length > threshold && this.clusters.length >= 2) this.level = "galaxy";
    this.applyMode(true);
    this.updateNav();
    this.bindPointer();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(root);
    this.resize();

    this.registerEvent(this.app.metadataCache.on("resolved", () => this.requestRebuild()));
    this.registerEvent(this.app.vault.on("create", () => this.requestRebuild()));
    this.registerEvent(this.app.vault.on("delete", () => this.requestRebuild()));
    this.registerEvent(this.app.vault.on("rename", () => this.requestRebuild()));
    this.registerInterval(window.setInterval(() => this.clockEl.setText(new Date().toTimeString().slice(0, 8)), 1000));
    if (this.plugin.settings.introAnimation) this.introAt = performance.now();
    this.raf = window.requestAnimationFrame(this.frame);
  }

  async onClose(): Promise<void> {
    this.scanToken++;
    window.cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.disposeShell();
    this.edgeLines.dispose();
    this.nodePoints.dispose();
    this.sparkPoints.dispose();
    this.shellMaterial.dispose();
    this.textures.forEach((texture) => texture.dispose());
    this.scene.traverse((object) => {
      if (object instanceof THREE.Sprite || object instanceof THREE.Line) (object.material as THREE.Material).dispose();
      if (object instanceof THREE.Line) (object.geometry as THREE.BufferGeometry).dispose();
    });
    this.composer?.dispose();
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
    this.renderer = null;
  }

  private initRenderer(): void {
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: "high-performance" });
    } catch {
      new Notice("Holo graph needs WebGL, which isn't available here.");
      return;
    }
    this.renderer = renderer;
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), this.plugin.settings.glow, 0.4, 0.12);
    composer.addPass(this.bloom);
    composer.addPass(new OutputPass());
    this.composer = composer;

    this.flip.scale.set(1, 1, -1);
    this.flip.add(this.world);
    this.scene.add(this.flip);
    this.world.add(this.edgeLines.object, this.sparkPoints.object, this.nodePoints.object);

    const glow = radialTexture([[0, "rgba(255,255,255,1)"], [0.35, "rgba(255,255,255,0.35)"], [1, "rgba(255,255,255,0)"]]);
    this.textures.push(glow);
    const sprite = (order: number): THREE.Sprite => {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glow, transparent: true, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false,
      }));
      s.renderOrder = order;
      this.scene.add(s);
      return s;
    };
    this.coreOuter = sprite(0);
    this.coreOuter.scale.setScalar(1.25);
    this.coreInner = sprite(0);
    this.coreInner.scale.setScalar(0.36);

    const points: Vec3[] = [];
    for (let k = 0; k <= 32; k++) points.push(sph(-Math.PI / 2 + (Math.PI * k) / 32, 0, 1.08));
    this.meridian = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(...p))),
      new THREE.LineBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false }),
    );
    this.meridian.frustumCulled = false;
    this.world.add(this.meridian);
  }

  /* ---------- modes and look ---------- */

  private async setMode(key: ModeKey): Promise<void> {
    this.plugin.settings.mode = key;
    await this.plugin.saveSettings();
    this.applyMode();
  }

  private palette(): Palette {
    return paletteFor(this.mode, this.plugin.settings.colors[this.mode]);
  }

  /** Applies colors and glow. Colors crossfade in the render loop unless `instant`. */
  private applyLook(instant = false): void {
    const palette = this.palette();
    this.contentEl.setCssProps({ "--holo-c": `rgb(${palette.rgb})` });
    this.targetColor.rgb.copy(toColor(palette.rgb));
    this.targetColor.hot.copy(toColor(palette.hot));
    this.targetColor.bgInner.copy(toColor(palette.bgInner));
    this.targetColor.bgOuter.copy(toColor(palette.bgOuter));
    if (instant) {
      for (const key of ["rgb", "hot", "bgInner", "bgOuter"] as const) this.color[key].copy(this.targetColor[key]);
    }
    const glow = this.plugin.settings.glow;
    if (this.bloom) {
      this.bloom.strength = glow;
      this.bloom.enabled = glow > 0;
    }
    this.nodePoints.setHalo(Math.min(1, glow));
  }

  private applyMode(initial = false): void {
    const mode = MODES[this.mode];
    if (!initial && this.shownMode !== this.mode) this.modeAt = performance.now();
    this.shownMode = this.mode;
    this.applyLook(initial);
    MODE_KEYS.forEach((key) => this.contentEl.toggleClass(`holo-mode-${key}`, key === this.mode));
    this.titleEl.setText(mode.label);
    this.subEl.setText(mode.sub);
    this.hintEl.setText(mode.hint);
    this.modeButtons.forEach((b) => b.toggleClass("is-active", b.dataset.mode === this.mode));
    this.abilityEl.empty();
    mode.abilities.forEach(([name, description]) => {
      const item = this.abilityEl.createDiv();
      item.createEl("b", { text: name });
      item.createSpan({ text: description });
    });
    this.clearSelection(true);
    this.scanAt = performance.now();
    if (this.mode === "architect") void this.scanSuggestions();
    this.updateEmpty();
    this.renderPanel();
  }

  /** Called by the plugin when settings change. `rebuild` is false for look-only changes. */
  onSettingsChanged(rebuild = true): void {
    if (rebuild) {
      this.buildShell();
      this.rebuildGraph();
      this.applyMode();
    } else if (this.shownMode !== this.mode) {
      this.applyMode();
    } else {
      this.applyLook();
    }
  }

  private clearSelection(silent = false): void {
    this.focus = null;
    this.pathA = null;
    this.pathB = null;
    this.path = [];
    this.zoomToFocus(false);
    if (!silent) this.renderPanel();
  }

  /** Zooms in on a focused note, or back to the previous zoom. */
  private zoomToFocus(on: boolean): void {
    if (on && this.plugin.settings.focusZoom) {
      if (!this.focusZoomed) this.zoomBeforeFocus = this.zoomTarget;
      this.focusZoomed = true;
      this.zoomTarget = Math.min(3, Math.max(this.zoomBeforeFocus * 1.5, 1.5));
    } else if (!on && this.focusZoomed) {
      this.focusZoomed = false;
      this.zoomTarget = this.zoomBeforeFocus;
    }
  }

  private resize(): void {
    const rect = this.contentEl.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.W = Math.max(1, rect.width);
    this.H = Math.max(1, rect.height);
    this.overlayCanvas.width = this.W * dpr;
    this.overlayCanvas.height = this.H * dpr;
    this.overlay.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.renderer && this.composer) {
      this.renderer.setPixelRatio(dpr);
      this.renderer.setSize(this.W, this.H, false);
      this.composer.setPixelRatio(dpr);
      this.composer.setSize(this.W, this.H);
    }
    this.nodePoints.setPixelRatio(dpr);
    this.sparkPoints.setPixelRatio(dpr);
    (this.shellMaterial.uniforms.uResolution.value as THREE.Vector2).set(this.W, this.H);
  }

  /* ---------- hologram geometry ---------- */

  private disposeShell(): void {
    for (const object of this.shellObjects) {
      this.world.remove(object);
      object.traverse((child) => { if (child instanceof THREE.LineSegments) (child.geometry as THREE.BufferGeometry).dispose(); });
    }
    this.shellObjects = [];
    this.ringSpins = [];
  }

  private buildShell(): void {
    this.disposeShell();
    const d = Math.max(0.2, this.plugin.settings.density);
    const lines = (builder: ShellBuilder, parent: THREE.Object3D = this.world): THREE.LineSegments => {
      const object = new THREE.LineSegments(builder.build(), this.shellMaterial);
      object.frustumCulled = false;
      parent.add(object);
      if (parent === this.world) this.shellObjects.push(object);
      return object;
    };

    const full = new ShellBuilder(), lite = new ShellBuilder();
    for (let i = 0; i < Math.round(950 * d); i++) {
      const r = rnd(0.72, 1.04), lat = Math.asin(rnd(-0.98, 0.98)), lon = rnd(0, TAU);
      const alongLat = Math.random() < 0.55, len = rnd(0.03, Math.random() < 0.15 ? 0.6 : 0.18);
      const pts: Vec3[] = [];
      for (let k = 0; k <= 5; k++) {
        const f = (k / 5) * len;
        pts.push(alongLat ? sph(lat, lon + f, r) : sph(lat + f, lon, r));
      }
      const phase = rnd(0, TAU), speed = rnd(0.5, 3), width = rnd(0.6, 1.8);
      full.polyline(pts, phase, speed, 0.5 + 0.4 * width);
      if (i % 3 === 0) lite.polyline(pts, phase, 0, 0.55);
    }
    this.shellFull = lines(full);
    this.shellLite = lines(lite);

    const panels = new ShellBuilder();
    for (let i = 0; i < Math.round(60 * d); i++) {
      const lat = Math.asin(rnd(-0.85, 0.85)), lon = rnd(0, TAU), r = rnd(0.95, 1.12);
      const w = rnd(0.04, 0.12), h = rnd(0.05, 0.2), phase = rnd(0, TAU);
      const c = sph(lat, lon, r);
      const east: Vec3 = [-Math.sin(lon), 0, Math.cos(lon)];
      const north: Vec3 = [-Math.sin(lat) * Math.cos(lon), Math.cos(lat), -Math.sin(lat) * Math.sin(lon)];
      const P = (a: number, b: number): Vec3 => add(c, add(scale(east, a * w), scale(north, b * h)));
      panels.polyline([P(-1, -1), P(1, -1), P(1, 1), P(-1, 1), P(-1, -1)], phase, 1.3, 0.7);
      const rungs = 2 + Math.floor(Math.random() * 5);
      for (let k = 1; k < rungs; k++) {
        const b = -1 + (2 * k) / rungs;
        panels.segment(P(-1, b), P(1, b), phase, 1.3, 0.7);
      }
    }
    this.shellPanels = lines(panels);

    const grid = new ShellBuilder(), rad = Math.PI / 180;
    for (let la = -75; la <= 75; la += 15) {
      const pts: Vec3[] = [];
      for (let lo = 0; lo <= 360; lo += 10) pts.push(sph(la * rad, lo * rad, 1.02));
      grid.polyline(pts, 0, 0, 0.4);
    }
    for (let lo = 0; lo < 360; lo += 20) {
      const pts: Vec3[] = [];
      for (let la = -90; la <= 90; la += 10) pts.push(sph(la * rad, lo * rad, 1.02));
      grid.polyline(pts, 0, 0, 0.4);
    }
    this.shellGrid = lines(grid);

    [0.55, 0.47, 0.4, 0.3, 0.18].forEach((r, i) => {
      const gaps = 3 + (i % 3), arcs = new ShellBuilder();
      for (let g = 0; g < gaps; g++) {
        const a0 = (g * TAU) / gaps, len = (TAU / gaps) * 0.72, pts: Vec3[] = [];
        for (let k = 0; k <= 24; k++) {
          const a = a0 + (len * k) / 24;
          pts.push([Math.cos(a) * r, Math.sin(a) * r, 0]);
        }
        arcs.polyline(pts, 0, 0, r < 0.25 ? 1.3 : 0.9);
      }
      const tiltZ = new THREE.Group(), tiltX = new THREE.Group();
      tiltZ.rotation.z = rnd(-1.2, 1.2);
      tiltX.rotation.x = rnd(-1.2, 1.2);
      tiltZ.add(tiltX);
      this.world.add(tiltZ);
      this.shellObjects.push(tiltZ);
      this.ringSpins.push({ object: lines(arcs, tiltX), speed: (i % 2 ? -1 : 1) * rnd(0.2, 0.7) });
    });

    this.sparks = Array.from({ length: Math.round(150 * d) }, () => ({
      lat: Math.asin(rnd(-1, 1)), lon: rnd(0, TAU), r: rnd(0.9, 1.3), v: rnd(0.001, 0.004),
    }));
  }

  /* ---------- vault data ---------- */

  private rebuildGraph(): void {
    const settings = this.plugin.settings;
    const cache = this.app.metadataCache;
    const now = Date.now();
    const excluded = new Set(settings.excludeFolders.split(",").map((x) => x.trim()).filter(Boolean));
    const files = this.app.vault.getMarkdownFiles()
      .filter((f) => !f.path.split("/").slice(0, -1).some((segment) => excluded.has(segment)));

    const previous = this.byId;
    const byId = new Map<string, GraphNode>();
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const keys = new Set<string>();

    const addNode = (id: string, label: string, kind: GraphNode["kind"], file: TFile | null): GraphNode => {
      const existing = byId.get(id);
      if (existing) return existing;
      const old = previous.get(id);
      const pin = this.plugin.settings.pins[id];
      const home: Vec3 = pin ? norm([...pin]) : old ? old.home : randUnit();
      const node: GraphNode = {
        id, label, kind, file, home, bp: [0, 1, 0], p: old ? old.p : [...home], v: [0, 0, 0],
        deg: 0, age: 0, group: "other", sx: 0, sy: 0, z: 0, hidden: false, pinned: pin !== undefined,
        local: pin ? norm([...pin]) : old ? old.local : randUnit(), vl: [0, 0, 0], cluster: -1,
      };
      byId.set(id, node);
      nodes.push(node);
      return node;
    };
    const link = (a: GraphNode | undefined, b: GraphNode | undefined): void => {
      if (!a || !b || a === b) return;
      const k = edgeKey(a.id, b.id);
      if (keys.has(k)) return;
      keys.add(k);
      edges.push({ s: a, t: b, k });
      a.deg++;
      b.deg++;
    };

    const fileTags = new Map<string, string[]>();
    const tagCount = new Map<string, number>();
    for (const file of files) {
      const node = addNode(file.path, file.basename, "note", file);
      node.age = Math.max(0, Math.floor((now - file.stat.mtime) / DAY_MS));
      const fileCache = cache.getFileCache(file);
      const tags = fileCache ? [...new Set((getAllTags(fileCache) ?? []).map((t) => t.replace(/^#/, "")))] : [];
      fileTags.set(file.path, tags);
      tags.forEach((t) => tagCount.set(t, (tagCount.get(t) ?? 0) + 1));
    }

    const resolved = cache.resolvedLinks;
    for (const src in resolved) {
      for (const dst in resolved[src]) link(byId.get(src), byId.get(dst));
    }
    if (settings.showTags) {
      for (const file of files) {
        (fileTags.get(file.path) ?? []).forEach((tag) => link(byId.get(file.path), addNode(`tag:${tag}`, `#${tag}`, "tag", null)));
      }
    }

    const ghosts: Ghost[] = [];
    const unresolved = cache.unresolvedLinks;
    for (const src in unresolved) {
      const node = byId.get(src);
      if (!node) continue;
      for (const text in unresolved[src]) {
        if (ghosts.length >= 80) break;
        ghosts.push({ id: text, src: node, off: scale([hash01(text, 1) - 0.5, hash01(text, 2) - 0.5, hash01(text, 3) - 0.5], 0.4) });
      }
    }

    // Blueprint group: the note's most specific tag, or its parent folder.
    const total = files.length || 1;
    for (const node of nodes) {
      if (node.kind === "tag") { node.group = "tags"; continue; }
      const tags = fileTags.get(node.id) ?? [];
      if (tags.length) {
        const specific = tags.filter((t) => (tagCount.get(t) ?? 0) < total * 0.8);
        const pool = specific.length ? specific : tags;
        node.group = "#" + pool.reduce((a, b) => ((tagCount.get(a) ?? 0) <= (tagCount.get(b) ?? 0) ? a : b));
      } else {
        const parts = node.id.split("/");
        node.group = parts.length > 1 ? parts[parts.length - 2] ?? "root" : "root";
      }
    }
    const sizes = new Map<string, number>();
    nodes.forEach((n) => sizes.set(n.group, (sizes.get(n.group) ?? 0) + 1));
    const top = [...sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 7).map((e) => e[0]);
    nodes.forEach((n) => { if (!top.includes(n.group)) n.group = "other"; });
    this.groups = top.concat(nodes.some((n) => n.group === "other") && !top.includes("other") ? ["other"] : []);

    this.nodes = nodes;
    this.edges = edges;
    this.edgeKeys = keys;
    this.byId = byId;
    this.ghosts = ghosts;
    this.layoutBlueprint();
    this.computeClusters();
    this.buildClusterShells();
    if (this.level === "cluster") {
      const hub = byId.get(this.clusterHub);
      const found = this.clusters.find((c) => c.hubId === this.clusterHub) ?? (hub ? this.clusters[hub.cluster] : undefined);
      if (found) this.clusterIndex = found.index;
      else this.level = "galaxy";
    }
    if (this.level !== "sphere" && this.clusters.length < 2) this.level = "sphere";
    if (this.navEl) this.updateNav();

    if (this.focus && !byId.has(this.focus.id)) this.focus = null;
    if ((this.pathA && !byId.has(this.pathA.id)) || (this.pathB && !byId.has(this.pathB.id))) {
      this.pathA = this.pathB = null;
      this.path = [];
    }
    if (this.pathA && this.pathB) {
      this.pathA = byId.get(this.pathA.id) ?? null;
      this.pathB = byId.get(this.pathB.id) ?? null;
      this.path = this.findPath(this.pathA, this.pathB);
    }

    this.layoutFrames = previous.size ? 240 : 700;
    this.clusterFrames = previous.size ? 240 : 700;
    const sorted = [...nodes].sort((a, b) => b.deg - a.deg);
    this.labelDeg = nodes.length > 120 ? (sorted[40]?.deg ?? 0) : -1;
    this.updateEmpty();
    if (this.mode === "architect") void this.scanSuggestions();
    else this.renderPanel();
  }

  private layoutBlueprint(): void {
    const G = this.groups.length || 1;
    this.groups.forEach((group, gi) => {
      const members = this.nodes.filter((n) => n.group === group);
      const lat = (G > 1 ? 0.95 - gi * (1.9 / (G - 1)) : 0) * 0.85;
      members.forEach((n, j) => { n.bp = sph(lat, gi * 0.7 + (j * TAU) / members.length, 1); });
    });
  }

  private visibleNodes(): GraphNode[] {
    const hideOrphans = !this.plugin.settings.showOrphans && this.mode !== "sentinel";
    return this.nodes.filter((n) =>
      !(hideOrphans && n.deg === 0) && (this.level !== "cluster" || n.cluster === this.clusterIndex));
  }

  private updateEmpty(): void {
    this.emptyEl?.toggleClass("is-visible", this.edges.length === 0 && this.mode !== "sentinel");
  }

  private async scanSuggestions(): Promise<void> {
    const token = ++this.scanToken;
    this.scanning = true;
    this.suggestions = [];
    this.renderPanel();

    const targets = this.nodes
      .filter((n) => n.file && n.label.length >= 4)
      .map((n) => ({ node: n, re: mentionRegExp(n.label, "iu") }));
    const sources = this.nodes
      .filter((n) => n.file)
      .sort((a, b) => a.age - b.age)
      .slice(0, this.plugin.settings.maxScan);

    const found: Suggestion[] = [];
    let scanned = 0;
    for (const src of sources) {
      if (token !== this.scanToken || !src.file) return;
      let text: string;
      try { text = await this.app.vault.cachedRead(src.file); } catch { continue; }
      const body = text
        .replace(FRONTMATTER_RE, "")
        .replace(/\[\[[^\]]*\]\]/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/^#.*$/m, " ");
      for (const { node: target, re } of targets) {
        if (target === src || this.edgeKeys.has(edgeKey(src.id, target.id))) continue;
        const match = re.exec(body);
        if (!match) continue;
        const start = match.index + (match[1]?.length ?? 0);
        const word = match[2] ?? "";
        const snippet = body.slice(Math.max(0, start - 28), start + word.length + 28).replace(/\s+/g, " ").trim();
        found.push({ s: src, t: target, why: `…${snippet}…` });
        if (found.length >= 40) break;
      }
      if (found.length >= 40) break;
      if (++scanned % 40 === 0) await sleep(0);
    }
    if (token !== this.scanToken) return;
    this.suggestions = found;
    this.scanning = false;
    this.renderPanel();
  }

  /** Shortest chain of links between two notes (breadth-first search). */
  private findPath(a: GraphNode | null, b: GraphNode | null): GraphNode[] {
    if (!a || !b) return [];
    const adjacency = new Map<GraphNode, GraphNode[]>(this.nodes.map((n) => [n, []]));
    this.edges.forEach((e) => { adjacency.get(e.s)?.push(e.t); adjacency.get(e.t)?.push(e.s); });
    const prev = new Map<GraphNode, GraphNode | null>([[a, null]]);
    const queue: GraphNode[] = [a];
    while (queue.length) {
      const n = queue.shift();
      if (!n || n === b) break;
      for (const m of adjacency.get(n) ?? []) {
        if (!prev.has(m)) { prev.set(m, n); queue.push(m); }
      }
    }
    if (!prev.has(b)) return [];
    const out: GraphNode[] = [];
    for (let n: GraphNode | null | undefined = b; n; n = prev.get(n)) out.unshift(n);
    return out;
  }

  private neighbors(n: GraphNode): Set<GraphNode> {
    const out = new Set<GraphNode>();
    this.edges.forEach((e) => { if (e.s === n) out.add(e.t); else if (e.t === n) out.add(e.s); });
    return out;
  }

  /* ---------- actions that change the vault ---------- */

  private async acceptSuggestion(suggestion: Suggestion): Promise<void> {
    const file = suggestion.s.file, target = suggestion.t.file;
    if (!file || !target) return;
    const fileManager = this.app.fileManager;
    try {
      await this.app.vault.process(file, (text) => {
        const frontmatterLength = (text.match(FRONTMATTER_RE) ?? [""])[0].length;
        const re = mentionRegExp(suggestion.t.label, "giu");
        re.lastIndex = frontmatterLength;
        let match: RegExpExecArray | null;
        while ((match = re.exec(text))) {
          const index = match.index + (match[1]?.length ?? 0);
          const before = text.slice(0, index);
          const lineStart = before.lastIndexOf("\n") + 1;
          const insideLink = before.lastIndexOf("[[") > before.lastIndexOf("]]");
          const insideCode = (before.slice(lineStart).split("`").length - 1) % 2 === 1;
          const onHeading = text.charAt(lineStart) === "#";
          if (insideLink || insideCode || onHeading) continue;
          const original = match[2] ?? "";
          const alias = original === target.basename ? undefined : original;
          const markdownLink = fileManager.generateMarkdownLink(target, file.path, undefined, alias);
          return text.slice(0, index) + markdownLink + text.slice(index + original.length);
        }
        return `${text.replace(/\s*$/, "")}\n\n${fileManager.generateMarkdownLink(target, file.path)}\n`;
      });
      this.fresh.set(edgeKey(suggestion.s.id, suggestion.t.id), performance.now());
      this.suggestions = this.suggestions.filter((x) => x !== suggestion);
      new Notice(`Linked ${suggestion.s.label} → ${suggestion.t.label}`);
      this.renderPanel();
    } catch (error) {
      new Notice(`Could not add the link: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async forge(base: GraphNode): Promise<void> {
    const fileManager = this.app.fileManager;
    const folder = base.file?.parent ? base.file.parent.path : fileManager.getNewFileParent("").path;
    const prefix = folder && folder !== "/" ? `${folder}/` : "";
    let index = 1;
    let path: string;
    do { path = normalizePath(`${prefix}New idea ${index}.md`); index++; } while (this.app.vault.getAbstractFileByPath(path));
    const name = path.split("/").pop()?.replace(/\.md$/, "") ?? "New idea";
    const backLink = base.file ? fileManager.generateMarkdownLink(base.file, path) : base.label;
    try {
      const file = await this.app.vault.create(path, `Forged from ${backLink}\n\n`);
      this.fresh.set(edgeKey(file.path, base.id), performance.now());
      await this.app.workspace.getLeaf("tab").openFile(file);
      new Notice(`Forged "${name}" from ${base.label}`);
    } catch (error) {
      new Notice(`Could not forge the note: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async createMissing(ghost: Ghost): Promise<void> {
    const name = (ghost.id.split("#")[0] ?? "").split("|")[0]?.trim() ?? "";
    const source = ghost.src.file;
    if (!name || !source) return;
    let path = name.endsWith(".md") ? name : `${name}.md`;
    if (!name.includes("/")) {
      const parent = this.app.fileManager.getNewFileParent(source.path).path;
      path = (parent && parent !== "/" ? `${parent}/` : "") + path;
    }
    path = normalizePath(path);
    try {
      const dir = path.split("/").slice(0, -1).join("/");
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir);
      const file = await this.app.vault.create(path, `Linked from ${this.app.fileManager.generateMarkdownLink(source, path)}\n\n`);
      new Notice(`Created ${file.basename}`);
    } catch (error) {
      new Notice(`Could not create the note: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private openNode(node: GraphNode | null): void {
    if (!node) return;
    if (node.file) void this.app.workspace.getLeaf("tab").openFile(node.file);
    else this.setFocus(node);
  }

  /* ---------- side panel ---------- */

  private renderPanel(): void {
    const panel = this.panelEl;
    if (!panel) return;
    panel.empty();
    const settings = this.plugin.settings;

    const row = (parent: HTMLElement, label: string, right: HTMLElement | null, onClick?: () => void): HTMLElement => {
      const el = parent.createDiv({ cls: onClick ? "holo-row is-clickable" : "holo-row" });
      el.createSpan({ text: label, cls: "holo-row-label" });
      if (right) el.appendChild(right);
      if (onClick) el.addEventListener("click", onClick);
      return el;
    };
    const pill = (text: string): HTMLElement => createSpan({ cls: "holo-pill", text });
    const button = (text: string, onClick: () => void): HTMLElement => {
      const el = createEl("button", { cls: "holo-button", text });
      el.addEventListener("click", (event) => { event.stopPropagation(); onClick(); });
      return el;
    };
    const subheading = (text: string): void => { panel.createEl("h4", { text }); };
    const muted = (text: string): void => { panel.createDiv({ cls: "holo-muted", text }); };
    const ageText = (n: GraphNode): string => (n.age ? `${n.age}d` : "Today");

    if (this.level === "galaxy") {
      panel.createEl("h3", { text: `Galaxy · ${this.clusters.length} groups` });
      muted("Notes that link to each other a lot form a group. Click one to fly in.");
      this.clusters.forEach((c) => row(panel, c.name, pill(String(c.nodes.length)), () => this.enterCluster(c.index)));
      subheading(MODES[this.mode].label);
    }

    if (this.mode === "navigator") {
      panel.createEl("h3", { text: "Pathfinder" });
      if (!this.pathA) muted("Click a note on the sphere to set the start.");
      else if (!this.pathB) panel.createDiv({ text: `From ${this.pathA.label}. Click a destination.` });
      else if (!this.path.length) panel.createDiv({ text: `No route from ${this.pathA.label} to ${this.pathB.label}.` });
      else {
        muted(`${this.path.length - 1} hops`);
        this.path.forEach((n, i) => row(panel, `${i ? "↳ " : "◉ "}${n.label}`, button("Open", () => this.openNode(n)), () => this.flyTo(n)));
      }
      if (this.pathA) panel.createDiv({ cls: "holo-actions" }).appendChild(button("Clear route", () => this.clearSelection()));

      subheading(`Briefing · last ${settings.briefingDays} days`);
      const recent = this.nodes.filter((n) => n.file && n.age <= settings.briefingDays).sort((a, b) => a.age - b.age).slice(0, 12);
      if (!recent.length) muted("Nothing edited recently.");
      recent.forEach((n) => row(panel, n.label, pill(ageText(n)), () => this.flyTo(n)));

      subheading("Top hubs");
      [...this.nodes].filter((n) => n.deg).sort((a, b) => b.deg - a.deg).slice(0, 3)
        .forEach((n) => row(panel, n.label, pill(`${n.deg} links`), () => this.flyTo(n)));
    }

    if (this.mode === "sentinel") {
      const orphans = this.nodes.filter((n) => n.deg === 0 && n.file);
      const stale = this.nodes.filter((n) => n.file && n.age >= settings.decayDays).sort((a, b) => b.age - a.age);
      const N = Math.max(1, this.nodes.length);
      const score = Math.max(0, Math.round(100 - (orphans.length / N) * 60 - Math.min(30, this.ghosts.length * 3) - (stale.length / N) * 20));
      panel.createEl("h3", { text: `Integrity ${score}%` });

      subheading(`Orphans · ${orphans.length}`);
      if (!orphans.length) muted("None. Every note is connected.");
      orphans.slice(0, 15).forEach((n) => row(panel, n.label, button("Open", () => this.openNode(n)), () => this.setFocus(n)));

      subheading(`Broken links · ${this.ghosts.length}`);
      if (!this.ghosts.length) muted("None. Every link resolves.");
      this.ghosts.slice(0, 15).forEach((g) => row(panel, `${g.src.label} → ${g.id}`, button("Create", () => { void this.createMissing(g); }), () => this.setFocus(g.src)));

      subheading(`Decaying · ${stale.length}`);
      if (!stale.length) muted(`Nothing older than ${settings.decayDays} days.`);
      stale.slice(0, 15).forEach((n) => row(panel, n.label, pill(`${n.age}d`), () => this.setFocus(n)));
    }

    if (this.mode === "architect") {
      panel.createEl("h3", { text: this.scanning ? "Scanning for mentions…" : `Suggested links · ${this.suggestions.length}` });
      if (!this.scanning && !this.suggestions.length) muted("No unlinked mentions found.");
      this.suggestions.slice(0, 20).forEach((s) => {
        const el = panel.createDiv({ cls: "holo-row is-clickable" });
        const label = el.createDiv({ cls: "holo-row-label" });
        label.createDiv({ text: `${s.s.label} ⇢ ${s.t.label}` });
        label.createDiv({ cls: "holo-muted", text: s.why });
        el.appendChild(button("Link", () => { void this.acceptSuggestion(s); }));
        el.addEventListener("click", () => this.setFocus(s.s));
      });

      subheading("Forge");
      const base = this.focus;
      if (base) {
        panel.createDiv({ text: `Base: ${base.label}` });
        panel.createDiv({ cls: "holo-actions" }).appendChild(button("Forge linked note", () => { void this.forge(base); }));
      } else muted("Click a note to forge a new one linked to it.");

      subheading("Blueprint rings");
      this.groups.forEach((g) => row(panel, g, pill(String(this.nodes.filter((n) => n.group === g).length)), undefined));
    }
  }

  /* ---------- rendering ---------- */

  /** One step of a force layout on the unit sphere: notes repel, links attract. */
  private layoutStep(): void {
    if (this.layoutFrames > 0) {
      this.layoutFrames--;
      this.relax(this.nodes, this.edges, "home");
    }
    if (this.clusterFrames > 0) {
      this.clusterFrames--;
      for (const c of this.clusters) this.relax(c.nodes, c.edges, "local");
    }
  }

  /** Runs the force layout on `nodes`, moving either their whole-sphere or their cluster position. */
  private relax(nodes: GraphNode[], edges: GraphEdge[], key: "home" | "local"): void {
    const N = nodes.length;
    if (N < 2) return;
    const F: Vec3[] = nodes.map(() => [0, 0, 0]);
    const repulsion = 0.5 / N;
    const index = new Map(nodes.map((n, i) => [n, i]));
    const push = (i: number, j: number): void => {
      const a = nodes[i][key], b = nodes[j][key], fi = F[i], fj = F[j];
      const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
      const f = repulsion / (dx * dx + dy * dy + dz * dz + 1e-4);
      fi[0] += dx * f; fi[1] += dy * f; fi[2] += dz * f;
      fj[0] -= dx * f; fj[1] -= dy * f; fj[2] -= dz * f;
    };
    if (N <= 500) {
      for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) push(i, j);
    } else {
      for (let i = 0; i < N; i++) {
        for (let k = 0; k < 24; k++) { const j = Math.floor(Math.random() * N); if (j !== i) push(i, j); }
      }
    }
    const springLength = Math.min(0.9, 1.4 * Math.sqrt((4 * Math.PI) / N));
    for (const e of edges) {
      const i = index.get(e.s), j = index.get(e.t);
      if (i === undefined || j === undefined) continue;
      const fi = F[i], fj = F[j], a = e.s[key], b = e.t[key];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const len = Math.hypot(dx, dy, dz) || 1e-3, f = ((len - springLength) * 0.06) / len;
      fi[0] += dx * f; fi[1] += dy * f; fi[2] += dz * f;
      fj[0] -= dx * f; fj[1] -= dy * f; fj[2] -= dz * f;
    }
    nodes.forEach((n, i) => {
      const f = F[i];
      const v = key === "home" ? n.v : n.vl;
      if (n.pinned || n === this.dragNode) { v[0] = v[1] = v[2] = 0; return; }
      for (let k = 0; k < 3; k++) v[k] = Math.max(-0.04, Math.min(0.04, (v[k] + f[k]) * 0.6));
      n[key] = norm(add(n[key], v));
    });
  }

  private project(p: Vec3): Projected {
    const x1 = p[0] * this.cY + p[2] * this.sY, z1 = -p[0] * this.sY + p[2] * this.cY;
    const y2 = p[1] * this.cX - z1 * this.sX, z2 = p[1] * this.sX + z1 * this.cX;
    const s = 3.2 / (3.2 + z2);
    return [this.CX + x1 * this.R * s, this.CY - y2 * this.R * s, z2];
  }

  /** Rotates a sphere point into view space (x right, y up, z away from the viewer). */
  private toView(p: Vec3): Vec3 {
    const x1 = p[0] * this.cY + p[2] * this.sY, z1 = -p[0] * this.sY + p[2] * this.cY;
    return [x1, p[1] * this.cX - z1 * this.sX, p[1] * this.sX + z1 * this.cX];
  }

  /** Inverse of toView. */
  private fromView(v: Vec3): Vec3 {
    const y = v[1] * this.cX + v[2] * this.sX, z1 = -v[1] * this.sX + v[2] * this.cX;
    return [v[0] * this.cY - z1 * this.sY, y, v[0] * this.sY + z1 * this.cY];
  }

  /** The point on the front of the sphere under a screen position, or null outside the sphere. */
  private screenToSphere(x: number, y: number): Vec3 | null {
    const u = (x - this.CX) / this.R, v = (this.CY - y) / this.R, a = u * u + v * v, r = 0.93;
    // Ray from the camera (3.2 in front of the center): x = u·k, y = v·k, z = 3.2·(k - 1).
    const A = a + 10.24, B = -20.48, Cq = 10.24 - r * r, disc = B * B - 4 * A * Cq;
    if (disc < 0) return null;
    const k = (-B - Math.sqrt(disc)) / (2 * A);
    return norm(this.fromView([u * k, v * k, 3.2 * (k - 1)]));
  }

  /**
   * Moves a dragged note. On the front it follows the cursor exactly; past the edge it keeps
   * rolling around the sphere, so a note can be dragged all the way to the back.
   */
  private dragTo(n: GraphNode, x: number, y: number, dx: number, dy: number): void {
    const exact = this.screenToSphere(x, y);
    const current = this.toView(this.level === "cluster" ? n.local : n.home);
    let next: Vec3;
    const anchor = this.level === "cluster" ? n.local : n.home;
    const close = exact !== null && exact[0] * anchor[0] + exact[1] * anchor[1] + exact[2] * anchor[2] > 0.8;
    if (exact && close && current[2] < 0.05) {
      next = exact;
    } else {
      const gain = 1 / (this.R * 0.93 * 1.41), a = dx * gain, b = dy * gain;
      let [vx, vy, vz] = current;
      [vx, vz] = [vx * Math.cos(a) - vz * Math.sin(a), vx * Math.sin(a) + vz * Math.cos(a)];
      [vy, vz] = [vy * Math.cos(b) + vz * Math.sin(b), -vy * Math.sin(b) + vz * Math.cos(b)];
      next = norm(this.fromView([vx, vy, vz]));
    }
    n.home = next;
    n.local = [...next];
    n.p = [...next];
    n.v = [0, 0, 0];
    n.vl = [0, 0, 0];
  }

  /** Saves where the user dropped a note. */
  private async pinNode(n: GraphNode): Promise<void> {
    n.pinned = true;
    this.plugin.settings.pins[n.id] = [n.home[0], n.home[1], n.home[2]];
    this.layoutFrames = Math.max(this.layoutFrames, 160);
    await this.plugin.saveSettings();
  }

  private async unpinNode(n: GraphNode): Promise<void> {
    n.pinned = false;
    delete this.plugin.settings.pins[n.id];
    this.layoutFrames = Math.max(this.layoutFrames, 240);
    this.clusterFrames = Math.max(this.clusterFrames, 240);
    await this.plugin.saveSettings();
    new Notice(`Unpinned ${n.label}`);
  }

  /** Depth of a point after rotation: -1 faces the viewer, +1 is at the back. */
  private depth(p: Vec3): number {
    const z1 = -p[0] * this.sY + p[2] * this.cY;
    return p[1] * this.sX + z1 * this.cX;
  }

  /** Great-circle arc between two points on the sphere, lifted off the surface (sphere coordinates). */
  private arc(a: Vec3, b: Vec3, lift = 0.13, steps = 14): Vec3[] {
    const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
    const omega = Math.acos(dot) || 1e-3, so = Math.sin(omega), pts: Vec3[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, s1 = Math.sin((1 - t) * omega) / so, s2 = Math.sin(t * omega) / so;
      const r = 0.93 + lift * Math.sin(Math.PI * t);
      pts.push([(a[0] * s1 + b[0] * s2) * r, (a[1] * s1 + b[1] * s2) * r, (a[2] * s1 + b[2] * s2) * r]);
    }
    return pts;
  }

  private readonly frame = (now: number): void => {
    this.raf = window.requestAnimationFrame(this.frame);
    const renderer = this.renderer, composer = this.composer;
    if (!renderer || !composer || !this.contentEl.isShown()) return;

    const ctx = this.overlay, t = now / 1000, modeKey = this.mode, settings = this.plugin.settings;
    const W = this.W, H = this.H, C = this.color;
    this.layoutStep();

    /* Animation: intro zoom, eased zoom, a short pulse when the mode changes. */
    const intro = easeOutCubic((now - this.introAt) / 1600);
    const modeProgress = Math.min(1, (now - this.modeAt) / 650);
    const pulse = 1 - 0.08 * Math.sin(Math.PI * modeProgress);
    this.zoom += (this.zoomTarget - this.zoom) * 0.12;
    const zoom = this.zoom * (0.3 + 0.7 * intro) * pulse;

    if (this.autoSpin && this.targetY === null) {
      this.rotY += (modeKey === "sentinel" ? 0.0035 : 0.0022) * settings.rotateSpeed + (1 - intro) * 0.05;
    }
    if (!this.autoSpin && now - this.idleAt > 5000) this.autoSpin = true;
    if (this.targetY !== null && this.targetX !== null) {
      this.rotY += (this.targetY - this.rotY) * 0.08;
      this.rotX += (this.targetX - this.rotX) * 0.08;
      if (Math.abs(this.targetY - this.rotY) < 0.002 && Math.abs(this.targetX - this.rotX) < 0.002) this.targetY = this.targetX = null;
    }
    this.cY = Math.cos(this.rotY); this.sY = Math.sin(this.rotY);
    this.cX = Math.cos(this.rotX); this.sX = Math.sin(this.rotX);
    this.R = Math.min(W, H) * 0.34 * zoom;
    this.CX = W / 2;
    this.CY = H / 2 + 14;
    for (const n of this.nodes) {
      if (n === this.dragNode) continue;
      const target = this.level !== "sphere" ? n.local : modeKey === "architect" && !n.pinned ? n.bp : n.home;
      n.p = lerpOnSphere(n.p, target, 0.06);
    }

    /* Colors crossfade toward the current palette. */
    for (const key of ["rgb", "hot", "bgInner", "bgOuter"] as const) C[key].lerp(this.targetColor[key], 0.08);
    const rgb = cssRgb(C.rgb), hot = cssRgb(C.hot);

    /* Camera: perspective that matches the projection used for picking and labels. */
    const camera = this.camera;
    camera.aspect = W / H;
    camera.fov = (2 * Math.atan(H / (2 * 3.2 * this.R)) * 180) / Math.PI;
    camera.position.set(0, 0, 3.2);
    camera.setViewOffset(W, H, 0, -14, W, H);
    camera.updateProjectionMatrix();
    const galaxy = this.level === "galaxy";
    if (galaxy) this.world.rotation.set(0, 0, 0);
    else this.world.rotation.set(this.rotX, this.rotY, 0);

    // The clear color is encoded to sRGB once more on the way out, so pre-decode it to keep it dark.
    renderer.setClearColor(this.clearColor.copy(C.bgOuter).convertSRGBToLinear());
    const core = galaxy ? 0 : intro * Math.min(1, settings.glow);
    this.coreOuter?.material.color.copy(C.rgb).multiplyScalar(0.1 * core);
    this.coreInner?.material.color.copy(C.hot).multiplyScalar(0.18 * core);

    const uniforms = this.shellMaterial.uniforms;
    uniforms.uTime.value = t;
    (uniforms.uColor.value as THREE.Color).copy(C.rgb).multiplyScalar(intro);
    uniforms.uGlitch.value = modeKey === "sentinel" && Math.sin(t * 7.3) > 0.93 ? 1 : 0;
    const architect = modeKey === "architect";
    if (this.shellFull) this.shellFull.visible = !architect && !galaxy;
    if (this.shellPanels) this.shellPanels.visible = !architect && !galaxy;
    if (this.shellLite) this.shellLite.visible = architect && !galaxy;
    if (this.shellGrid) this.shellGrid.visible = architect && !galaxy;
    for (const ring of this.ringSpins) {
      ring.object.visible = !galaxy;
      ring.object.rotation.z = t * ring.speed * (modeKey === "sentinel" ? 1.8 : 1);
    }
    if (!galaxy) this.clusterShells.forEach((group) => { group.visible = false; });

    let scanLon: number | null = null;
    if (this.meridian) {
      this.meridian.visible = modeKey === "sentinel" && !galaxy;
      if (this.meridian.visible) {
        scanLon = (((now - this.scanAt) / 1000) * 1.2) % TAU;
        this.meridian.rotation.y = -scanLon;
        (this.meridian.material as THREE.LineBasicMaterial).color.copy(C.hot).multiplyScalar(1.4);
      }
    }

    const lines = this.edgeLines, sparks = this.sparkPoints, points = this.nodePoints;
    lines.reset();
    sparks.reset();
    points.reset();
    ctx.clearRect(0, 0, W, H);
    ctx.lineCap = "round";

    for (const spark of galaxy ? [] : this.sparks) {
      spark.r += spark.v;
      if (spark.r > 1.35) { spark.r = 0.9; spark.lat = Math.asin(rnd(-1, 1)); spark.lon = rnd(0, TAU); }
      const p = sph(spark.lat, spark.lon, spark.r);
      sparks.push(p, C.hot, (1 - (spark.r - 0.9) / 0.45) * front(this.depth(p)) * 0.8 * intro, 0.35, PointShape.Spark);
    }

    if (architect && this.level === "sphere") {
      const G = this.groups.length;
      ctx.font = "10px Menlo, monospace";
      this.groups.forEach((group, gi) => {
        const lat = (G > 1 ? 0.95 - gi * (1.9 / (G - 1)) : 0) * 0.85;
        const q = this.project(sph(lat, -this.rotY + Math.PI / 2 + 1.3, 1.12));
        ctx.fillStyle = `rgba(${rgb},.55)`;
        ctx.fillText(`— ${group.toUpperCase()}`, q[0], q[1]);
      });
    }

    const visible = this.visibleNodes(), visibleSet = new Set(visible);
    const active = this.focus ?? this.hover;
    const nb = active ? this.neighbors(active) : null;
    const hits = new Set(this.query ? visible.filter((n) => n.label.toLowerCase().includes(this.query)) : []);
    const routing = modeKey === "navigator" && this.path.length > 1;
    const pathIndex = new Map(this.path.map((n, i) => [n, i]));
    for (const n of this.nodes) n.hidden = !visibleSet.has(n);
    const onPath = (a: GraphNode, b: GraphNode): boolean => {
      const i = pathIndex.get(a), j = pathIndex.get(b);
      return routing && i !== undefined && j !== undefined && Math.abs(i - j) === 1;
    };

    if (galaxy) {
      this.renderGalaxy(t, intro, visible, visibleSet, active, nb, hits, rgb, hot);
    } else {
      for (const e of this.edges) {
        if (!visibleSet.has(e.s) || !visibleSet.has(e.t)) continue;
        const pts = this.arc(e.s.p, e.t.p), mid = front(this.depth(pts[7]));
        const isPath = onPath(e.s, e.t), on = isPath || (active !== null && (e.s === active || e.t === active));
        const freshAt = this.fresh.get(e.k), isFresh = freshAt !== undefined && now - freshAt < 3000;
        const dim = routing ? !isPath : active !== null && !on;
        const alpha = isFresh ? 1 : dim ? 0.05 : on ? 1 : 0.14 + 0.45 * mid;
        const color = on || isFresh ? C.hot : C.rgb;
        lines.polyline(pts, color, alpha * (isPath ? 2 : on || isFresh ? 1.5 : 1.1) * intro);
        if (!dim) {
          const speed = isPath ? 1.2 : 0.4;
          const k = Math.floor(((t * speed + e.s.deg * 0.13 + e.t.deg * 0.07) % 1) * 14);
          sparks.push(pts[k], C.hot, (on ? 1 : 0.35 + 0.5 * mid) * intro, isPath ? 0.9 : 0.5, PointShape.Spark);
        }
      }

      if (modeKey === "sentinel") {
        ctx.font = "10px Menlo, monospace";
        for (const ghost of this.ghosts) {
          if (!visibleSet.has(ghost.src)) continue;
          const gp = norm(add(ghost.src.p, ghost.off));
          const q = this.project(scale(gp, 0.93)), fr = front(q[2]);
          const flick = Math.sin(t * 9 + ghost.id.length) > 0;
          lines.polyline(this.arc(ghost.src.p, gp, 0.06), C.rgb, (flick ? 0.9 : 0.3) * (0.3 + 0.7 * fr), true);
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = `rgba(${hot},${0.4 + 0.6 * fr})`;
          ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.arc(q[0], q[1], 7, 0, TAU); ctx.stroke();
          ctx.setLineDash([]);
          if (fr > 0.5) {
            ctx.fillStyle = `rgba(${hot},${fr})`;
            ctx.fillText(`✕ ${ghost.id.toUpperCase()} (MISSING)`, q[0] + 12, q[1] + 3);
          }
        }
      }
      if (architect) {
        this.suggestions.forEach((s, i) => {
          if (!visibleSet.has(s.s) || !visibleSet.has(s.t)) return;
          lines.polyline(this.arc(s.s.p, s.t.p, 0.22, 24), C.hot, 0.35 + 0.3 * Math.sin(t * 3 + i), true, Math.floor(t * 6));
        });
      }

      for (const n of visible) {
        const q = this.project(scale(n.p, 0.93));
        n.sx = q[0]; n.sy = q[1]; n.z = q[2];
      }
      const crowd = Math.min(1, Math.sqrt(150 / Math.max(150, visible.length)));

      for (const n of [...visible].sort((a, b) => b.z - a.z)) {
        const fr = front(n.z), hit = hits.has(n), inPath = routing && pathIndex.has(n);
        const endpoint = n === this.pathA || n === this.pathB;
        const highlighted = n === active || hit || inPath || endpoint || (nb?.has(n) ?? false);
        let lit = routing ? inPath : !active || n === active || (nb?.has(n) ?? false);
        let useHot = n === active || hit || inPath || endpoint;
        let alpha = lit ? 0.25 + 0.75 * fr : 0.07;
        let x = n.sx;
        const y = n.sy, k = highlighted ? 1 : crowd;
        let r = (3 + Math.sqrt(n.deg) * 2.2) * (0.6 + 0.6 * fr) * Math.sqrt(this.zoom) * Math.sqrt(k);
        let tag: string | null = null;

        if (modeKey === "navigator" && n.file && n.age <= settings.briefingDays && !routing) {
          const ring = (t * 1.2 + n.deg * 0.1) % 1;
          ctx.strokeStyle = `rgba(${hot},${(1 - ring) * 0.8 * fr})`;
          ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.arc(x, y, r + 4 + ring * 16, 0, TAU); ctx.stroke();
          tag = n.age ? `${n.age}D` : "NEW";
        }
        if (modeKey === "sentinel" && n.file) {
          if (n.deg === 0) { useHot = true; alpha = 0.5 + 0.5 * Math.abs(Math.sin(t * 4)); r = Math.max(r, 6); tag = "ORPHAN"; lit = true; }
          if (n.age >= settings.decayDays) {
            alpha *= 0.45 + 0.25 * Math.sin(t * 13 + n.age);
            x += Math.sin(t * 31 + n.age) * 2.2;
            tag ??= `DECAY ${n.age}D`;
          }
          if (scanLon !== null) {
            const lon = Math.atan2(n.home[2], n.home[0]);
            const d = Math.abs(((lon - scanLon + TAU * 1.5) % TAU) - Math.PI);
            if (d < 0.15) { alpha = 1; useHot = true; }
          }
        }

        const brightness = alpha * (highlighted || tag ? 0.8 : 0.4 + 0.3 * k) * intro;
        const shape = architect || n.kind === "tag" ? PointShape.Diamond : PointShape.Circle;
        points.push(scale(n.p, 0.93), useHot ? C.hot : C.rgb, brightness, r, shape);

        if (n === active || hit || endpoint) {
          const a0 = t * 2.5;
          ctx.strokeStyle = `rgba(${hot},.9)`;
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(n.sx, y, r + 9, a0, a0 + 2.2); ctx.stroke();
          ctx.beginPath(); ctx.arc(n.sx, y, r + 9, a0 + 3.3, a0 + 4.6); ctx.stroke();
        }
        const important = n.deg > this.labelDeg || tag !== null || highlighted || architect;
        if (lit && important && intro > 0.8 && (fr > 0.6 || n === active || hit || inPath)) {
          ctx.font = `${n === active ? 13 : 10}px Menlo, monospace`;
          ctx.fillStyle = `rgba(${useHot ? hot : rgb},${n === active || inPath ? 1 : Math.min(1, (fr - 0.45) * 2.2)})`;
          ctx.fillText(n.label.toUpperCase() + (tag ? `  [${tag}]` : ""), x + r + 9, y + 3);
        }
      }

    }

    lines.commit();
    sparks.commit();
    points.commit();
    composer.render();

    this.frames++;
    if (now - this.fpsT > 1000) {
      const groups = galaxy ? `${this.clusters.length} groups · ` : "";
      this.statsEl.setText(`${groups}${visible.length} notes · ${this.edges.length} links · ${this.frames} fps`);
      this.frames = 0;
      this.fpsT = now;
    }
  };

  /** Draws every cluster as its own small sphere, with links between clusters bundled into one arc. */
  private renderGalaxy(
    t: number, intro: number, visible: GraphNode[], visibleSet: Set<GraphNode>,
    active: GraphNode | null, nb: Set<GraphNode> | null, hits: Set<GraphNode>, rgb: string, hot: string,
  ): void {
    const ctx = this.overlay, C = this.color, W = this.W, H = this.H;
    const lines = this.edgeLines, sparks = this.sparkPoints, points = this.nodePoints;

    // Fit the galaxy to the pane (zoom still scales it, through R).
    const R0 = Math.min(W, H) * 0.34;
    let bx = 0.01, by = 0.01;
    for (const c of this.clusters) {
      bx = Math.max(bx, Math.abs(c.rawCenter[0]) + c.rawRadius);
      by = Math.max(by, Math.abs(c.rawCenter[1]) + c.rawRadius);
    }
    const fit = Math.max(0.05, Math.min((W / 2 - 30) / R0 / bx, (H / 2 - 80) / R0 / by, 2.2));
    const counts = new Map<number, number>();
    for (const n of visible) counts.set(n.cluster, (counts.get(n.cluster) ?? 0) + 1);
    for (const c of this.clusters) {
      c.center = [c.rawCenter[0] * fit, c.rawCenter[1] * fit, 0];
      c.radius = c.rawRadius * fit;
      const s = this.projectView(c.center);
      c.sx = s[0]; c.sy = s[1]; c.sr = c.radius * this.R;
      const group = this.clusterShells[c.index];
      if (group) {
        group.visible = (counts.get(c.index) ?? 0) > 0;
        group.position.set(c.center[0], c.center[1], c.center[2]);
        group.scale.setScalar(c.radius);
        group.rotation.set(this.rotX, this.rotY, 0);
      }
    }
    const place = (c: Cluster, p: Vec3): Vec3 => {
      const v = this.toView(p);
      return [c.center[0] + v[0] * c.radius, c.center[1] + v[1] * c.radius, c.center[2] + v[2] * c.radius];
    };
    const lit = (c: Cluster): boolean => this.hoverCluster === c || (active !== null && active.cluster === c.index);

    // Bundled links between clusters.
    this.bridges.forEach((bridge, i) => {
      const { a, b } = bridge;
      if (!counts.get(a.index) || !counts.get(b.index)) return;
      const dx = b.center[0] - a.center[0], dy = b.center[1] - a.center[1], d = Math.hypot(dx, dy) || 1;
      const ux = dx / d, uy = dy / d;
      const start: Vec3 = [a.center[0] + ux * a.radius, a.center[1] + uy * a.radius, 0];
      const end: Vec3 = [b.center[0] - ux * b.radius, b.center[1] - uy * b.radius, 0];
      const ctrl: Vec3 = [(start[0] + end[0]) / 2 - uy * d * 0.18, (start[1] + end[1]) / 2 + ux * d * 0.18, -0.15];
      const pts: Vec3[] = [];
      for (let k = 0; k <= 20; k++) {
        const u = k / 20, v = 1 - u;
        pts.push([
          v * v * start[0] + 2 * v * u * ctrl[0] + u * u * end[0],
          v * v * start[1] + 2 * v * u * ctrl[1] + u * u * end[1],
          v * v * start[2] + 2 * v * u * ctrl[2] + u * u * end[2],
        ]);
      }
      const on = lit(a) || lit(b);
      const strength = Math.min(0.7, 0.14 + 0.09 * Math.log2(1 + bridge.count));
      lines.polyline(pts, on ? C.hot : C.rgb, (on ? 0.9 : strength) * intro);
      const k = Math.floor(((t * 0.25 + i * 0.17) % 1) * 20);
      sparks.push(pts[k], C.hot, (on ? 1 : 0.5) * intro, 0.4 + 0.15 * Math.log2(1 + bridge.count), PointShape.Spark);
    });

    // Links inside each cluster.
    for (const c of this.clusters) {
      for (const e of c.edges) {
        if (!visibleSet.has(e.s) || !visibleSet.has(e.t)) continue;
        const pts = this.arc(e.s.p, e.t.p, 0.13, 10).map((p) => place(c, p));
        const mid = front((this.depth(e.s.p) + this.depth(e.t.p)) / 2);
        const on = active !== null && (e.s === active || e.t === active);
        const alpha = on ? 1 : active ? 0.05 : 0.1 + 0.4 * mid;
        lines.polyline(pts, on ? C.hot : C.rgb, alpha * (on ? 1.5 : 1.1) * intro);
      }
    }

    // Notes.
    for (const n of visible) {
      const c = this.clusters[n.cluster];
      if (!c) continue;
      const lv = this.toView(scale(n.p, 0.93));
      const q = this.projectView([c.center[0] + lv[0] * c.radius, c.center[1] + lv[1] * c.radius, c.center[2] + lv[2] * c.radius]);
      n.sx = q[0]; n.sy = q[1]; n.z = lv[2] / 0.93;
    }
    let labels = 0;
    ctx.font = "10px Menlo, monospace";
    for (const n of [...visible].sort((a, b) => b.z - a.z)) {
      const c = this.clusters[n.cluster];
      if (!c) continue;
      const fr = front(n.z), hit = hits.has(n);
      const on = !active || n === active || (nb?.has(n) ?? false);
      const useHot = n === active || hit || n === this.hover;
      const alpha = on ? 0.3 + 0.7 * fr : 0.08;
      const r = (2 + Math.sqrt(n.deg) * 1.3) * (0.6 + 0.6 * fr) * Math.sqrt(this.zoom) * Math.min(1.2, Math.sqrt(c.radius / 0.45));
      const shape = n.kind === "tag" ? PointShape.Diamond : PointShape.Circle;
      points.push(place(c, scale(n.p, 0.93)), useHot ? C.hot : C.rgb, alpha * (useHot ? 0.8 : 0.55) * intro, r, shape);
      if ((n === active || n === this.hover || (hit && labels < 30)) && fr > 0.3) {
        labels++;
        ctx.fillStyle = `rgba(${useHot ? hot : rgb},1)`;
        ctx.fillText(n.label.toUpperCase(), n.sx + r + 7, n.sy + 3);
      }
    }

    // Outline and name under each cluster.
    ctx.textAlign = "center";
    for (const c of this.clusters) {
      const count = counts.get(c.index) ?? 0;
      if (!count) continue;
      const on = lit(c);
      ctx.strokeStyle = `rgba(${on ? hot : rgb},${on ? 0.55 : 0.14})`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(c.sx, c.sy, c.sr * 1.04, 0, TAU); ctx.stroke();
      const name = c.name.length > 24 ? `${c.name.slice(0, 23)}…` : c.name;
      ctx.font = `${on ? 12 : 10}px Menlo, monospace`;
      ctx.fillStyle = `rgba(${on ? hot : rgb},${on ? 1 : 0.75})`;
      ctx.fillText(`${name.toUpperCase()} · ${count}`, c.sx, c.sy + c.sr * 1.04 + 14);
    }
    ctx.textAlign = "left";
  }

  /** Projects a view-space point (x right, y up, z away) to the screen. */
  private projectView(v: Vec3): Projected {
    const s = 3.2 / (3.2 + v[2]);
    return [this.CX + v[0] * this.R * s, this.CY - v[1] * this.R * s, v[2]];
  }

  /* ---------- clusters ---------- */

  /**
   * Splits the graph into groups of notes that link to each other a lot (label propagation).
   * Unlinked notes, tiny groups and the long tail get their own catch-all clusters.
   */
  private computeClusters(): void {
    const nodes = this.nodes, N = nodes.length;
    const index = new Map(nodes.map((n, i) => [n, i]));
    const adj: number[][] = nodes.map(() => []);
    for (const e of this.edges) {
      const i = index.get(e.s), j = index.get(e.t);
      if (i === undefined || j === undefined) continue;
      adj[i].push(j);
      adj[j].push(i);
    }
    // Hubs first, so their labels spread.
    adj.forEach((list) => list.sort((a, b) => nodes[b].deg - nodes[a].deg));
    const order = nodes.map((_, i) => i).sort((a, b) => nodes[b].deg - nodes[a].deg || (nodes[a].id < nodes[b].id ? -1 : 1));
    const label = nodes.map((_, i) => i);
    for (let pass = 0; pass < 25; pass++) {
      let changed = false;
      for (const i of order) {
        if (!adj[i].length) continue;
        const counts = new Map<number, number>();
        for (const j of adj[i]) counts.set(label[j], (counts.get(label[j]) ?? 0) + 1);
        let best = label[i], bestCount = counts.get(label[i]) ?? 0;
        for (const [l, c] of counts) if (c > bestCount) { best = l; bestCount = c; }
        if (best !== label[i]) { label[i] = best; changed = true; }
      }
      if (!changed) break;
    }

    const groups = new Map<number, GraphNode[]>();
    const unlinked: GraphNode[] = [], other: GraphNode[] = [];
    for (let i = 0; i < N; i++) {
      if (!adj[i].length) { unlinked.push(nodes[i]); continue; }
      const list = groups.get(label[i]);
      if (list) list.push(nodes[i]);
      else groups.set(label[i], [nodes[i]]);
    }
    const big = [...groups.values()].filter((g) => g.length >= 3).sort((a, b) => b.length - a.length);
    const kept = big.slice(0, 16);
    const keptSet = new Set(kept);
    for (const g of groups.values()) if (!keptSet.has(g)) other.push(...g);

    const hub = (g: GraphNode[]): GraphNode => g.reduce((a, b) => (b.deg > a.deg ? b : a));
    const made: Array<{ name: string; hubId: string; nodes: GraphNode[] }> = kept.map((g) => {
      const h = hub(g);
      return { name: h.label, hubId: h.id, nodes: g };
    });
    if (other.length) made.push({ name: "Small groups", hubId: "@small", nodes: other });
    if (unlinked.length) made.push({ name: "Unlinked", hubId: "@unlinked", nodes: unlinked });
    made.sort((a, b) => b.nodes.length - a.nodes.length);

    const nmax = Math.max(1, ...made.map((m) => m.nodes.length));
    const clusters: Cluster[] = made.map((m, i) => ({
      index: i, name: m.name, hubId: m.hubId, nodes: m.nodes, edges: [],
      rawCenter: [0, 0, 0], rawRadius: 0.18 + 0.32 * Math.sqrt(m.nodes.length / nmax),
      center: [0, 0, 0], radius: 0, sx: 0, sy: 0, sr: 0,
    }));
    clusters.forEach((c) => c.nodes.forEach((n) => { n.cluster = c.index; }));

    const bridges = new Map<string, Bridge>();
    for (const e of this.edges) {
      const a = clusters[e.s.cluster], b = clusters[e.t.cluster];
      if (!a || !b) continue;
      if (a === b) { a.edges.push(e); continue; }
      const [x, y] = a.index < b.index ? [a, b] : [b, a];
      const key = `${x.index}:${y.index}`;
      const bridge = bridges.get(key);
      if (bridge) bridge.count++;
      else bridges.set(key, { a: x, b: y, count: 1 });
    }

    // Sunflower placement: biggest in the middle, each next one as close as it fits.
    clusters.forEach((c, i) => {
      if (i === 0) return;
      const angle = i * 2.39996;
      for (let d = 0.2; d < 50; d += 0.02) {
        const p: Vec3 = [Math.cos(angle) * d, Math.sin(angle) * d * 0.8, 0];
        const free = clusters.slice(0, i).every((o) => Math.hypot(o.rawCenter[0] - p[0], o.rawCenter[1] - p[1]) > o.rawRadius + c.rawRadius + 0.14);
        if (free) { c.rawCenter = p; break; }
      }
    });
    // Center the layout.
    if (clusters.length) {
      const xs = clusters.map((c) => c.rawCenter[0]), ys = clusters.map((c) => c.rawCenter[1]);
      const mx = (Math.min(...xs) + Math.max(...xs)) / 2, my = (Math.min(...ys) + Math.max(...ys)) / 2;
      clusters.forEach((c) => { c.rawCenter = [c.rawCenter[0] - mx, c.rawCenter[1] - my, 0]; });
    }

    this.clusters = clusters;
    this.bridges = [...bridges.values()];
  }

  /** One small hologram shell per cluster, sharing the light shell's geometry. */
  private buildClusterShells(): void {
    this.clusterShells.forEach((group) => this.world.remove(group));
    this.clusterShells = [];
    const lite = this.shellLite;
    if (!(lite instanceof THREE.LineSegments)) return;
    for (let i = 0; i < this.clusters.length; i++) {
      const group = new THREE.Group();
      const object = new THREE.LineSegments(lite.geometry as THREE.BufferGeometry, this.shellMaterial);
      object.frustumCulled = false;
      group.add(object);
      group.visible = false;
      this.world.add(group);
      this.clusterShells.push(group);
    }
  }

  private pickCluster(x: number, y: number): Cluster | null {
    if (this.level !== "galaxy") return null;
    let best: Cluster | null = null, bestDistance = Infinity;
    for (const c of this.clusters) {
      const d = Math.hypot(c.sx - x, c.sy - y);
      if (d < c.sr * 1.1 && d < bestDistance) { best = c; bestDistance = d; }
    }
    return best;
  }

  /** Switches between the single sphere and the galaxy of clusters. */
  setScope(scope: "sphere" | "galaxy"): void {
    if (scope === "galaxy" && this.clusters.length < 2) {
      new Notice("Not enough separate groups of notes for a galaxy yet.");
      scope = "sphere";
    }
    this.level = scope;
    this.afterScopeChange(false);
  }

  toggleGalaxy(): void {
    this.setScope(this.level === "sphere" ? "galaxy" : "sphere");
  }

  /** Flies into one cluster: it fills the view and every feature works inside it. */
  private enterCluster(index: number, keepSelection = false): void {
    const c = this.clusters[index];
    if (!c) return;
    this.level = "cluster";
    this.clusterIndex = index;
    this.clusterHub = c.hubId;
    this.afterScopeChange(keepSelection);
  }

  private afterScopeChange(keepSelection: boolean): void {
    if (!keepSelection) this.clearSelection(true);
    this.hover = null;
    this.hoverCluster = null;
    this.targetX = this.targetY = null;
    this.introAt = performance.now() - 700;
    this.updateNav();
    this.renderPanel();
  }

  private updateNav(): void {
    const nav = this.navEl;
    nav.empty();
    nav.toggleClass("is-visible", this.clusters.length >= 2);
    const button = (text: string, active: boolean, onClick: () => void): void => {
      const el = nav.createEl("button", { text, cls: active ? "is-active" : "" });
      el.addEventListener("click", onClick);
    };
    if (this.level === "cluster") {
      const c = this.clusters[this.clusterIndex];
      button("‹ Galaxy", false, () => this.setScope("galaxy"));
      if (c) nav.createSpan({ cls: "holo-nav-name", text: `${c.name} · ${c.nodes.length}` });
      return;
    }
    button("Sphere", this.level === "sphere", () => this.setScope("sphere"));
    button("Galaxy", this.level === "galaxy", () => this.setScope("galaxy"));
  }

  /* ---------- interaction ---------- */

  private pick(x: number, y: number): GraphNode | null {
    let best: GraphNode | null = null, bestDistance = 16;
    for (const n of this.nodes) {
      if (n.hidden || front(n.z) < 0.35) continue;
      const d = Math.hypot(n.sx - x, n.sy - y);
      if (d < bestDistance) { bestDistance = d; best = n; }
    }
    return best;
  }

  /** Rotates the sphere so the note faces the viewer. */
  private flyTo(n: GraphNode): void {
    if (this.level !== "sphere" && (this.level === "galaxy" || n.cluster !== this.clusterIndex)) {
      this.enterCluster(n.cluster, true);
      n.p = [...n.local];
    }
    const [x, y, z] = n.p, h = Math.hypot(x, z);
    let ty = Math.atan2(x, -z);
    while (ty - this.rotY > Math.PI) ty -= TAU;
    while (ty - this.rotY < -Math.PI) ty += TAU;
    this.targetY = ty;
    this.targetX = Math.atan2(-y, h);
    this.autoSpin = false;
    this.idleAt = performance.now() + 4000;
  }

  private setFocus(n: GraphNode | null): void {
    this.focus = n;
    if (n) this.flyTo(n);
    this.zoomToFocus(n !== null);
    this.renderPanel();
  }

  private clickNode(n: GraphNode | null): void {
    if (this.mode === "navigator") {
      if (!n) return;
      if (!this.pathA || this.pathB) {
        this.pathA = n; this.pathB = null; this.path = []; this.focus = n; this.flyTo(n); this.zoomToFocus(true);
      } else if (n !== this.pathA) {
        this.pathB = n;
        this.path = this.findPath(this.pathA, this.pathB);
        this.focus = null;
        this.zoomToFocus(false);
        new Notice(this.path.length ? `Route found · ${this.path.length - 1} hops` : `No route from ${this.pathA.label} to ${n.label}`);
      }
      this.renderPanel();
      return;
    }
    this.setFocus(n);
  }

  private bindPointer(): void {
    const cv = this.canvas;
    let drag: { x: number; y: number } | null = null;
    let moved = false;
    let grabbed: GraphNode | null = null;
    const position = (e: MouseEvent): [number, number] => {
      const rect = cv.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };

    cv.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY };
      moved = false;
      const [px, py] = position(e);
      grabbed = this.level === "galaxy" ? null : this.pick(px, py);
      cv.setPointerCapture(e.pointerId);
      cv.addClass("is-grabbing");
    });
    cv.addEventListener("pointermove", (e) => {
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        if (!moved) return;
        if (grabbed) {
          const [px, py] = position(e);
          this.dragNode = grabbed;
          this.hover = grabbed;
          this.dragTo(grabbed, px, py, dx, dy);
          drag = { x: e.clientX, y: e.clientY };
          this.autoSpin = false;
          this.idleAt = performance.now();
          return;
        }
        this.rotY += dx * 0.006;
        this.rotX = Math.max(-1.4, Math.min(1.4, this.rotX + dy * 0.006));
        drag = { x: e.clientX, y: e.clientY };
        this.autoSpin = false;
        this.idleAt = performance.now();
        this.targetY = this.targetX = null;
      } else {
        const [x, y] = position(e);
        this.hover = this.pick(x, y);
        this.hoverCluster = this.hover ? null : this.pickCluster(x, y);
        cv.toggleClass("is-pointer", this.hover !== null || this.hoverCluster !== null);
      }
    });
    cv.addEventListener("pointerup", (e) => {
      if (drag && !moved) {
        const [x, y] = position(e);
        const n = this.pick(x, y);
        if (this.level === "galaxy") {
          const c = n ? this.clusters[n.cluster] : this.pickCluster(x, y);
          if (c) this.enterCluster(c.index);
          if (n) this.setFocus(n);
        } else this.clickNode(n);
      }
      if (this.dragNode) {
        void this.pinNode(this.dragNode);
        this.dragNode = null;
      }
      drag = null;
      grabbed = null;
      cv.removeClass("is-grabbing");
    });
    cv.addEventListener("pointercancel", () => {
      if (this.dragNode) void this.pinNode(this.dragNode);
      this.dragNode = null;
      drag = null;
      grabbed = null;
      cv.removeClass("is-grabbing");
    });
    cv.addEventListener("contextmenu", (e) => {
      const [x, y] = position(e);
      const n = this.pick(x, y);
      if (!n) return;
      e.preventDefault();
      const menu = new Menu();
      if (n.file) menu.addItem((item) => item.setTitle("Open note").setIcon("file-text").onClick(() => this.openNode(n)));
      if (n.pinned) menu.addItem((item) => item.setTitle("Unpin position").setIcon("pin-off").onClick(() => { void this.unpinNode(n); }));
      else menu.addItem((item) => item.setTitle("Drag to move and pin").setIcon("move").setDisabled(true));
      menu.showAtMouseEvent(e);
    });
    cv.addEventListener("pointerleave", () => { if (!drag) { this.hover = null; this.hoverCluster = null; } });
    cv.addEventListener("dblclick", (e) => {
      const [x, y] = position(e);
      this.openNode(this.pick(x, y));
    });
    cv.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.focusZoomed = false;
      this.zoomTarget = Math.max(0.5, Math.min(3, this.zoomTarget * (e.deltaY < 0 ? 1.12 : 0.89)));
    }, { passive: false });
  }
}
