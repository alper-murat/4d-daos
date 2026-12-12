// The 4D closure volumes change at each 2-minute slot. Rather than jump, each band's shape
// eases from the last slot's into the new one over the first MORPH_MIN of the slot; a band
// that reopens fades out, widening a little as it goes, and is marked where it was.
// The closure in force still changes at the slot boundary (the band schedule and the
// risk model use the slots); this is only how the change is drawn.

import type { HazardSlice } from "../types";

export const MORPH_MIN = 0.6;
export const REOPEN_FADE_MIN = 1.4;
export const REOPEN_LABEL_MIN = 2.6;
const RING_POINTS = 72;

type Ring = [number, number][];

export interface DisplaySlice extends HazardSlice {
  /** 0..1: how much of the band's colour to draw */
  fade: number;
  /** 0..1: how far it has turned from the band's colour to "reopened" green */
  release: number;
}

export interface ReopenedBand {
  bandId: string;
  text: string;
  lon: number;
  lat: number;
  upperM: number;
  alpha: number;
}

const smoothstep01 = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};

function openRing(poly: number[][]): Ring {
  const ring: Ring = poly.map(([lon, lat]) => [lon, lat]);
  if (ring.length > 1) {
    const [a, b] = [ring[0], ring[ring.length - 1]];
    if (a[0] === b[0] && a[1] === b[1]) ring.pop();
  }
  return ring;
}

function centroid(ring: Ring): [number, number] {
  let x = 0;
  let y = 0;
  for (const [lon, lat] of ring) {
    x += lon;
    y += lat;
  }
  return [x / ring.length, y / ring.length];
}

function signedArea(ring: Ring): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % ring.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

/** n points evenly spaced along the ring's perimeter, counter-clockwise */
function resample(poly: number[][], n = RING_POINTS): Ring {
  let ring = openRing(poly);
  if (signedArea(ring) < 0) ring = ring.slice().reverse();
  const m = ring.length;
  const seg: number[] = [];
  let total = 0;
  for (let i = 0; i < m; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % m];
    const d = Math.hypot(x1 - x0, y1 - y0);
    seg.push(d);
    total += d;
  }
  if (total <= 0) return Array.from({ length: n }, () => [ring[0][0], ring[0][1]]);
  const out: Ring = [];
  let i = 0;
  let acc = 0;
  for (let k = 0; k < n; k++) {
    const target = (k / n) * total;
    while (i < m - 1 && acc + seg[i] < target) {
      acc += seg[i];
      i++;
    }
    const f = seg[i] > 0 ? (target - acc) / seg[i] : 0;
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % m];
    out.push([x0 + (x1 - x0) * f, y0 + (y1 - y0) * f]);
  }
  return out;
}

/** b turned so its points line up with a's (both resampled to the same count) */
function alignTo(a: Ring, b: Ring): Ring {
  const n = a.length;
  let best = 0;
  let bestCost = Infinity;
  for (let s = 0; s < n; s++) {
    let cost = 0;
    for (let k = 0; k < n; k += 3) {
      const p = b[(k + s) % n];
      cost += (p[0] - a[k][0]) ** 2 + (p[1] - a[k][1]) ** 2;
      if (cost >= bestCost) break;
    }
    if (cost < bestCost) {
      bestCost = cost;
      best = s;
    }
  }
  return a.map((_, k) => b[(k + best) % n]);
}

function lerpRing(a: Ring, b: Ring, e: number): Ring {
  return a.map(([x0, y0], k) => [x0 + (b[k][0] - x0) * e, y0 + (b[k][1] - y0) * e]);
}

function scaleAbout(ring: Ring, c: [number, number], k: number): Ring {
  return ring.map(([x, y]) => [c[0] + (x - c[0]) * k, c[1] + (y - c[1]) * k]);
}

/** "FL280-FL360", "SFC-FL180" (deck.gl's text atlas is ASCII only) */
function bandText(sl: HazardSlice): string {
  return `${sl.lower_fl > 0 ? `FL${sl.lower_fl}` : "SFC"}-FL${sl.upper_fl}`;
}

/**
 * What to draw tau minutes into a slot: the slot's pieces (now) eased in from the last
 * slot's (prev), band by band, plus the bands that reopened at this slot boundary.
 */
export function morphClosures(
  now: Map<string, HazardSlice[]>,
  prev: Map<string, HazardSlice[]>,
  tau: number
): { slices: DisplaySlice[]; reopened: ReopenedBand[] } {
  const slices: DisplaySlice[] = [];
  const reopened: ReopenedBand[] = [];
  const e = smoothstep01(tau / MORPH_MIN);
  const settled = e >= 1;

  for (const [bandId, pieces] of now) {
    const before = prev.get(bandId) ?? [];
    if (settled) {
      for (const sl of pieces) slices.push({ ...sl, fade: 1, release: 0 });
      continue;
    }
    // Pair each new piece with the nearest old one; the rest grow in or shrink away
    const oldLeft = before.map((sl) => ({ sl, c: centroid(openRing(sl.polygon_lonlat)) }));
    for (const sl of pieces) {
      const ring = resample(sl.polygon_lonlat);
      const c = centroid(ring);
      let bestIdx = -1;
      let bestD = Infinity;
      oldLeft.forEach((o, idx) => {
        const d = (o.c[0] - c[0]) ** 2 + (o.c[1] - c[1]) ** 2;
        if (d < bestD) {
          bestD = d;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) {
        const [{ sl: old }] = oldLeft.splice(bestIdx, 1);
        const from = alignTo(ring, resample(old.polygon_lonlat));
        slices.push({ ...sl, polygon_lonlat: lerpRing(from, ring, e), fade: 1, release: 0 });
      } else {
        slices.push({ ...sl, polygon_lonlat: scaleAbout(ring, c, 0.25 + 0.75 * e), fade: e, release: 0 });
      }
    }
    for (const { sl, c } of oldLeft) {
      const ring = resample(sl.polygon_lonlat);
      slices.push({ ...sl, polygon_lonlat: scaleAbout(ring, c, 1 - 0.75 * e), fade: 1 - e, release: 0 });
    }
  }

  // Bands closed in the last slot and open in this one
  for (const [bandId, pieces] of prev) {
    if (now.has(bandId) || pieces.length === 0) continue;
    const f = smoothstep01(tau / REOPEN_FADE_MIN);
    if (f < 1) {
      for (const sl of pieces) {
        const ring = resample(sl.polygon_lonlat);
        const c = centroid(ring);
        slices.push({
          ...sl,
          polygon_lonlat: scaleAbout(ring, c, 1 + 0.16 * f),
          fade: (1 - f) * (1 - f),
          release: Math.min(1, f * 2.5),
        });
      }
    }
    const labelAlpha = smoothstep01(tau / 0.25) * (1 - smoothstep01((tau - (REOPEN_LABEL_MIN - 0.8)) / 0.8));
    if (labelAlpha > 0.01) {
      const biggest = pieces.reduce((a, b) => (b.area_km2 > a.area_km2 ? b : a));
      const [lon, lat] = centroid(openRing(biggest.polygon_lonlat));
      reopened.push({
        bandId,
        text: `${bandText(biggest)} REOPENED`,
        lon,
        lat,
        upperM: biggest.upper_m,
        alpha: labelAlpha,
      });
    }
  }

  return { slices, reopened };
}
