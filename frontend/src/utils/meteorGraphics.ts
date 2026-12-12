import type { DebrisParticleFrame } from "../types";
import { fragmentHeat } from "./fragmentFx";

export interface MeteorFragment {
  id: number;
  /** The backend's fragment index and mass (newer responses) */
  fragId: number | null;
  massKg: number | null;
  lon: number;
  lat: number;
  altM: number;
  massClass: number;
  /** 0 (cold debris) to 1 (white-hot), from its height and speed */
  heat: number;
  tailDirLon: number;
  tailDirLat: number;
  tailDirAltM: number;
  flicker: number;
  altFactor: number;
}

// Without a speed (older responses), a fragment shows as a mid-orange ember
const FALLBACK_HEAT = 0.5;
const FALL_RATE_MS = [135, 78, 44, 26];
const HORIZ_SCALE = [0.24, 0.18, 0.13, 0.095];
const VERT_SCALE = [5600, 4100, 2900, 1950];

/**
 * Smoothly interpolates discrete 2-minute backend debris snapshots at 60fps,
 * deriving velocity-aligned curved re-entry wake vectors and ablative flicker.
 */
export function interpolateDebrisParticles(
  frames: DebrisParticleFrame[],
  currentTimeMin: number,
  headingDeg: number
): MeteorFragment[] {
  if (!frames || frames.length === 0) return [];

  let i0 = 0;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].time_min <= currentTimeMin) {
      i0 = i;
    } else {
      break;
    }
  }
  const f0 = frames[i0];
  const f1 = frames[Math.min(frames.length - 1, i0 + 1)];
  const spanMin = Math.max(0.001, f1.time_min - f0.time_min);
  const alpha = f1.time_min > f0.time_min ? Math.max(0, Math.min(1, (currentTimeMin - f0.time_min) / spanMin)) : 0;

  const hRad = (headingDeg * Math.PI) / 180;
  const sinH = Math.sin(hRad);
  const cosH = Math.cos(hRad);

  const usedNext = new Uint8Array(f1.points.length);
  const result: MeteorFragment[] = [];
  // Newer responses name each fragment: match it exactly in the next frame
  const nextById =
    f1 !== f0 && f1.points.length > 0 && f1.points[0][5] !== undefined
      ? new Map(f1.points.map((p, j) => [p[5] as number, j]))
      : null;

  for (let idx = 0; idx < f0.points.length; idx++) {
    const [lon0, lat0, alt0, mcRaw, v0] = f0.points[idx];
    const mc = Math.max(0, Math.min(3, Math.round(mcRaw)));

    // Match corresponding particle in f1 when frames align or search nearest neighbor of same class
    let matchIdx = -1;
    const fragId = f0.points[idx][5];
    if (nextById && fragId !== undefined) {
      // Not in the next frame: it lands before then
      matchIdx = nextById.get(fragId) ?? -1;
    } else if (f1 !== f0 && f1.points.length > 0) {
      if (idx < f1.points.length && !usedNext[idx]) {
        const cand = f1.points[idx];
        const dH = Math.hypot(cand[0] - lon0, cand[1] - lat0);
        if (Math.round(cand[3]) === mc && dH < 0.45 && cand[2] <= alt0 + 350) {
          matchIdx = idx;
        }
      }
      if (matchIdx === -1) {
        let bestDist = 0.45;
        for (let j = 0; j < f1.points.length; j++) {
          if (usedNext[j]) continue;
          const cand = f1.points[j];
          if (Math.round(cand[3]) !== mc || cand[2] > alt0 + 350) continue;
          const dH = Math.hypot(cand[0] - lon0, cand[1] - lat0);
          if (dH < bestDist) {
            bestDist = dH;
            matchIdx = j;
          }
        }
      }
    }

    let lon = lon0;
    let lat = lat0;
    let altM = alt0;
    let speedMs = v0;
    let tailDirLon = -sinH * HORIZ_SCALE[mc];
    let tailDirLat = -cosH * HORIZ_SCALE[mc];
    let tailDirAltM = VERT_SCALE[mc];

    if (matchIdx >= 0) {
      usedNext[matchIdx] = 1;
      const [lon1, lat1, alt1, , v1] = f1.points[matchIdx];
      lon = lon0 + (lon1 - lon0) * alpha;
      lat = lat0 + (lat1 - lat0) * alpha;
      altM = alt0 + (alt1 - alt0) * alpha;
      // Drag slows a fragment roughly exponentially, so interpolate speed geometrically
      if (v0 !== undefined && v1 !== undefined) {
        speedMs = v0 > 0 && v1 > 0 ? v0 * Math.pow(v1 / v0, alpha) : v0 + (v1 - v0) * alpha;
      }

      const dLon = lon1 - lon0;
      const dLat = lat1 - lat0;
      const hMag = Math.hypot(dLon, dLat);
      if (hMag > 0.002) {
        const scale = HORIZ_SCALE[mc] / hMag;
        tailDirLon = -dLon * scale;
        tailDirLat = -dLat * scale;
      }
      const dropM = Math.max(800, alt0 - alt1);
      tailDirAltM = Math.max(1800, Math.min(7200, dropM * 0.65));
    } else if (alpha > 0) {
      const dtSec = alpha * spanMin * 60;
      const fallM = FALL_RATE_MS[mc] * dtSec;
      const speedDegPerSec = HORIZ_SCALE[mc] * 0.0022;
      lon = lon0 + sinH * speedDegPerSec * dtSec;
      lat = lat0 + cosH * speedDegPerSec * dtSec;
      altM = Math.max(0, alt0 - fallM);
    }

    if (altM <= 150) continue;

    const flicker = 0.86 + 0.22 * Math.sin(currentTimeMin * 38 + idx * 1.9);
    const altFactor = Math.max(0.5, Math.min(1.25, 0.65 + (altM / 55000) * 0.6));

    result.push({
      id: idx,
      fragId: fragId ?? null,
      massKg: f0.points[idx][6] ?? null,
      lon,
      lat,
      altM,
      massClass: mc,
      heat: speedMs === undefined ? FALLBACK_HEAT : fragmentHeat(altM, speedMs),
      tailDirLon,
      tailDirLat,
      tailDirAltM,
      flicker,
      altFactor,
    });
  }

  return result;
}

