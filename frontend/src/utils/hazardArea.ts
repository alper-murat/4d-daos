// The surface hazard area: the outline that 99% of the pieces landing within the hour come
// down in, for ships and anyone below (a maritime hazard area, or its equivalent on land),
// and when it is in force: from the first touchdown until 99% of them are down. Built from
// the debris footprint (every simulated fragment's touchdown, utils/footprintFx.ts).
//
// The outline is a convex polygon, as real hazard areas are: the 1% of touchdowns furthest
// from the middle (by Mahalanobis distance, so a long thin footprint keeps its length) are
// left out, unless they are heavy (over 1 kg: a launch's engines land furthest of all), and
// the convex hull of the rest is widened by a margin with rounded corners.

import type { DebrisFootprint } from "../types";

type LonLat = [number, number];

export interface HazardArea {
  ring: LonLat[];
  areaKm2: number;
  /** In force from the first touchdown until 99% of the pieces that land are down */
  fromMin: number;
  toMin: number;
  /** The southernmost point of the outline: the label goes below it, clear of the volumes */
  bottom: LonLat;
  /** Pieces it is drawn for: those that land within the hour */
  pieces: number;
}

const COVER = 0.99;
const cache = new WeakMap<DebrisFootprint, HazardArea | null>();

function convexHull(pts: [number, number][]): [number, number][] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: number[], a: number[], b: number[]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: [number, number][] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

function polygonArea(ring: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

export function hazardArea(fp: DebrisFootprint | null | undefined): HazardArea | null {
  if (!fp) return null;
  if (cache.has(fp)) return cache.get(fp) ?? null;
  const pts = fp.impacts;
  if (pts.length < 20) {
    cache.set(fp, null);
    return null;
  }
  const n = pts.length;
  let lon0 = 0;
  let lat0 = 0;
  for (const p of pts) {
    lon0 += p[0];
    lat0 += p[1];
  }
  lon0 /= n;
  lat0 /= n;
  const kx = 111.2 * Math.cos((lat0 * Math.PI) / 180);
  const xy = pts.map((p) => [(p[0] - lon0) * kx, (p[1] - lat0) * 111.2] as [number, number]);

  // Leave out the 1% furthest from the middle, measured against the footprint's own spread,
  // but never a heavy piece (mass class 0)
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const [x, y] of xy) {
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  sxx /= n;
  syy /= n;
  sxy /= n;
  const det = Math.max(1e-6, sxx * syy - sxy * sxy);
  const d2 = xy.map(([x, y]) => (syy * x * x - 2 * sxy * x * y + sxx * y * y) / det);
  const cut = [...d2].sort((a, b) => a - b)[Math.min(n - 1, Math.ceil(COVER * n) - 1)];
  const kept = xy.filter((_, i) => d2[i] <= cut || pts[i][3] === 0);

  // Hull of the rest, widened by a margin with rounded corners (hull of circles round it)
  const hull = convexHull(kept);
  const margin = Math.max(5, Math.min(40, 0.08 * Math.sqrt(Math.max(1, polygonArea(hull)))));
  const round: [number, number][] = [];
  for (const [x, y] of hull) {
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * 2 * Math.PI;
      round.push([x + margin * Math.cos(a), y + margin * Math.sin(a)]);
    }
  }
  const outline = convexHull(round);
  const ring: LonLat[] = outline.map(([x, y]) => [lon0 + x / kx, lat0 + y / 111.2]);
  let bottom = ring[0];
  for (const p of ring) if (p[1] < bottom[1]) bottom = p;

  const area: HazardArea = {
    ring,
    areaKm2: polygonArea(outline),
    fromMin: pts[0][2],
    toMin: pts[Math.min(n - 1, Math.ceil(COVER * n) - 1)][2],
    bottom,
    pieces: n,
  };
  cache.set(fp, area);
  return area;
}

/** The outline cut into dashes about dashKm long with gapKm between, along the ring */
export function dashRing(ring: LonLat[], dashKm: number, gapKm: number): LonLat[][] {
  if (ring.length < 2) return [];
  const lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  const kx = 111.2 * Math.cos((lat0 * Math.PI) / 180);
  const closed = [...ring, ring[0]];
  const dashes: LonLat[][] = [];
  let cur: LonLat[] = [closed[0]];
  let on = true;
  let left = dashKm;
  for (let i = 1; i < closed.length; i++) {
    let [ax, ay] = closed[i - 1];
    const [bx, by] = closed[i];
    let seg = Math.hypot((bx - ax) * kx, (by - ay) * 111.2);
    while (seg > 1e-9) {
      if (seg <= left) {
        left -= seg;
        if (on) cur.push([bx, by]);
        seg = 0;
      } else {
        const w = left / seg;
        const mx = ax + (bx - ax) * w;
        const my = ay + (by - ay) * w;
        if (on) {
          cur.push([mx, my]);
          dashes.push(cur);
        } else {
          cur = [[mx, my]];
        }
        on = !on;
        seg -= left;
        left = on ? dashKm : gapKm;
        ax = mx;
        ay = my;
      }
    }
  }
  if (on && cur.length >= 2) dashes.push(cur);
  return dashes;
}
