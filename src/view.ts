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
}
interface GraphEdge { s: GraphNode; t: GraphNode; k: string }
interface Ghost { id: string; src: GraphNode; off: Vec3 }
interface Suggestion { s: GraphNode; t: GraphNode; why: string }
interface Spark { lat: number; lon: number; r: number; v: number }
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
        const hit = this.visibleNodes().find((n) => n.label.toLowerCase().includes(this.query));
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
    this.emptyEl = root.createDiv({ cls: "holo-empty" });
    this.emptyEl.createDiv({ cls: "holo-big", text: "No linked data" });
    this.emptyEl.createDiv({ cls: "holo-muted", text: "Create notes and connect them with [[links]] to light up the core." });

    this.initRenderer();
    this.buildShell();
    this.rebuildGraph();
    this.applyMode(true);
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
    return this.nodes.filter((n) => !(hideOrphans && n.deg === 0));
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
    const nodes = this.nodes, N = nodes.length;
    if (N < 2 || this.layoutFrames <= 0) return;
    this.layoutFrames--;
    const F: Vec3[] = nodes.map(() => [0, 0, 0]);
    const repulsion = 0.5 / N;
    const index = new Map(nodes.map((n, i) => [n, i]));
    const push = (i: number, j: number): void => {
      const a = nodes[i].home, b = nodes[j].home, fi = F[i], fj = F[j];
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
    for (const e of this.edges) {
      const fi = F[index.get(e.s)!], fj = F[index.get(e.t)!], a = e.s.home, b = e.t.home;
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const len = Math.hypot(dx, dy, dz) || 1e-3, f = ((len - springLength) * 0.06) / len;
      fi[0] += dx * f; fi[1] += dy * f; fi[2] += dz * f;
      fj[0] -= dx * f; fj[1] -= dy * f; fj[2] -= dz * f;
    }
    nodes.forEach((n, i) => {
      const f = F[i];
      if (n.pinned || n === this.dragNode) { n.v = [0, 0, 0]; return; }
      for (let k = 0; k < 3; k++) n.v[k] = Math.max(-0.04, Math.min(0.04, (n.v[k] + f[k]) * 0.6));
      n.home = norm(add(n.home, n.v));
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
    const current = this.toView(n.home);
    let next: Vec3;
    const close = exact !== null && exact[0] * n.home[0] + exact[1] * n.home[1] + exact[2] * n.home[2] > 0.8;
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
    n.p = [...next];
    n.v = [0, 0, 0];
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
      n.p = lerpOnSphere(n.p, modeKey === "architect" && !n.pinned ? n.bp : n.home, 0.06);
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
    this.world.rotation.set(this.rotX, this.rotY, 0);

    // The clear color is encoded to sRGB once more on the way out, so pre-decode it to keep it dark.
    renderer.setClearColor(this.clearColor.copy(C.bgOuter).convertSRGBToLinear());
    this.coreOuter?.material.color.copy(C.rgb).multiplyScalar(0.1 * intro * Math.min(1, settings.glow));
    this.coreInner?.material.color.copy(C.hot).multiplyScalar(0.18 * intro * Math.min(1, settings.glow));

    const uniforms = this.shellMaterial.uniforms;
    uniforms.uTime.value = t;
    (uniforms.uColor.value as THREE.Color).copy(C.rgb).multiplyScalar(intro);
    uniforms.uGlitch.value = modeKey === "sentinel" && Math.sin(t * 7.3) > 0.93 ? 1 : 0;
    const architect = modeKey === "architect";
    if (this.shellFull) this.shellFull.visible = !architect;
    if (this.shellPanels) this.shellPanels.visible = !architect;
    if (this.shellLite) this.shellLite.visible = architect;
    if (this.shellGrid) this.shellGrid.visible = architect;
    for (const ring of this.ringSpins) ring.object.rotation.z = t * ring.speed * (modeKey === "sentinel" ? 1.8 : 1);

    let scanLon: number | null = null;
    if (this.meridian) {
      this.meridian.visible = modeKey === "sentinel";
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

    for (const spark of this.sparks) {
      spark.r += spark.v;
      if (spark.r > 1.35) { spark.r = 0.9; spark.lat = Math.asin(rnd(-1, 1)); spark.lon = rnd(0, TAU); }
      const p = sph(spark.lat, spark.lon, spark.r);
      sparks.push(p, C.hot, (1 - (spark.r - 0.9) / 0.45) * front(this.depth(p)) * 0.8 * intro, 0.35, PointShape.Spark);
    }

    if (architect) {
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
    const onPath = (a: GraphNode, b: GraphNode): boolean => {
      const i = pathIndex.get(a), j = pathIndex.get(b);
      return routing && i !== undefined && j !== undefined && Math.abs(i - j) === 1;
    };

    for (const e of this.edges) {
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
        lines.polyline(this.arc(s.s.p, s.t.p, 0.22, 24), C.hot, 0.35 + 0.3 * Math.sin(t * 3 + i), true, Math.floor(t * 6));
      });
    }

    for (const n of visible) {
      const q = this.project(scale(n.p, 0.93));
      n.sx = q[0]; n.sy = q[1]; n.z = q[2];
    }
    for (const n of this.nodes) n.hidden = !visibleSet.has(n);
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

    lines.commit();
    sparks.commit();
    points.commit();
    composer.render();

    this.frames++;
    if (now - this.fpsT > 1000) {
      this.statsEl.setText(`${visible.length} notes · ${this.edges.length} links · ${this.frames} fps`);
      this.frames = 0;
      this.fpsT = now;
    }
  };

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
      grabbed = this.pick(px, py);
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
        cv.toggleClass("is-pointer", this.hover !== null);
      }
    });
    cv.addEventListener("pointerup", (e) => {
      if (drag && !moved) {
        const [x, y] = position(e);
        this.clickNode(this.pick(x, y));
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
    cv.addEventListener("pointerleave", () => { if (!drag) this.hover = null; });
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
