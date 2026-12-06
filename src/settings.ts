import { App, PluginSettingTab, Setting } from "obsidian";
import { MODES, MODE_KEYS, rgbToHex, type ModeKey } from "./modes";
import type HoloGraphPlugin from "./main";

export interface HoloGraphSettings {
  mode: ModeKey;
  showTags: boolean;
  showOrphans: boolean;
  rotateSpeed: number;
  density: number;
  excludeFolders: string;
  briefingDays: number;
  decayDays: number;
  maxScan: number;
  /** Custom color per mode as "#rrggbb". Empty means the built-in color. */
  colors: Record<ModeKey, string>;
  /** Bloom strength of the glow. */
  glow: number;
  introAnimation: boolean;
  focusZoom: boolean;
  /** Open as a galaxy of clusters when the vault has more notes than this. 0 means never. */
  galaxyThreshold: number;
  /** Notes the user dragged into place: note path to a point on the unit sphere. */
  pins: Record<string, [number, number, number]>;
}

export const DEFAULT_SETTINGS: HoloGraphSettings = {
  mode: "navigator",
  showTags: false,
  showOrphans: true,
  rotateSpeed: 1,
  density: 1,
  excludeFolders: "node_modules, .git, dist, build, .next, .venv, vendor",
  briefingDays: 3,
  decayDays: 60,
  maxScan: 800,
  colors: { navigator: "", sentinel: "", architect: "" },
  glow: 0,
  introAnimation: true,
  focusZoom: true,
  galaxyThreshold: 150,
  pins: {},
};

export class HoloGraphSettingTab extends PluginSettingTab {
  plugin: HoloGraphPlugin;

  constructor(app: App, plugin: HoloGraphPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    const settings = this.plugin.settings;
    containerEl.empty();

    const save = async (): Promise<void> => {
      await this.plugin.saveSettings();
      this.plugin.refreshViews();
    };
    /** Saves a setting that only changes how the view looks, without rebuilding the graph. */
    const saveLook = async (): Promise<void> => {
      await this.plugin.saveSettings();
      this.plugin.refreshViews(false);
    };

    new Setting(containerEl)
      .setName("Mode")
      .setDesc("Navigator finds routes, Sentinel finds problems, Architect builds connections.")
      .addDropdown((dropdown) => {
        MODE_KEYS.forEach((key) => dropdown.addOption(key, `${MODES[key].label} · ${MODES[key].tagline}`));
        dropdown.setValue(settings.mode).onChange(async (value) => {
          settings.mode = value as ModeKey;
          await save();
        });
      });

    new Setting(containerEl).setName("Modes").setHeading();

    new Setting(containerEl)
      .setName("Briefing window")
      .setDesc("Navigator: notes edited within this many days pulse.")
      .addSlider((slider) =>
        slider.setLimits(1, 14, 1).setValue(settings.briefingDays).onChange(async (value) => {
          settings.briefingDays = value;
          await save();
        }),
      );

    new Setting(containerEl)
      .setName("Decay after")
      .setDesc("Sentinel: notes untouched for this many days are marked as decaying.")
      .addSlider((slider) =>
        slider.setLimits(14, 365, 1).setValue(settings.decayDays).onChange(async (value) => {
          settings.decayDays = value;
          await save();
        }),
      );

    new Setting(containerEl)
      .setName("Mention scan limit")
      .setDesc("Architect: how many of your most recently edited notes are scanned for unlinked mentions.")
      .addText((text) =>
        text.setValue(String(settings.maxScan)).onChange(async (value) => {
          const parsed = parseInt(value, 10);
          if (parsed > 0) {
            settings.maxScan = parsed;
            await save();
          }
        }),
      );

    new Setting(containerEl).setName("Graph").setHeading();

    const pinCount = Object.keys(settings.pins).length;
    new Setting(containerEl)
      .setName("Moved notes")
      .setDesc(pinCount ? `${pinCount} note${pinCount === 1 ? "" : "s"} pinned where you dragged them.` : "Drag a note on the sphere to pin it in place.")
      .addButton((button) =>
        button.setButtonText("Reset positions").setDisabled(pinCount === 0).onClick(async () => {
          await this.plugin.resetPins();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Galaxy view above")
      .setDesc("When the vault has more notes than this, the view opens as a galaxy: one small sphere per group of linked notes. Set to 0 to always open the single sphere.")
      .addSlider((slider) =>
        slider.setLimits(0, 1000, 10).setValue(settings.galaxyThreshold).onChange(async (value) => {
          settings.galaxyThreshold = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Show tags as nodes")
      .setDesc("Tags appear as diamond nodes linked to their notes.")
      .addToggle((toggle) =>
        toggle.setValue(settings.showTags).onChange(async (value) => {
          settings.showTags = value;
          await save();
        }),
      );

    new Setting(containerEl)
      .setName("Show orphan notes")
      .setDesc("Include notes with no links. Sentinel always shows them.")
      .addToggle((toggle) =>
        toggle.setValue(settings.showOrphans).onChange(async (value) => {
          settings.showOrphans = value;
          await save();
        }),
      );

    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc("Comma-separated folder names to skip anywhere in the vault, such as dependency or build folders.")
      .addText((text) =>
        text.setValue(settings.excludeFolders).onChange(async (value) => {
          settings.excludeFolders = value;
          await save();
        }),
      );

    new Setting(containerEl).setName("Appearance").setHeading();

    MODE_KEYS.forEach((key) => {
      const mode = MODES[key];
      new Setting(containerEl)
        .setName(`${mode.label} color`)
        .setDesc(settings.colors[key] ? "Custom color." : "Built-in color.")
        .addColorPicker((picker) =>
          picker.setValue(settings.colors[key] || rgbToHex(mode.rgb)).onChange(async (value) => {
            settings.colors[key] = value;
            await saveLook();
          }),
        )
        .addExtraButton((button) =>
          button.setIcon("rotate-ccw").setTooltip("Reset to the built-in color").onClick(async () => {
            settings.colors[key] = "";
            await saveLook();
            this.display();
          }),
        );
    });

    new Setting(containerEl)
      .setName("Glow strength")
      .setDesc("How much light blooms around notes and lines. Set to 0 for a crisp look.")
      .addSlider((slider) =>
        slider.setLimits(0, 3, 0.1).setValue(settings.glow).onChange(async (value) => {
          settings.glow = value;
          await saveLook();
        }),
      );

    new Setting(containerEl)
      .setName("Intro animation")
      .setDesc("Zoom in and assemble the sphere when the view opens.")
      .addToggle((toggle) =>
        toggle.setValue(settings.introAnimation).onChange(async (value) => {
          settings.introAnimation = value;
          await saveLook();
        }),
      );

    new Setting(containerEl)
      .setName("Zoom to focused note")
      .setDesc("Zoom in when you select a note, and back out when you clear it.")
      .addToggle((toggle) =>
        toggle.setValue(settings.focusZoom).onChange(async (value) => {
          settings.focusZoom = value;
          await saveLook();
        }),
      );

    new Setting(containerEl)
      .setName("Rotation speed")
      .setDesc("Set to 0 to stop the idle spin.")
      .addSlider((slider) =>
        slider.setLimits(0, 3, 0.25).setValue(settings.rotateSpeed).onChange(async (value) => {
          settings.rotateSpeed = value;
          await saveLook();
        }),
      );

    new Setting(containerEl)
      .setName("Hologram density")
      .setDesc("Lower this if the view feels slow.")
      .addSlider((slider) =>
        slider.setLimits(0.2, 2, 0.1).setValue(settings.density).onChange(async (value) => {
          settings.density = value;
          await save();
        }),
      );
  }
}
