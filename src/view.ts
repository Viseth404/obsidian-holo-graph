import { ItemView, Notice, TFile, debounce, getAllTags, normalizePath, type WorkspaceLeaf } from "obsidian";
import {
  DAY_MS, FRONTMATTER_RE, TAU, add, edgeKey, front, hash01, lerpOnSphere, mentionRegExp, norm, randUnit, rnd,
  scale, sleep, sph, type Projected, type Vec3,
} from "./math";
import { MODES, MODE_KEYS, type ModeKey } from "./modes";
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
}
interface GraphEdge { s: GraphNode; t: GraphNode; k: string }
interface Ghost { id: string; src: GraphNode; off: Vec3 }
interface Suggestion { s: GraphNode; t: GraphNode; why: string }
interface Fragment { pts: Vec3[]; ph: number; sp: number; w: number }
interface ShellPanel { lines: Array<[Vec3, Vec3]>; ph: number }
interface Ring { r: number; tx: number; tz: number; sp: number; gaps: number }
interface Spark { lat: number; lon: number; r: number; v: number }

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

  private frags: Fragment[] = [];
  private shellPanels: ShellPanel[] = [];
  private rings: Ring[] = [];
  private sparks: Spark[] = [];
  private grid: Vec3[][] = [];

  private rotY = 0;
  private rotX = -0.25;
  private targetY: number | null = null;
  private targetX: number | null = null;
  private zoom = 1;
  private autoSpin = true;
  private idleAt = 0;
  private scanAt = performance.now();
  private cY = 1; private sY = 0; private cX = 1; private sX = 0;
  private R = 1; private CX = 0; private CY = 0;
  private W = 1; private H = 1;

  private hover: GraphNode | null = null;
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
  private ctx!: CanvasRenderingContext2D;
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
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D is not available");
    this.ctx = ctx;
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

    this.buildShell();
    this.rebuildGraph();
    this.applyMode();
    this.bindPointer();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(root);
    this.resize();

    this.registerEvent(this.app.metadataCache.on("resolved", () => this.requestRebuild()));
    this.registerEvent(this.app.vault.on("create", () => this.requestRebuild()));
    this.registerEvent(this.app.vault.on("delete", () => this.requestRebuild()));
    this.registerEvent(this.app.vault.on("rename", () => this.requestRebuild()));
    this.registerInterval(window.setInterval(() => this.clockEl.setText(new Date().toTimeString().slice(0, 8)), 1000));
    this.raf = window.requestAnimationFrame(this.frame);
  }

  async onClose(): Promise<void> {
    this.scanToken++;
    window.cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
  }

  /* ---------- modes ---------- */

  private async setMode(key: ModeKey): Promise<void> {
    this.plugin.settings.mode = key;
    await this.plugin.saveSettings();
    this.applyMode();
  }

  private applyMode(): void {
    const mode = MODES[this.mode];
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

  onSettingsChanged(): void {
    this.buildShell();
    this.rebuildGraph();
    this.applyMode();
  }

  private clearSelection(silent = false): void {
    this.focus = null;
    this.pathA = null;
    this.pathB = null;
    this.path = [];
    if (!silent) this.renderPanel();
  }

  private resize(): void {
    const rect = this.contentEl.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.W = Math.max(1, rect.width);
    this.H = Math.max(1, rect.height);
    this.canvas.width = this.W * dpr;
    this.canvas.height = this.H * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ---------- hologram geometry ---------- */

  private buildShell(): void {
    const d = Math.max(0.2, this.plugin.settings.density);
    this.frags = [];
    for (let i = 0; i < Math.round(950 * d); i++) {
      const r = rnd(0.72, 1.04), lat = Math.asin(rnd(-0.98, 0.98)), lon = rnd(0, TAU);
      const alongLat = Math.random() < 0.55, len = rnd(0.03, Math.random() < 0.15 ? 0.6 : 0.18);
      const pts: Vec3[] = [];
      for (let k = 0; k <= 5; k++) {
        const f = (k / 5) * len;
        pts.push(alongLat ? sph(lat, lon + f, r) : sph(lat + f, lon, r));
      }
      this.frags.push({ pts, ph: rnd(0, TAU), sp: rnd(0.5, 3), w: rnd(0.6, 1.8) });
    }

    this.shellPanels = [];
    for (let i = 0; i < Math.round(60 * d); i++) {
      const lat = Math.asin(rnd(-0.85, 0.85)), lon = rnd(0, TAU), r = rnd(0.95, 1.12);
      const w = rnd(0.04, 0.12), h = rnd(0.05, 0.2);
      const c = sph(lat, lon, r);
      const east: Vec3 = [-Math.sin(lon), 0, Math.cos(lon)];
      const north: Vec3 = [-Math.sin(lat) * Math.cos(lon), Math.cos(lat), -Math.sin(lat) * Math.sin(lon)];
      const P = (a: number, b: number): Vec3 => add(c, add(scale(east, a * w), scale(north, b * h)));
      const lines: Array<[Vec3, Vec3]> = [
        [P(-1, -1), P(1, -1)], [P(1, -1), P(1, 1)], [P(1, 1), P(-1, 1)], [P(-1, 1), P(-1, -1)],
      ];
      const rungs = 2 + Math.floor(Math.random() * 5);
      for (let k = 1; k < rungs; k++) {
        const b = -1 + (2 * k) / rungs;
        lines.push([P(-1, b), P(1, b)]);
      }
      this.shellPanels.push({ lines, ph: rnd(0, TAU) });
    }

    this.rings = [0.55, 0.47, 0.4, 0.3, 0.18].map((r, i) => ({
      r, tx: rnd(-1.2, 1.2), tz: rnd(-1.2, 1.2), sp: (i % 2 ? -1 : 1) * rnd(0.2, 0.7), gaps: 3 + (i % 3),
    }));
    this.sparks = Array.from({ length: Math.round(150 * d) }, () => ({
      lat: Math.asin(rnd(-1, 1)), lon: rnd(0, TAU), r: rnd(0.9, 1.3), v: rnd(0.001, 0.004),
    }));

    this.grid = [];
    const rad = Math.PI / 180;
    for (let la = -75; la <= 75; la += 15) {
      const pts: Vec3[] = [];
      for (let lo = 0; lo <= 360; lo += 10) pts.push(sph(la * rad, lo * rad, 1.02));
      this.grid.push(pts);
    }
    for (let lo = 0; lo < 360; lo += 20) {
      const pts: Vec3[] = [];
      for (let la = -90; la <= 90; la += 10) pts.push(sph(la * rad, lo * rad, 1.02));
      this.grid.push(pts);
    }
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
      const home = old ? old.home : randUnit();
      const node: GraphNode = {
        id, label, kind, file, home, bp: [0, 1, 0], p: old ? old.p : [...home], v: [0, 0, 0],
        deg: 0, age: 0, group: "other", sx: 0, sy: 0, z: 0, hidden: false,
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

  private stroke(pts: Projected[], rgb: string, alpha: number, width: number, dash?: number[]): void {
    const ctx = this.ctx;
    ctx.setLineDash(dash ?? []);
    ctx.beginPath();
    pts.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])));
    if (!dash) {
      ctx.strokeStyle = `rgba(${rgb},${alpha * 0.22})`;
      ctx.lineWidth = width * 3.5;
      ctx.stroke();
    }
    ctx.strokeStyle = `rgba(${rgb},${alpha})`;
    ctx.lineWidth = width;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Great-circle arc between two points on the sphere, lifted off the surface. */
  private arc(a: Vec3, b: Vec3, lift = 0.13): Projected[] {
    const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
    const omega = Math.acos(dot) || 1e-3, so = Math.sin(omega), pts: Projected[] = [];
    for (let i = 0; i <= 14; i++) {
      const t = i / 14, s1 = Math.sin((1 - t) * omega) / so, s2 = Math.sin(t * omega) / so;
      const r = 0.93 + lift * Math.sin(Math.PI * t);
      pts.push(this.project([(a[0] * s1 + b[0] * s2) * r, (a[1] * s1 + b[1] * s2) * r, (a[2] * s1 + b[2] * s2) * r]));
    }
    return pts;
  }

  private readonly frame = (now: number): void => {
    this.raf = window.requestAnimationFrame(this.frame);
    if (!this.contentEl.isShown()) return;

    const ctx = this.ctx, t = now / 1000, modeKey = this.mode, M = MODES[modeKey], settings = this.plugin.settings;
    const W = this.W, H = this.H;
    this.layoutStep();

    if (this.autoSpin && this.targetY === null) this.rotY += (modeKey === "sentinel" ? 0.0035 : 0.0022) * settings.rotateSpeed;
    if (!this.autoSpin && now - this.idleAt > 5000) this.autoSpin = true;
    if (this.targetY !== null && this.targetX !== null) {
      this.rotY += (this.targetY - this.rotY) * 0.08;
      this.rotX += (this.targetX - this.rotX) * 0.08;
      if (Math.abs(this.targetY - this.rotY) < 0.002 && Math.abs(this.targetX - this.rotX) < 0.002) this.targetY = this.targetX = null;
    }
    this.cY = Math.cos(this.rotY); this.sY = Math.sin(this.rotY);
    this.cX = Math.cos(this.rotX); this.sX = Math.sin(this.rotX);
    this.R = Math.min(W, H) * 0.34 * this.zoom;
    this.CX = W / 2;
    this.CY = H / 2 + 14;
    const { CX, CY, R } = this;
    for (const n of this.nodes) n.p = lerpOnSphere(n.p, modeKey === "architect" ? n.bp : n.home, 0.06);

    ctx.globalCompositeOperation = "source-over";
    const bg = ctx.createRadialGradient(CX, CY, 0, CX, CY, Math.max(W, H) * 0.7);
    bg.addColorStop(0, M.bgInner);
    bg.addColorStop(1, M.bgOuter);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = "lighter";
    ctx.lineCap = "round";

    const core = ctx.createRadialGradient(CX, CY, 0, CX, CY, R * 0.6);
    core.addColorStop(0, `rgba(${M.hot},.5)`);
    core.addColorStop(0.15, `rgba(${M.rgb},.22)`);
    core.addColorStop(1, `rgba(${M.rgb},0)`);
    ctx.fillStyle = core;
    ctx.beginPath(); ctx.arc(CX, CY, R * 0.6, 0, TAU); ctx.fill();

    const glitch = modeKey === "sentinel" && Math.sin(t * 7.3) > 0.93;
    if (modeKey === "architect") {
      for (const line of this.grid) {
        const pts = line.map((p) => this.project(p));
        this.stroke(pts, M.rgb, 0.05 + 0.25 * front(pts[Math.floor(pts.length / 2)][2]), 0.7);
      }
      this.frags.forEach((f, i) => {
        if (i % 3) return;
        const pts = f.pts.map((p) => this.project(p));
        this.stroke(pts, M.rgb, 0.05 + 0.4 * front(pts[2][2]) ** 2, 0.7);
      });
      const G = this.groups.length;
      ctx.font = "10px Menlo, monospace";
      this.groups.forEach((group, gi) => {
        const lat = (G > 1 ? 0.95 - gi * (1.9 / (G - 1)) : 0) * 0.85;
        const q = this.project(sph(lat, -this.rotY + Math.PI / 2 + 1.3, 1.12));
        ctx.fillStyle = `rgba(${M.rgb},.55)`;
        ctx.fillText(`— ${group.toUpperCase()}`, q[0], q[1]);
      });
    } else {
      for (const f of this.frags) {
        const pts = f.pts.map((p) => this.project(p)), fr = front(pts[2][2]), flicker = 0.65 + 0.35 * Math.sin(t * f.sp + f.ph);
        if (glitch) pts.forEach((q) => { q[0] += rnd(-6, 6); });
        this.stroke(pts, M.rgb, (0.08 + 0.7 * fr * fr) * flicker, f.w * (0.6 + 0.6 * fr));
      }
      for (const panel of this.shellPanels) {
        const flicker = 0.6 + 0.4 * Math.sin(t * 1.3 + panel.ph);
        for (const [p0, p1] of panel.lines) {
          const a = this.project(p0), b = this.project(p1);
          this.stroke([a, b], M.rgb, (0.05 + 0.5 * front((a[2] + b[2]) / 2) ** 2) * flicker, 0.9);
        }
      }
    }

    for (const ring of this.rings) {
      const angle = t * ring.sp * (modeKey === "sentinel" ? 1.8 : 1);
      const ca = Math.cos(ring.tx), sa = Math.sin(ring.tx), cb = Math.cos(ring.tz), sb = Math.sin(ring.tz);
      for (let g = 0; g < ring.gaps; g++) {
        const pts: Projected[] = [], a0 = angle + (g * TAU) / ring.gaps, len = (TAU / ring.gaps) * 0.72;
        for (let k = 0; k <= 24; k++) {
          const a = a0 + (len * k) / 24, x = Math.cos(a) * ring.r, y = Math.sin(a) * ring.r, y1 = y * ca, z1 = y * sa;
          pts.push(this.project([x * cb - y1 * sb, x * sb + y1 * cb, z1]));
        }
        this.stroke(pts, M.rgb, 0.5, ring.r < 0.25 ? 2.2 : 1.3);
      }
    }

    for (const spark of this.sparks) {
      spark.r += spark.v;
      if (spark.r > 1.35) { spark.r = 0.9; spark.lat = Math.asin(rnd(-1, 1)); spark.lon = rnd(0, TAU); }
      const q = this.project(sph(spark.lat, spark.lon, spark.r)), a = (1 - (spark.r - 0.9) / 0.45) * front(q[2]);
      ctx.fillStyle = `rgba(${M.hot},${a * 0.8})`;
      ctx.fillRect(q[0], q[1], 1.6, 1.6);
    }

    let scanLon: number | null = null;
    if (modeKey === "sentinel") {
      scanLon = (((now - this.scanAt) / 1000) * 1.2) % TAU;
      const pts: Projected[] = [];
      for (let k = 0; k <= 30; k++) pts.push(this.project(sph(-Math.PI / 2 + (Math.PI * k) / 30, scanLon, 1.08)));
      this.stroke(pts, M.hot, 0.8, 2.4);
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
      const pts = this.arc(e.s.p, e.t.p), mid = front(pts[7][2]);
      const isPath = onPath(e.s, e.t), on = isPath || (active !== null && (e.s === active || e.t === active));
      const freshAt = this.fresh.get(e.k), isFresh = freshAt !== undefined && now - freshAt < 3000;
      const dim = routing ? !isPath : active !== null && !on;
      const alpha = isFresh ? 1 : dim ? 0.05 : on ? 1 : 0.14 + 0.45 * mid;
      this.stroke(pts, on || isFresh ? M.hot : M.rgb, alpha, isPath ? 2.6 : on || isFresh ? 1.8 : 1);
      if (!dim) {
        const speed = isPath ? 1.2 : 0.4;
        const k = Math.floor(((t * speed + e.s.deg * 0.13 + e.t.deg * 0.07) % 1) * 14), q = pts[k];
        ctx.fillStyle = `rgba(${M.hot},${on ? 1 : 0.35 + 0.5 * mid})`;
        ctx.beginPath(); ctx.arc(q[0], q[1], isPath ? 3.5 : 2, 0, TAU); ctx.fill();
      }
    }

    if (modeKey === "sentinel") {
      ctx.font = "10px Menlo, monospace";
      for (const ghost of this.ghosts) {
        const gp = norm(add(ghost.src.p, ghost.off));
        const pts = this.arc(ghost.src.p, gp, 0.06), q = this.project(scale(gp, 0.93)), fr = front(q[2]);
        const flick = Math.sin(t * 9 + ghost.id.length) > 0;
        this.stroke(pts, M.rgb, (flick ? 0.9 : 0.3) * (0.3 + 0.7 * fr), 1.2, [4, 5]);
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = `rgba(${M.hot},${0.4 + 0.6 * fr})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(q[0], q[1], 7, 0, TAU); ctx.stroke();
        ctx.setLineDash([]);
        if (fr > 0.5) {
          ctx.fillStyle = `rgba(${M.hot},${fr})`;
          ctx.fillText(`✕ ${ghost.id.toUpperCase()} (MISSING)`, q[0] + 12, q[1] + 3);
        }
      }
    }
    if (modeKey === "architect") {
      this.suggestions.forEach((s, i) => {
        const pts = this.arc(s.s.p, s.t.p, 0.22);
        ctx.lineDashOffset = -t * 20;
        this.stroke(pts, M.hot, 0.3 + 0.3 * Math.sin(t * 3 + i), 1.3, [6, 6]);
        ctx.lineDashOffset = 0;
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
      let rgb = n === active || hit || inPath || endpoint ? M.hot : M.rgb;
      let alpha = lit ? 0.25 + 0.75 * fr : 0.07;
      let x = n.sx;
      const y = n.sy, k = highlighted ? 1 : crowd;
      let r = (3 + Math.sqrt(n.deg) * 2.2) * (0.6 + 0.6 * fr) * Math.sqrt(this.zoom) * Math.sqrt(k);
      let tag: string | null = null;

      if (modeKey === "navigator" && n.file && n.age <= settings.briefingDays && !routing) {
        const pulse = (t * 1.2 + n.deg * 0.1) % 1;
        ctx.strokeStyle = `rgba(${M.hot},${(1 - pulse) * 0.8 * fr})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(x, y, r + 4 + pulse * 16, 0, TAU); ctx.stroke();
        tag = n.age ? `${n.age}D` : "NEW";
      }
      if (modeKey === "sentinel" && n.file) {
        if (n.deg === 0) { rgb = M.hot; alpha = 0.5 + 0.5 * Math.abs(Math.sin(t * 4)); r = Math.max(r, 6); tag = "ORPHAN"; lit = true; }
        if (n.age >= settings.decayDays) {
          alpha *= 0.45 + 0.25 * Math.sin(t * 13 + n.age);
          x += Math.sin(t * 31 + n.age) * 2.2;
          tag ??= `DECAY ${n.age}D`;
        }
        if (scanLon !== null) {
          const lon = Math.atan2(n.home[2], n.home[0]);
          const d = Math.abs(((lon - scanLon + TAU * 1.5) % TAU) - Math.PI);
          if (d < 0.15) { alpha = 1; rgb = M.hot; }
        }
      }

      if (k > 0.35 || n.deg > 2 || tag) {
        const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 4);
        glow.addColorStop(0, `rgba(${rgb},${alpha * 0.9 * Math.max(k, tag ? 0.8 : 0)})`);
        glow.addColorStop(1, `rgba(${rgb},0)`);
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(x, y, r * 4, 0, TAU); ctx.fill();
      }
      ctx.strokeStyle = `rgba(${rgb},${alpha})`;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      if (modeKey === "architect" || n.kind === "tag") {
        ctx.moveTo(x, y - r * 1.2); ctx.lineTo(x + r * 1.2, y); ctx.lineTo(x, y + r * 1.2); ctx.lineTo(x - r * 1.2, y); ctx.closePath();
      } else {
        ctx.arc(x, y, r, 0, TAU);
      }
      ctx.stroke();
      ctx.fillStyle = `rgba(${M.hot},${alpha})`;
      ctx.beginPath(); ctx.arc(x, y, r * 0.4, 0, TAU); ctx.fill();

      if (n === active || hit || endpoint) {
        const a0 = t * 2.5;
        ctx.strokeStyle = `rgba(${M.hot},.9)`;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(x, y, r + 9, a0, a0 + 2.2); ctx.stroke();
        ctx.beginPath(); ctx.arc(x, y, r + 9, a0 + 3.3, a0 + 4.6); ctx.stroke();
      }
      const important = n.deg > this.labelDeg || tag !== null || highlighted || modeKey === "architect";
      if (lit && important && (fr > 0.6 || n === active || hit || inPath)) {
        ctx.font = `${n === active ? 13 : 10}px Menlo, monospace`;
        ctx.fillStyle = `rgba(${rgb},${n === active || inPath ? 1 : Math.min(1, (fr - 0.45) * 2.2)})`;
        ctx.fillText(n.label.toUpperCase() + (tag ? `  [${tag}]` : ""), x + r + 9, y + 3);
      }
    }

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
    this.renderPanel();
  }

  private clickNode(n: GraphNode | null): void {
    if (this.mode === "navigator") {
      if (!n) return;
      if (!this.pathA || this.pathB) {
        this.pathA = n; this.pathB = null; this.path = []; this.focus = n; this.flyTo(n);
      } else if (n !== this.pathA) {
        this.pathB = n;
        this.path = this.findPath(this.pathA, this.pathB);
        this.focus = null;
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
    const position = (e: MouseEvent): [number, number] => {
      const rect = cv.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };

    cv.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY };
      moved = false;
      cv.setPointerCapture(e.pointerId);
      cv.addClass("is-grabbing");
    });
    cv.addEventListener("pointermove", (e) => {
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        if (!moved) return;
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
      drag = null;
      cv.removeClass("is-grabbing");
    });
    cv.addEventListener("pointercancel", () => { drag = null; cv.removeClass("is-grabbing"); });
    cv.addEventListener("pointerleave", () => { if (!drag) this.hover = null; });
    cv.addEventListener("dblclick", (e) => {
      const [x, y] = position(e);
      this.openNode(this.pick(x, y));
    });
    cv.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.zoom = Math.max(0.5, Math.min(2.5, this.zoom * (e.deltaY < 0 ? 1.08 : 0.93)));
    }, { passive: false });
  }
}
