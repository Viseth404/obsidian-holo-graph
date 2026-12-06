import { Plugin, type WorkspaceLeaf } from "obsidian";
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

  async loadSettings(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<HoloGraphSettings>;
    this.settings = { ...DEFAULT_SETTINGS, ...saved, colors: { ...DEFAULT_SETTINGS.colors, ...saved.colors } };
    if (!isModeKey(this.settings.mode)) this.settings.mode = DEFAULT_SETTINGS.mode;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
