// The breakup as an explosion: flash, fireball, shock fronts, sparks and a smoke cloud.
// These are visual only. The hazard comes from the simulated fragments (debris_frames),
// which start at the same point and time.

import type { SimulationResponse } from "../types";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];
type Pos = [number, number, number];

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const lerpRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** When and where the breakup happens, or null while it is only known to fall in a window */
export interface BreakupFx {
  tMin: number;
  lon: number;
  lat: number;
  altM: number;
}

export function breakupFx(sim: SimulationResponse | null): BreakupFx | null {
  if (!sim) return null;
  const tip =
    sim.rocket_trajectory && sim.rocket_trajectory.length > 0
      ? sim.rocket_trajectory[sim.rocket_trajectory.length - 1]
      : [sim.scenario.breakup_lon, sim.scenario.breakup_lat, sim.scenario.default_breakup_alt_km * 1000];
  const rw = sim.reentry_window;
  if (!rw || rw.half_width_min <= 0) {
    return { tMin: rw?.nominal_min ?? 0, lon: tip[0], lat: tip[1], altM: tip[2] };
  }
  // A window: each fragment breaks up at its own time in it, so there is one explosion
  // only once the breakup has been seen (then all fragments release together)
  if (rw.observed_breakup_min == null || rw.track_lonlat.length !== 3) return null;
  const frac = Math.max(-1, Math.min(1, (rw.observed_breakup_min - rw.nominal_min) / rw.half_width_min));
  const [early, nominal, late] = rw.track_lonlat;
  const end = frac < 0 ? early : late;
  const k = Math.abs(frac);
  return {
    tMin: rw.observed_breakup_min,
    lon: nominal[0] + (end[0] - nominal[0]) * k,
    lat: nominal[1] + (end[1] - nominal[1]) * k,
    altM: nominal[2] > 0 ? nominal[2] : tip[2],
  };
}

/** Playback slows to a quarter around the breakup, so the explosion can be seen at any speed */
/** The breakup label waits until the fireball has faded, then fades in */
export function fxLabelAlpha(tauMin: number): number {
  return smoothstep(1.4, 2.4, tauMin);
}

export function fxPlaybackRate(tauMin: number): number {
  if (tauMin < -0.05 || tauMin > 3.2) return 1;
  return 0.25 + 0.75 * smoothstep(0.35, 3.2, Math.max(0, tauMin));
}

// ---------- Sprites: white shapes, tinted per layer (mask icons) ----------

const FX_ATLAS_SVG = encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="128" viewBox="0 0 512 128">
  <defs>
    <radialGradient id="glow">
      <stop offset="0%" stop-color="#fff" stop-opacity="1"/>
      <stop offset="18%" stop-color="#fff" stop-opacity="0.85"/>
      <stop offset="42%" stop-color="#fff" stop-opacity="0.36"/>
      <stop offset="68%" stop-color="#fff" stop-opacity="0.09"/>
      <stop offset="100%" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="streak">
      <stop offset="0%" stop-color="#fff" stop-opacity="1"/>
      <stop offset="35%" stop-color="#fff" stop-opacity="0.5"/>
      <stop offset="100%" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="ring">
      <stop offset="0%" stop-color="#fff" stop-opacity="0"/>
      <stop offset="66%" stop-color="#fff" stop-opacity="0"/>
      <stop offset="80%" stop-color="#fff" stop-opacity="0.35"/>
      <stop offset="87%" stop-color="#fff" stop-opacity="1"/>
      <stop offset="93%" stop-color="#fff" stop-opacity="0.3"/>
      <stop offset="100%" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="puff">
      <stop offset="0%" stop-color="#fff" stop-opacity="0.75"/>
      <stop offset="55%" stop-color="#fff" stop-opacity="0.4"/>
      <stop offset="100%" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <circle cx="64" cy="64" r="64" fill="url(#glow)"/>
  <g transform="translate(128,0)">
    <ellipse cx="64" cy="64" rx="64" ry="3.2" fill="url(#streak)"/>
    <ellipse cx="64" cy="64" rx="2.6" ry="44" fill="url(#streak)"/>
    <ellipse cx="64" cy="64" rx="30" ry="1.6" fill="url(#streak)" transform="rotate(35 64 64)"/>
    <ellipse cx="64" cy="64" rx="30" ry="1.6" fill="url(#streak)" transform="rotate(-35 64 64)"/>
    <circle cx="64" cy="64" r="14" fill="url(#glow)"/>
  </g>
  <circle cx="320" cy="64" r="64" fill="url(#ring)"/>
  <g transform="translate(384,0)">
    <circle cx="50" cy="58" r="36" fill="url(#puff)"/>
    <circle cx="78" cy="52" r="32" fill="url(#puff)"/>
    <circle cx="70" cy="80" r="34" fill="url(#puff)"/>
    <circle cx="42" cy="82" r="26" fill="url(#puff)"/>
    <circle cx="88" cy="76" r="24" fill="url(#puff)"/>
  </g>
