export type ModeKey = "navigator" | "sentinel" | "architect";

export interface ModeDefinition {
  label: string;
  tagline: string;
  sub: string;
  /** Base color as "r,g,b" for canvas drawing. */
  rgb: string;
  /** Highlight color as "r,g,b". */
  hot: string;
  bgInner: string;
  bgOuter: string;
  abilities: Array<[name: string, description: string]>;
  hint: string;
}

export const MODE_KEYS: ModeKey[] = ["navigator", "sentinel", "architect"];

export const MODES: Record<ModeKey, ModeDefinition> = {
  navigator: {
    label: "Navigator",
    tagline: "Assist · navigate",
    sub: "Navigation core · online",
    rgb: "255,176,52",
    hot: "255,236,180",
    bgInner: "#0b1628",
    bgOuter: "#010205",
    abilities: [
      ["Pathfinder", "Click two notes to trace how your ideas connect."],
      ["Briefing", "Recently edited notes pulse so you know where you left off."],
    ],
    hint: "Click a note to set the start · click another to trace the path · drag a note to move it · double-click to open",
  },
  sentinel: {
    label: "Sentinel",
    tagline: "Scan · critique",
    sub: "Integrity scan · running",
    rgb: "255,60,70",
    hot: "255,190,190",
    bgInner: "#1a0507",
    bgOuter: "#030001",
    abilities: [
      ["Threat scan", "Finds orphan notes and links to notes that don't exist yet."],
      ["Decay", "Notes you haven't touched in a long time glitch and fade."],
    ],
    hint: "Click an issue on the right to jump to it · drag a note to move it · double-click to open",
  },
  architect: {
    label: "Architect",
    tagline: "Build · connect",
    sub: "Blueprint mode · online",
    rgb: "41,224,255",
    hot: "210,250,255",
    bgInner: "#061a26",
    bgOuter: "#000305",
    abilities: [
      ["Blueprint", "Notes regroup into rings by their most specific tag, or by folder."],
      ["Suggest and forge", "Dashed arcs are mentions you never linked. Accept them, or forge a new note off any node."],
    ],
    hint: "Accept suggested links on the right · click a note, then forge · drag a note to move it · double-click to open",
  },
};

export const isModeKey = (value: unknown): value is ModeKey =>
  typeof value === "string" && (MODE_KEYS as string[]).includes(value);

/** Colors as "r,g,b" strings (0-255), ready for canvas and CSS. */
export interface Palette {
  rgb: string;
  hot: string;
  bgInner: string;
  bgOuter: string;
}

const HEX_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

export const hexToRgb = (hex: string): [number, number, number] | null => {
  const m = HEX_RE.exec(hex.trim());
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
};

export const rgbToHex = (rgb: string): string =>
  "#" + rgb.split(",").map((c) => Number(c).toString(16).padStart(2, "0")).join("");

const hexToRgbString = (hex: string): string => (hexToRgb(hex) ?? [0, 0, 0]).join(",");

/** The palette for a mode, using the user's custom color when one is set. */
export const paletteFor = (key: ModeKey, customHex?: string): Palette => {
  const mode = MODES[key];
  const custom = customHex ? hexToRgb(customHex) : null;
  if (!custom) {
    return { rgb: mode.rgb, hot: mode.hot, bgInner: hexToRgbString(mode.bgInner), bgOuter: hexToRgbString(mode.bgOuter) };
  }
  const mix = (c: number, target: number, k: number): number => Math.round(c + (target - c) * k);
  const [r, g, b] = custom;
  return {
    rgb: `${r},${g},${b}`,
    hot: `${mix(r, 255, 0.7)},${mix(g, 255, 0.7)},${mix(b, 255, 0.7)}`,
    bgInner: `${mix(r, 6, 0.93)},${mix(g, 8, 0.93)},${mix(b, 14, 0.93)}`,
    bgOuter: `${mix(r, 1, 0.99)},${mix(g, 2, 0.99)},${mix(b, 4, 0.99)}`,
  };
};