/**
 * Builds a 5-point curved 3D ballistic re-entry wake behind each meteor fragment.
 */
export function buildCurvedMeteorWake(
  frag: MeteorFragment,
  verticalScale: number,
  lengthScale: number
): [number, number, number][] {
  const pts: [number, number, number][] = [];
  const headZ = frag.altM * verticalScale;
  for (let step = 4; step >= 0; step--) {
    const t = (step / 4) * lengthScale;
    const curveLift = Math.pow(t, 1.35);
    pts.push([
      frag.lon + frag.tailDirLon * t,
      frag.lat + frag.tailDirLat * t,
      headZ + frag.tailDirAltM * curveLift * verticalScale,
    ]);
  }
  return pts;
}

/**
 * Generates detached burning ablation sparks trailing behind heavy and medium bolides.
 */
export function buildSheddingSparks(
  fragments: MeteorFragment[],
  verticalScale: number,
  currentTimeMin: number
): [number, number, number][] {
  const sparks: [number, number, number][] = [];
  let tracked = 0;

  for (const frag of fragments) {
    if (frag.massClass > 1) continue;
    if (tracked >= 32) break;
    tracked++;

    const phase = (currentTimeMin * 6.5 + frag.id * 0.37) % 1;
    for (let s = 0; s < 2; s++) {
      const t = 0.22 + ((phase + s * 0.45) % 0.72);
      const jitterLon = Math.sin(currentTimeMin * 25 + frag.id + s * 4.1) * 0.012;
      const jitterLat = Math.cos(currentTimeMin * 21 + frag.id * 1.3 + s) * 0.012;
      sparks.push([
        frag.lon + frag.tailDirLon * t + jitterLon,
        frag.lat + frag.tailDirLat * t + jitterLat,
        (frag.altM + frag.tailDirAltM * Math.pow(t, 1.35)) * verticalScale,
      ]);
    }
  }

  return sparks;
}
