// Winds by height, as streaks that flow with the wind: one sheet at each closure band's
// middle height and one above controlled airspace, over the area the debris falls through.
// The wind profile is one column (it varies with height, not position), so each sheet flows
// one way; the sheets turning and speeding up with height is the shear that drifts the debris.
// The streaks move with the sim clock, WIND_FLOW_SPEEDUP times faster than the wind blows.

import type { SimulationResponse, WindLayer } from "../types";

type Pos = [number, number, number];
type Rgba = [number, number, number, number];

export const WIND_FLOW_SPEEDUP = 20;

/** Sheet heights: the middle of SFC-FL180, FL180-280, FL280-360, FL360-450, then 20 km */
const LEVELS_M = [3000, 7000, 9800, 12300, 20000];

export interface WindStreak {
  path: Pos[];
  color: Rgba;
}

export interface WindLabel {
  position: Pos;
  text: string;
}

/** The wind at altM, with the what-if speed and direction changes applied as in the physics */
export function windAt(
  profile: WindLayer[],
  altM: number,
  speedMultiplier: number,
  dirOffsetDeg: number
): { u: number; v: number } {
  const sorted = [...profile].sort((a, b) => a.alt_m - b.alt_m);
  let u = sorted[0].u_ms;
  let v = sorted[0].v_ms;
  if (altM >= sorted[sorted.length - 1].alt_m) {
    u = sorted[sorted.length - 1].u_ms;
    v = sorted[sorted.length - 1].v_ms;
  } else {
    for (let i = 1; i < sorted.length; i++) {
      if (altM <= sorted[i].alt_m) {
        const a = sorted[i - 1];
        const b = sorted[i];
        const w = Math.max(0, Math.min(1, (altM - a.alt_m) / Math.max(1, b.alt_m - a.alt_m)));
        u = a.u_ms + (b.u_ms - a.u_ms) * w;
        v = a.v_ms + (b.v_ms - a.v_ms) * w;
        break;
      }
    }
  }
  const rot = (-dirOffsetDeg * Math.PI) / 180;
  const uB = u * speedMultiplier;
  const vB = v * speedMultiplier;
  return { u: uB * Math.cos(rot) - vB * Math.sin(rot), v: uB * Math.sin(rot) + vB * Math.cos(rot) };
}

/** Small seeded generator, so the streaks start in the same places every frame */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const wrap = (x: number, h: number): number => {
  const span = 2 * h;
  return ((((x + h) % span) + span) % span) - h;
};

function levelName(altM: number): string {
  if (altM > 14000) return `${Math.round(altM / 1000)} KM`;
  return `FL${String(Math.round(altM / 0.3048 / 1000) * 10).padStart(3, "0")}`;
}

const SEGMENT_ALPHA = [1, 0.55, 0.28, 0.1];

export function windFlowFrame(
  sim: SimulationResponse,
  tMin: number,
  speedMultiplier: number,
  dirOffsetDeg: number,
  vs: number
): { streaks: WindStreak[]; labels: WindLabel[] } {
  const streaks: WindStreak[] = [];
  const labels: WindLabel[] = [];
  if (!sim.wind_profile.length) return { streaks, labels };

  // Over the static closure (where the debris falls) with a margin, else around the breakup
  const ring = sim.static_closure_polygon;
  const lat0 = ring.length > 0 ? ring.reduce((s, p) => s + p[1], 0) / ring.length : sim.scenario.breakup_lat;
  const lon0 = ring.length > 0 ? ring.reduce((s, p) => s + p[0], 0) / ring.length : sim.scenario.breakup_lon;
  const kx = 111.2 * Math.cos((lat0 * Math.PI) / 180);
  let ex = 0;
  let ey = 0;
  for (const p of ring) {
    ex = Math.max(ex, Math.abs((p[0] - lon0) * kx));
    ey = Math.max(ey, Math.abs((p[1] - lat0) * 111.2));
  }
  const hx = Math.max(260, Math.min(900, ex + 140));
  const hy = Math.max(200, Math.min(700, ey + 120));
  // Sparse enough to read as flow, not texture: about one streak per 12,000 km² a sheet
  const count = Math.max(14, Math.min(40, Math.round((4 * hx * hy) / 12000)));
  const toLonLat = (x: number, y: number): [number, number] => [lon0 + x / kx, lat0 + y / 111.2];

  LEVELS_M.forEach((altM, li) => {
    const { u, v } = windAt(sim.wind_profile, altM, speedMultiplier, dirOffsetDeg);
    const spd = Math.hypot(u, v);
    if (spd < 0.5) return;
    const dx = u / spd;
    const dy = v / spd;
    const z = altM * vs;
    // Faster wind: longer, brighter streaks
    const k = Math.min(1, spd / 50);
    const rgb: [number, number, number] = [56 + 168 * k, 189 + 53 * k, 248 + 6 * k];
    const alpha = 95 + 115 * k;
    const lenKm = Math.max(10, Math.min(80, spd * 1.3));
    const shiftKm = (spd * tMin * 60 * WIND_FLOW_SPEEDUP) / 1000;
    const rnd = mulberry32(7919 * (li + 1));
    for (let s = 0; s < count; s++) {
      const x0 = (rnd() * 2 - 1) * hx;
      const y0 = (rnd() * 2 - 1) * hy;
      const pace = 0.85 + 0.3 * rnd();
      const hxk = wrap(x0 + dx * shiftKm * pace, hx);
      const hyk = wrap(y0 + dy * shiftKm * pace, hy);
      // Fade in and out at the edges of the area, where streaks wrap around
      const edge = Math.max(0, Math.min(1, (hx - Math.abs(hxk)) / 70, (hy - Math.abs(hyk)) / 70));
      // And with distance from the middle, where the debris falls: full there, gone by the rim
      const r = Math.min(1, Math.max(0, (Math.hypot(hxk / hx, hyk / hy) - 0.6) / 0.45));
      const focus = 1 - r * r * (3 - 2 * r);
      if (edge * focus <= 0.02) continue;
      for (let i = 0; i < SEGMENT_ALPHA.length; i++) {
        const a0 = (lenKm * i) / SEGMENT_ALPHA.length;
        const a1 = (lenKm * (i + 1)) / SEGMENT_ALPHA.length;
        const [lonA, latA] = toLonLat(hxk - dx * a0, hyk - dy * a0);
        const [lonB, latB] = toLonLat(hxk - dx * a1, hyk - dy * a1);
        streaks.push({
          path: [
            [lonA, latA, z],
            [lonB, latB, z],
          ],
          color: [rgb[0], rgb[1], rgb[2], alpha * edge * focus * SEGMENT_ALPHA[i]],
        });
      }
    }
    // Where it blows from and how hard, west of the middle of the sheet (the panels cover its
    // edges), staggered by height so the labels do not overlap
    const from = Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360);
    const [lonL, latL] = toLonLat(-0.5 * hx, hy * (0.55 - 0.3 * li));
    labels.push({
      position: [lonL, latL, z],
      text: `${levelName(altM)} ${String(from).padStart(3, "0")}/${Math.round(spd * 1.94384)}KT`,
    });
  });
  return { streaks, labels };
}
