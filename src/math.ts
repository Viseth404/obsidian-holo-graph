export type Vec3 = [number, number, number];
/** Screen x, screen y, and depth (z) after projection. */
export type Projected = [number, number, number];

export const TAU = Math.PI * 2;
export const DAY_MS = 86_400_000;

export const rnd = (a: number, b: number): number => a + Math.random() * (b - a);

export const sph = (lat: number, lon: number, r: number): Vec3 => [
  r * Math.cos(lat) * Math.cos(lon),
  r * Math.sin(lat),
  r * Math.cos(lat) * Math.sin(lon),
];

export const norm = (p: Vec3): Vec3 => {
  const l = Math.hypot(p[0], p[1], p[2]) || 1;
  return [p[0] / l, p[1] / l, p[2] / l];
};

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];

/** Moves `a` a fraction `t` toward `b` and keeps the result on the unit sphere. */
export const lerpOnSphere = (a: Vec3, b: Vec3, t: number): Vec3 =>
  norm([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);

export const randUnit = (): Vec3 => sph(Math.asin(rnd(-1, 1)), rnd(0, TAU), 1);

/** 1 for points facing the viewer, 0 for points at the back. */
export const front = (z: number): number => (1 - z) / 2;

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches `label` as a whole word, in any script. Group 2 is the matched text. */
export const mentionRegExp = (label: string, flags: string): RegExp =>
  new RegExp(`(^|[^\\p{L}\\p{N}_])(${escapeRegExp(label)})(?=$|[^\\p{L}\\p{N}_])`, flags);

/** Stable pseudo-random number in [0, 1) for a string and a salt. */
export const hash01 = (s: string, salt: number): number => {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
};

export const edgeKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

export const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