</svg>
`);

export const FX_ATLAS_URL = `data:image/svg+xml;utf8,${FX_ATLAS_SVG}`;

const slot = (x: number) => ({ x, y: 0, width: 128, height: 128, anchorX: 64, anchorY: 64, mask: true });
export const FX_ICON_MAPPING = { glow: slot(0), flare: slot(128), ring: slot(256), smoke: slot(384) };
export type FxIcon = keyof typeof FX_ICON_MAPPING;

/** Additive blending for light: glows add up instead of covering each other */
export const ADDITIVE_PARAMS = {
  blend: true,
  blendColorOperation: "add",
  blendColorSrcFactor: "src-alpha",
  blendColorDstFactor: "one",
  blendAlphaOperation: "add",
  blendAlphaSrcFactor: "one",
  blendAlphaDstFactor: "one-minus-src-alpha",
  depthCompare: "always",
  depthWriteEnabled: false,
} as const;

export const OVERLAY_PARAMS = { depthCompare: "always", depthWriteEnabled: false } as const;

// ---------- The explosion over time (tau: minutes since the breakup) ----------

/** Blackbody-ish cooling: white, yellow, orange, red, then dull ember */
const HEAT_RAMP: [number, Rgb][] = [
  [1.0, [255, 255, 245]],
  [0.78, [255, 236, 150]],
  [0.55, [255, 164, 60]],
  [0.32, [235, 84, 32]],
  [0.14, [150, 44, 28]],
  [0.0, [70, 38, 34]],
];

export function heatColor(heat: number): Rgb {
  const h = Math.max(0, Math.min(1, heat));
  for (let i = 0; i < HEAT_RAMP.length - 1; i++) {
    const [h0, c0] = HEAT_RAMP[i];
    const [h1, c1] = HEAT_RAMP[i + 1];
    if (h <= h0 && h >= h1) return lerpRgb(c1, c0, (h - h1) / (h0 - h1));
  }
  return HEAT_RAMP[HEAT_RAMP.length - 1][1];
}

export interface FxSprite {
  position: Pos;
  icon: FxIcon;
  sizePx: number;
  color: Rgba;
  angle?: number;
  /** Screen offset, y down (the smoke's lit caps sit on their puffs' upper side) */
  offsetPx?: [number, number];
}

export interface FxRing {
  position: Pos;
  radiusM: number;
  color: Rgba;
  widthPx: number;
}

export interface FxSpark {
  head: Pos;
  trail: Pos[];
  color: Rgba;
  radiusPx: number;
}

export interface FxFrame {
  /** Light on the sea below: a soft glow lying flat on the ground (size in metres) */
  groundFlash: FxSprite[];
  smoke: FxSprite[];
  /** Shock fronts spreading horizontally at the breakup height */
  shockRings: FxRing[];
  /** Glowing light: shell, fireball and flash, drawn additively */
  glow: FxSprite[];
  sparks: FxSpark[];
}

// Deterministic randoms (mulberry32), so the explosion is the same every replay
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SparkSeed {
  e: number;
  n: number;
  u: number;
  speedKms: number;
  lifeMin: number;
}

const SPARK_SEEDS: SparkSeed[] = (() => {
  const r = rng(1337);
  const out: SparkSeed[] = [];
  for (let i = 0; i < 170; i++) {
    // Uniform on the sphere, a little more upward than down
    const u = Math.max(-1, Math.min(1, 2 * r() - 0.85));
    const phi = r() * Math.PI * 2;
    const h = Math.sqrt(1 - u * u);
    out.push({
      e: h * Math.cos(phi),
      n: h * Math.sin(phi),
      u,
      speedKms: 0.9 + 2.4 * Math.pow(r(), 1.6),
      lifeMin: 0.7 + 1.3 * r(),
    });
  }
  return out;
})();

interface PuffSeed {
  e: number;
  n: number;
  u: number;
  distKm: number;
  scale: number;
  spin: number;
  /** Minutes after the breakup it appears: the cloud billows out rather than popping in */
  bornMin: number;
  /** Minutes it lasts once born: some thin out early, so the cloud breaks up unevenly */
  lifeMin: number;
  /** Its own drift on top of the cloud's, km/min east and north */
  de: number;
  dn: number;
  /** Lighter or darker than the cloud's tint */
  shade: number;
}

const PUFF_SEEDS: PuffSeed[] = (() => {
  const r = rng(4242);
  const out: PuffSeed[] = [];
  for (let i = 0; i < 30; i++) {
    const phi = r() * Math.PI * 2;
    out.push({
      e: Math.cos(phi),
      n: Math.sin(phi),
      u: (r() - 0.45) * 0.9,
      distKm: 3 + 20 * Math.sqrt(r()),
      scale: 0.5 + 0.6 * r(),
      spin: r() * 360,
      bornMin: 0.08 + 0.9 * r() * r(),
      lifeMin: 6 + 11 * r(),
      de: (r() - 0.5) * 1.6,
      dn: (r() - 0.5) * 1.6,
      shade: 0.86 + 0.28 * r(),
    });
  }
  return out;
})();

const KM_PER_DEG = 111.2;
const DRAG_S = 16; // sparks slow down over ~16 s
const G_KMS2 = 9.81e-3;

/**
 * Everything to draw at tau minutes after the breakup. Distances are exaggerated
 * horizontally by the same factor as altitude, so the blast reads as round on the map.
 */
export function explosionFrame(
  fx: BreakupFx,
  tauMin: number,
  verticalScale: number,
  zoomFactor: number,
  headingDeg: number,
  // Reduce motion: no flashes (the sea lit up, the white flash) and no sparks flying out;
  // the fireball, shock fronts and smoke, which grow and fade slowly, stay
  reducedMotion = false
): FxFrame {
  const frame: FxFrame = { groundFlash: [], smoke: [], shockRings: [], glow: [], sparks: [] };
  if (tauMin < 0) return frame;

  const cosLat = Math.max(0.2, Math.cos((fx.lat * Math.PI) / 180));
  const zCenter = fx.altM * verticalScale;
  const center: Pos = [fx.lon, fx.lat, zCenter];
  const offset = (eKm: number, nKm: number, uKm: number): Pos => [
    fx.lon + (eKm * verticalScale) / (KM_PER_DEG * cosLat),
    fx.lat + (nKm * verticalScale) / KM_PER_DEG,
    zCenter + uKm * 1000 * verticalScale,
  ];
  const px = (p: number) => p * zoomFactor;

  // Light on the sea below
  if (tauMin < 1.2 && !reducedMotion) {
    const a = Math.exp(-tauMin / 0.22);
    frame.groundFlash.push({
      position: [fx.lon, fx.lat, 0],
      icon: "glow",
      sizePx: (420 + 260 * tauMin) * 1000, // metres across, for a flat sprite
      color: [255, 200, 140, 205 * a],
    });
  }

  // Smoke and debris dust: separate puffs that billow out, rise, darken from fire-lit to grey,
  // drift along the track and apart, and thin out each at its own pace, so the cloud breaks up
  // instead of hanging as one blob. Each puff has a lighter cap on its upper side for volume.
  if (tauMin > 0.08 && tauMin < 18) {
    const h = (headingDeg * Math.PI) / 180;
    const driftKm = 2.6 * tauMin;
    const tint = lerpRgb([165, 92, 48], [86, 86, 94], smoothstep(0.4, 3.5, tauMin));
    const caps: FxSprite[] = [];
    for (const p of PUFF_SEEDS) {
      const age = tauMin - p.bornMin;
      if (age <= 0 || age >= p.lifeMin) continue;
      const a = smoothstep(0, 0.9, age) * (1 - smoothstep(0.3 * p.lifeMin, p.lifeMin, age));
      if (a < 0.01) continue;
      const spread = 0.35 + 0.65 * (1 - Math.exp(-age / 1.4));
      const d = p.distKm * spread;
      const size = px((28 + 84 * (1 - Math.exp(-age / 2.6))) * p.scale);
      const position = offset(
        p.e * d + Math.sin(h) * driftKm + p.de * age,
        p.n * d + Math.cos(h) * driftKm + p.dn * age,
        p.u * d * 0.6 - 0.35 * tauMin
      );
      const c = tint.map((v) => Math.min(255, v * p.shade)) as Rgb;
      frame.smoke.push({
        position,
        icon: "smoke",
        sizePx: size,
        color: [c[0], c[1], c[2], 105 * a],
        angle: p.spin + tauMin * 6,
      });
      const lit = lerpRgb(c, [236, 226, 214], 0.45);
      caps.push({
        position,
        icon: "smoke",
        sizePx: size * 0.6,
        color: [lit[0], lit[1], lit[2], 70 * a],
        angle: p.spin + 40 + tauMin * 9,
        offsetPx: [0, -size * 0.17],
      });
    }
    // The caps over all the puffs, so each reads lit from above
    frame.smoke.push(...caps);
  }

  // Shock fronts: two, the second just behind the first, slowing as they spread
  for (const [delay, strength] of [
    [0, 1],
    [0.22, 0.6],
  ] as const) {
    const t = tauMin - delay;
    if (t <= 0 || t > 3.4) continue;
    const a = strength * (1 - smoothstep(0, 3.4, t));
    frame.shockRings.push({
      position: center,
      radiusM: 95000 * Math.pow(t, 0.55) * verticalScale * 0.42,
      color: [255, 214, 170, 210 * a],
      widthPx: 1.2 + 1.6 * a,
    });
    // The same front seen as a shell around the blast
    frame.glow.push({
      position: center,
      icon: "ring",
      sizePx: px(70 + 210 * Math.pow(t, 0.55)),
      color: [255, 200, 150, 150 * a],
    });
  }

  // Fireball: grows fast, then cools from white through orange to a dull red ember
  if (tauMin < 5) {
    const grow = 1 - Math.exp(-tauMin / 0.3);
    const heat = Math.exp(-tauMin / 0.85);
    const fade = 1 - smoothstep(1.4, 5, tauMin);
    const c = heatColor(heat);
    frame.glow.push(
      {
        position: center,
        icon: "glow",
        sizePx: px(60 + 190 * grow),
        color: [Math.min(255, c[0]), Math.max(0, c[1] * 0.55), Math.max(0, c[2] * 0.35), 170 * fade],
      },
      {
        position: center,
        icon: "glow",
        sizePx: px(30 + 95 * grow),
        color: [c[0], c[1], c[2], 245 * fade],
      }
    );
  }

  // Sparks: hot pieces thrown out, slowed by the thin air and pulled down
  if (tauMin < 2.1 && !reducedMotion) {
    const trailStep = 0.035;
    for (const s of SPARK_SEEDS) {
      if (tauMin > s.lifeMin) continue;
      const at = (tMin: number): Pos => {
        const t = Math.max(0, tMin) * 60;
        const reach = s.speedKms * DRAG_S * (1 - Math.exp(-t / DRAG_S));
        return offset(s.e * reach, s.n * reach, s.u * reach - 0.5 * G_KMS2 * t * t * 0.55);
      };
      const f = tauMin / s.lifeMin;
      const c = heatColor(1 - f * 0.92);
      const alpha = 255 * Math.pow(1 - f, 1.3);
      frame.sparks.push({
        head: at(tauMin),
        trail: [at(tauMin - 3 * trailStep), at(tauMin - 2 * trailStep), at(tauMin - trailStep), at(tauMin)],
        color: [c[0], c[1], c[2], alpha],
        radiusPx: 1.1 + 1.5 * (1 - f),
      });
    }
  }

  // Flash: the first seconds, brighter than everything else, with a star of streaks
  if (tauMin < 0.5 && !reducedMotion) {
    const a = Math.exp(-tauMin / 0.085);
    frame.glow.push(
      { position: center, icon: "glow", sizePx: px(170 + 420 * tauMin), color: [255, 246, 225, 255 * a] },
      { position: center, icon: "flare", sizePx: px(260 + 260 * tauMin), color: [255, 252, 240, 235 * a] }
    );
  }

  return frame;
}
