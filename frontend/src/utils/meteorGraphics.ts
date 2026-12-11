import type { DebrisParticleFrame } from "../types";

export type MeteorKind = "heavy" | "medium" | "light" | "thermal";

export interface MeteorFragment {
  id: number;
  lon: number;
  lat: number;
  altM: number;
  massClass: number;
  kind: MeteorKind;
  tailDirLon: number;
  tailDirLat: number;
  tailDirAltM: number;
  flicker: number;
  altFactor: number;
}

const METEOR_ATLAS_SVG = encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="256" height="64" viewBox="0 0 256 64">
  <defs>
    <radialGradient id="gHeavy" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="1"/>
      <stop offset="22%" stop-color="#fef08a" stop-opacity="0.98"/>
      <stop offset="50%" stop-color="#f97316" stop-opacity="0.72"/>
      <stop offset="80%" stop-color="#dc2626" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#dc2626" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="gMedium" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fffbeb" stop-opacity="1"/>
      <stop offset="26%" stop-color="#fbbf24" stop-opacity="0.95"/>
      <stop offset="58%" stop-color="#ea580c" stop-opacity="0.58"/>
      <stop offset="100%" stop-color="#ea580c" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="gLight" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fff1f2" stop-opacity="0.96"/>
      <stop offset="28%" stop-color="#fb7185" stop-opacity="0.88"/>
      <stop offset="62%" stop-color="#e11d48" stop-opacity="0.44"/>
      <stop offset="100%" stop-color="#e11d48" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="gThermal" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/>
      <stop offset="26%" stop-color="#bae6fd" stop-opacity="0.86"/>
      <stop offset="60%" stop-color="#38bdf8" stop-opacity="0.44"/>
      <stop offset="100%" stop-color="#0284c7" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <!-- Slot 0 (x=0): Heavy Incandescent Bolide Core + Star Flare -->
  <g transform="translate(0,0)">
    <circle cx="32" cy="32" r="30" fill="url(#gHeavy)"/>
    <path d="M32 6 L34.5 29.5 L58 32 L34.5 34.5 L32 58 L29.5 34.5 L6 32 L29.5 29.5 Z" fill="#fffbeb" fill-opacity="0.85"/>
    <circle cx="32" cy="32" r="4.8" fill="#ffffff"/>
  </g>

  <!-- Slot 1 (x=64): Medium Hot Amber Structural Bolide -->
  <g transform="translate(64,0)">
    <circle cx="32" cy="32" r="28" fill="url(#gMedium)"/>
    <path d="M32 13 L33.6 30.4 L51 32 L33.6 33.6 L32 51 L30.4 33.6 L13 32 L30.4 30.4 Z" fill="#fef3c7" fill-opacity="0.7"/>
    <circle cx="32" cy="32" r="4.0" fill="#ffffff"/>
  </g>

  <!-- Slot 2 (x=128): Light Burning Coral Fragment -->
  <g transform="translate(128,0)">
    <circle cx="32" cy="32" r="26" fill="url(#gLight)"/>
    <circle cx="32" cy="32" r="3.4" fill="#fff1f2"/>
  </g>

  <!-- Slot 3 (x=192): High-Altitude Ionized Plasma Spark -->
  <g transform="translate(192,0)">
    <circle cx="32" cy="32" r="25" fill="url(#gThermal)"/>
    <circle cx="32" cy="32" r="3.2" fill="#f0f9ff"/>
  </g>
</svg>
`);

export const METEOR_ICON_ATLAS_URL = `data:image/svg+xml;utf8,${METEOR_ATLAS_SVG}`;

export const METEOR_ICON_MAPPING = {
  heavy: { x: 0, y: 0, width: 64, height: 64, mask: false },
  medium: { x: 64, y: 0, width: 64, height: 64, mask: false },
  light: { x: 128, y: 0, width: 64, height: 64, mask: false },
  thermal: { x: 192, y: 0, width: 64, height: 64, mask: false },
};

const MASS_KIND: MeteorKind[] = ["heavy", "medium", "light", "thermal"];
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

  for (let idx = 0; idx < f0.points.length; idx++) {
    const [lon0, lat0, alt0, mcRaw] = f0.points[idx];
    const mc = Math.max(0, Math.min(3, Math.round(mcRaw)));
    const kind = MASS_KIND[mc];

    // Match corresponding particle in f1 when frames align or search nearest neighbor of same class
    let matchIdx = -1;
    if (f1 !== f0 && f1.points.length > 0) {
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
    let tailDirLon = -sinH * HORIZ_SCALE[mc];
    let tailDirLat = -cosH * HORIZ_SCALE[mc];
    let tailDirAltM = VERT_SCALE[mc];

    if (matchIdx >= 0) {
      usedNext[matchIdx] = 1;
      const [lon1, lat1, alt1] = f1.points[matchIdx];
      lon = lon0 + (lon1 - lon0) * alpha;
      lat = lat0 + (lat1 - lat0) * alpha;
      altM = alt0 + (alt1 - alt0) * alpha;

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
      lon,
      lat,
      altM,
      massClass: mc,
      kind,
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
