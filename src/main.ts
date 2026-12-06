import { Notice, Plugin, type WorkspaceLeaf } from "obsidian";
import { MODES, MODE_KEYS, isModeKey } from "./modes";
import { DEFAULT_SETTINGS, HoloGraphSettingTab, type HoloGraphSettings } from "./settings";
import { HoloGraphView, VIEW_TYPE_HOLO_GRAPH } from "./view";

export default class HoloGraphPlugin extends Plugin {
  settings: HoloGraphSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    await this.loadSettings();

    this.registerView(VIEW_TYPE_HOLO_GRAPH, (leaf) => new HoloGraphView(leaf, this));

    this.addRibbonIcon("globe", "Open holo graph", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-view",
      name: "Open graph view",
      callback: () => {
        void this.activateView();
      },
    });

    MODE_KEYS.forEach((key) => {
      this.addCommand({
        id: `switch-to-${key}`,
        name: `Switch to ${MODES[key].label} mode`,
        callback: async () => {
          this.settings.mode = key;
          await this.saveSettings();
          await this.activateView();
          this.refreshViews(false);
        },
      });
    });

    this.addCommand({
      id: "toggle-galaxy",
      name: "Toggle galaxy view",
      callback: async () => {
        await this.activateView();
        this.app.workspace.getLeavesOfType(VIEW_TYPE_HOLO_GRAPH).forEach((leaf) => {
          if (leaf.view instanceof HoloGraphView) leaf.view.toggleGalaxy();
        });
      },
    });

    this.addCommand({
      id: "reset-moved-notes",
      name: "Reset moved notes",
      callback: () => {
        void this.resetPins();
      },
    });

    // Keep pinned positions attached to notes when they are renamed or deleted.
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      const pin = this.settings.pins[oldPath];
      if (!pin) return;
      delete this.settings.pins[oldPath];
      this.settings.pins[file.path] = pin;
      void this.saveSettings();
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (!this.settings.pins[file.path]) return;
      delete this.settings.pins[file.path];
      void this.saveSettings();
    }));

    this.addSettingTab(new HoloGraphSettingTab(this.app, this));
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_HOLO_GRAPH)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE_HOLO_GRAPH, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  /** Updates open views. Pass `false` when only the look changed, to skip rebuilding the graph. */
  refreshViews(rebuild = true): void {
    this.app.workspace.getLeavesOfType(VIEW_TYPE_HOLO_GRAPH).forEach((leaf) => {
      if (leaf.view instanceof HoloGraphView) leaf.view.onSettingsChanged(rebuild);
    });
  }

  async resetPins(): Promise<void> {
    const count = Object.keys(this.settings.pins).length;
    this.settings.pins = {};
    await this.saveSettings();
    this.refreshViews();
    new Notice(count ? `Reset ${count} moved note${count === 1 ? "" : "s"}` : "No moved notes to reset");
  }

  async loadSettings(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<HoloGraphSettings>;
    this.settings = { ...DEFAULT_SETTINGS, ...saved, colors: { ...DEFAULT_SETTINGS.colors, ...saved.colors }, pins: { ...saved.pins } };
    if (!isModeKey(this.settings.mode)) this.settings.mode = DEFAULT_SETTINGS.mode;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
