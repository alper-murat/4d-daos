// The falling debris by size: once a piece has cooled it takes its size's colour, and each drawn
// piece leaves its own fading trail. Drag and wind sort the cloud by size: heavy pieces keep their
// speed and land first, furthest down the track; light ones stop short, stay aloft longest and
// drift with the wind, so the band they fall through is the last to reopen.
// The backend sends each drawn fragment's index and mass in every frame (physics.py), so a trail
// follows one piece; the intact engines of a launch breakup are the pieces over a tonne.

import type { DebrisFootprint, DebrisParticleFrame } from "../types";
import { debrisColor } from "./fragmentFx";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];
type Pos = [number, number, number];

/** Heavy to ultra-light: one orange hue, lighter as the pieces get lighter (an ordinal ramp:
 * adjacent steps differ by dE >= 15 in OKLab, >= 12 under protan/deutan, each >= 3:1 on the
 * dark map). Width says the size too. */
export const SIZE_RGB: Rgb[] = [
  [194, 65, 12],
  [249, 115, 22],
  [253, 186, 116],
  [255, 247, 237],
];
export const SIZE_HEX = ["#c2410c", "#f97316", "#fdba74", "#fff7ed"];

/** A launch breakup's intact engines (1,630 kg each, physics.py); no fragment comes near */
export const ENGINE_MIN_KG = 1000;

/** What each class holds: launch fragments are classed by mass (physics.size_class), reentry
 * ones by the survival table's classes */
export function sizeLabels(eventType: string): string[] {
  return eventType === "launch_anomaly"
    ? ["1 kg and up", "100 g to 1 kg", "10 to 100 g", "under 10 g"]
    : ["25 to 250 kg", "2 to 25 kg", "0.2 to 2 kg", "20 to 250 g"];
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Incandescent while hot (white to red), its size's colour once cool */
export function cooledColor(heat: number, cls: number): Rgb {
  const t = clamp01((heat - 0.08) / 0.32);
  const w = t * t * (3 - 2 * t);
  const hot = debrisColor(heat);
  const cold = SIZE_RGB[Math.max(0, Math.min(3, cls))];
  return [cold[0] + (hot[0] - cold[0]) * w, cold[1] + (hot[1] - cold[1]) * w, cold[2] + (hot[2] - cold[2]) * w];
}

interface Track {
  id: number;
  cls: number;
  massKg: number;
  /** [lon, lat, alt_m, time_min], one per frame it is airborne in */
  pts: [number, number, number, number][];
}

const trackCache = new WeakMap<DebrisParticleFrame[], Track[]>();

function tracksOf(frames: DebrisParticleFrame[]): Track[] {
  const hit = trackCache.get(frames);
  if (hit) return hit;
  const byId = new Map<number, Track>();
  for (const f of frames)
    for (const p of f.points) {
      const id = p[5];
      if (id === undefined) continue;
      let tr = byId.get(id);
      if (!tr) {
        tr = { id, cls: Math.max(0, Math.min(3, Math.round(p[3]))), massKg: p[6] ?? 0, pts: [] };
        byId.set(id, tr);
      }
      tr.pts.push([p[0], p[1], p[2], f.time_min]);
    }
  const out = [...byId.values()];
  trackCache.set(frames, out);
  return out;
}

export interface Trail {
  id: number;
  cls: number;
  engine: boolean;
  path: Pos[];
  colors: Rgba[];
}

export interface Touchdown {
  position: Pos;
  cls: number;
  /** Sim minutes since it landed */
  ageMin: number;
}

/** Every simulated piece that is down by `t`, by size: heavy ones land first and furthest down the
 * track, light ones last, short of them and pushed sideways by the wind */
export function touchdowns(fp: DebrisFootprint, t: number): Touchdown[] {
  const out: Touchdown[] = [];
  for (const [lon, lat, tm, cls] of fp.impacts) {
    if (tm > t) break; // in time order
    out.push({ position: [lon, lat, 0], cls: Math.max(0, Math.min(3, Math.round(cls))), ageMin: t - tm });
  }
  // Light pieces under heavy ones, so the few heavy dots stay on top
  return out.sort((a, b) => b.cls - a.cls);
}

/** How long a trail lasts behind its piece (sim minutes) */
export const TRAIL_MIN = 10;
const BASE_ALPHA = [210, 180, 150, 125];

/** Each piece's path over the last TRAIL_MIN minutes, ending where it is now, fading with age */
export function debrisTrails(frames: DebrisParticleFrame[], t: number, verticalScale: number): Trail[] {
  const out: Trail[] = [];
  for (const tr of tracksOf(frames)) {
    const pts = tr.pts;
    if (pts.length === 0 || pts[0][3] > t || pts[pts.length - 1][3] < t - TRAIL_MIN) continue;
    const verts: [number, number, number, number][] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p[3] > t) {
        // Where it is now, between this frame and the last
        const q = pts[i - 1];
        const k = q ? (t - q[3]) / (p[3] - q[3]) : 0;
        if (q && k > 1e-6) {
          verts.push([q[0] + (p[0] - q[0]) * k, q[1] + (p[1] - q[1]) * k, q[2] + (p[2] - q[2]) * k, t]);
        }
        break;
      }
      if (p[3] >= t - TRAIL_MIN) {
        // Start the trail exactly TRAIL_MIN back, between the frame before and this one
        const q = pts[i - 1];
        if (verts.length === 0 && q && q[3] < t - TRAIL_MIN) {
          const k = (t - TRAIL_MIN - q[3]) / (p[3] - q[3]);
          verts.push([q[0] + (p[0] - q[0]) * k, q[1] + (p[1] - q[1]) * k, q[2] + (p[2] - q[2]) * k, t - TRAIL_MIN]);
        }
        verts.push(p);
      }
    }
    if (verts.length < 2) continue;
    const engine = tr.massKg >= ENGINE_MIN_KG;
    const rgb = engine ? ([255, 255, 255] as Rgb) : SIZE_RGB[tr.cls];
    const base = engine ? 235 : BASE_ALPHA[tr.cls];
    out.push({
      id: tr.id,
      cls: tr.cls,
      engine,
      path: verts.map(([lon, lat, alt]) => [lon, lat, alt * verticalScale]),
      colors: verts.map(([, , , vt]) => [rgb[0], rgb[1], rgb[2], base * Math.pow(clamp01(1 - (t - vt) / TRAIL_MIN), 1.4)]),
    });
  }
  return out;
}
