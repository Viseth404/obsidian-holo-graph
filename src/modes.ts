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
    bgOuter: "#02050a",
    abilities: [
      ["Pathfinder", "Click two notes to trace how your ideas connect."],
      ["Briefing", "Recently edited notes pulse so you know where you left off."],
    ],
    hint: "Click a note to set the start · click another to trace the path · double-click to open",
  },
  sentinel: {
    label: "Sentinel",
    tagline: "Scan · critique",
    sub: "Integrity scan · running",
    rgb: "255,60,70",
    hot: "255,190,190",
    bgInner: "#1a0507",
    bgOuter: "#050102",
    abilities: [
      ["Threat scan", "Finds orphan notes and links to notes that don't exist yet."],
      ["Decay", "Notes you haven't touched in a long time glitch and fade."],
    ],
    hint: "Click an issue on the right to jump to it · double-click a note to open",
  },
  architect: {
    label: "Architect",
    tagline: "Build · connect",
    sub: "Blueprint mode · online",
    rgb: "41,224,255",
    hot: "210,250,255",
    bgInner: "#061a26",
    bgOuter: "#01060a",
    abilities: [
      ["Blueprint", "Notes regroup into rings by their most specific tag, or by folder."],
      ["Suggest and forge", "Dashed arcs are mentions you never linked. Accept them, or forge a new note off any node."],
    ],
    hint: "Accept suggested links on the right · click a note, then forge · double-click to open",
  },
};

export const isModeKey = (value: unknown): value is ModeKey =>
  typeof value === "string" && (MODE_KEYS as string[]).includes(value);
