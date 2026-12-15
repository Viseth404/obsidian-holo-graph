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

/**
 * Splits a graph into communities with the Louvain method (greedy modularity, then merging).
 * Deterministic. Returns a community id per node; isolated nodes get their own id.
 */
export const communities = (count: number, edges: Array<[number, number]>): number[] => {
  let n = count;
  let adj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map<number, number>());
  let self: number[] = new Array<number>(n).fill(0);
  for (const [a, b] of edges) {
    if (a === b) continue;
    adj[a].set(b, (adj[a].get(b) ?? 0) + 1);
    adj[b].set(a, (adj[b].get(a) ?? 0) + 1);
  }
  let member = Array.from({ length: count }, (_, i) => i);

  for (let level = 0; level < 10; level++) {
    const k = adj.map((links, i) => {
      let sum = 2 * self[i];
      for (const w of links.values()) sum += w;
      return sum;
    });
    const m2 = k.reduce((a, b) => a + b, 0);
    if (!m2) break;
    const comm = Array.from({ length: n }, (_, i) => i);
    const tot = k.slice();
    let improved = false;
    for (let pass = 0; pass < 20; pass++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        const current = comm[i];
        const links = new Map<number, number>();
        for (const [j, w] of adj[i]) links.set(comm[j], (links.get(comm[j]) ?? 0) + w);
        tot[current] -= k[i];
        let best = current, bestGain = (links.get(current) ?? 0) - (tot[current] * k[i]) / m2;
        for (const [c, w] of links) {
          const gain = w - (tot[c] * k[i]) / m2;
          if (gain > bestGain + 1e-12) { best = c; bestGain = gain; }
        }
        tot[best] += k[i];
        if (best !== current) { comm[i] = best; moved = true; improved = true; }
      }
      if (!moved) break;
    }
    if (!improved) break;

    // Merge each community into one node and repeat on the smaller graph.
    const ids = new Map<number, number>();
    comm.forEach((c) => { if (!ids.has(c)) ids.set(c, ids.size); });
    const size = ids.size;
    const nextAdj: Array<Map<number, number>> = Array.from({ length: size }, () => new Map<number, number>());
    const nextSelf: number[] = new Array<number>(size).fill(0);
    for (let i = 0; i < n; i++) {
      const ci = ids.get(comm[i]) ?? 0;
      nextSelf[ci] += self[i];
      for (const [j, w] of adj[i]) {
        const cj = ids.get(comm[j]) ?? 0;
        if (ci === cj) nextSelf[ci] += w / 2;
        else nextAdj[ci].set(cj, (nextAdj[ci].get(cj) ?? 0) + w);
      }
    }
    member = member.map((x) => ids.get(comm[x]) ?? 0);
    n = size;
    adj = nextAdj;
    self = nextSelf;
  }
  return member;
};
