// The debris footprint: where surviving fragments reach the surface (`debris_footprint` in
// the simulation, every simulated fragment, not only the ones drawn in the air). Each
// touchdown is a soft glow lying on the surface, added on top of the others, so where
// pieces land close together it builds up from a dull red through orange to yellow-white.
// It fills in over playback as pieces land.

import type { DebrisFootprint } from "../types";
import type { FxSprite } from "./explosionFx";

interface FootprintShape {
  /** Glow radius in metres and per-touchdown opacity, set from the footprint's spread */
  radiusM: number;
  alpha: number;
  /** Where touchdowns are densest (the hottest glow), where the label goes */
  center: [number, number];
}

const shapes = new WeakMap<DebrisFootprint, FootprintShape>();

/** The glow sprite's brightness at r (0 at its centre, 1 at its edge): its gradient stops */
function glowWeight(r: number): number {
  const stops: [number, number][] = [
    [0, 1],
    [0.18, 0.85],
    [0.42, 0.36],
    [0.68, 0.09],
    [1, 0],
  ];
  if (r >= 1) return 0;
  for (let i = 1; i < stops.length; i++) {
    if (r <= stops[i][0]) {
      const [r0, w0] = stops[i - 1];
      const [r1, w1] = stops[i];
      return w0 + ((w1 - w0) * (r - r0)) / (r1 - r0);
    }
  }
  return 0;
}

function shapeOf(fp: DebrisFootprint): FootprintShape {
  const cached = shapes.get(fp);
  if (cached) return cached;
  const pts = fp.impacts;
  const n = Math.max(1, pts.length);
  let lon = 0;
  let lat = 0;
  for (const p of pts) {
    lon += p[0];
    lat += p[1];
  }
  lon /= n;
  lat /= n;
  const kx = 111200 * Math.cos((lat * Math.PI) / 180);
  const xs = pts.map((p) => (p[0] - lon) * kx);
  const ys = pts.map((p) => (p[1] - lat) * 111200);

  // Glow radius: about 14 touchdowns within it on average over the footprint's 1-sigma ellipse
  // (from its covariance), so a long thin footprint gets a size set by its width, not its length
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += xs[i] * xs[i];
    syy += ys[i] * ys[i];
    sxy += xs[i] * ys[i];
  }
  sxx /= n;
  syy /= n;
  sxy /= n;
  const det = Math.max(0, sxx * syy - sxy * sxy);
  const sigmaArea = Math.sqrt(det); // sigma_major * sigma_minor
  const radiusM = Math.max(3500, Math.min(40000, Math.sqrt((4 * 14 * sigmaArea) / n)));

  // Opacity: the glows add up, so find how much they add up to where they are densest and
  // bring that to yellow-white. Neighbours are found on a grid of glow-radius cells.
  const cells = new Map<string, number[]>();
  const key = (cx: number, cy: number) => `${cx},${cy}`;
  for (let i = 0; i < xs.length; i++) {
    const k = key(Math.floor(xs[i] / radiusM), Math.floor(ys[i] / radiusM));
    const list = cells.get(k);
    if (list) list.push(i);
    else cells.set(k, [i]);
  }
  let peak = 1;
  let peakAt = 0;
  for (let i = 0; i < xs.length; i++) {
    const cx = Math.floor(xs[i] / radiusM);
    const cy = Math.floor(ys[i] / radiusM);
    let sum = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = cells.get(key(cx + dx, cy + dy));
        if (!list) continue;
        for (const j of list) sum += glowWeight(Math.hypot(xs[j] - xs[i], ys[j] - ys[i]) / radiusM);
      }
    }
    if (sum > peak) {
      peak = sum;
      peakAt = i;
    }
  }
  const alpha = Math.max(0.02, Math.min(0.6, 2.2 / peak));
  const center: [number, number] = pts.length > 0 ? [pts[peakAt][0], pts[peakAt][1]] : [lon, lat];
  const shape = { radiusM, alpha, center };
  shapes.set(fp, shape);
  return shape;
}

/** How many pieces have reached the surface by tMin (touchdowns are in time order) */
export function landedBy(fp: DebrisFootprint, tMin: number): number {
  const pts = fp.impacts;
  let lo = 0;
  let hi = pts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid][2] <= tMin) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface FootprintFrame {
  glow: FxSprite[];
  landed: number;
  /** Share of the surviving fragments down so far */
  share: number;
  center: [number, number, number];
}

/** A touchdown fades in over this long (sim minutes), so the footprint does not flicker */
const FADE_IN_MIN = 0.4;

export function footprintFrame(fp: DebrisFootprint, tMin: number): FootprintFrame {
  const shape = shapeOf(fp);
  const landed = landedBy(fp, tMin);
  const glow: FxSprite[] = new Array(landed);
  for (let i = 0; i < landed; i++) {
    const p = fp.impacts[i];
    const fade = Math.min(1, (tMin - p[2]) / FADE_IN_MIN);
    glow[i] = {
      position: [p[0], p[1], 0],
      icon: "glow",
      sizePx: 2 * shape.radiusM,
      color: [255, 110, 40, 255 * shape.alpha * fade],
    };
  }
  return {
    glow,
    landed,
    share: fp.fragments > 0 ? landed / fp.fragments : 0,
    center: [shape.center[0], shape.center[1], 0],
  };
}
