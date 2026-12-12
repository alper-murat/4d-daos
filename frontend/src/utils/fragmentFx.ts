// How the simulated fragments end: burn-ups in the air and impacts on the surface.
// Everything is driven by the backend's fragment_events, so a flare is where the model
// says a piece is gone and a splash is where it says a piece lands.

import { prefersReducedMotion } from "./motion";
import type { FragmentEvent } from "../types";
import { heatColor, rng, type FxRing, type FxSpark, type FxSprite } from "./explosionFx";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];
type Pos = [number, number, number];

const KM_PER_DEG = 111.2;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

// ---------- Heat of a falling fragment ----------

/**
 * 0 (cold) to 1 (white-hot), from stagnation heating sqrt(rho) * v^3 on a log scale.
 * A launch breakup starts near 1 and cools within about two minutes; an orbital
 * reentry stays white-hot until it has slowed.
 */
export function fragmentHeat(altM: number, speedMs: number): number {
  const rho = 1.225 * Math.exp(-Math.max(0, altM) / 7200);
  const q = Math.sqrt(rho) * Math.pow(Math.max(0, speedMs), 3);
  return clamp01((Math.log10(q + 1) - 5.0) / 2.6);
}

/** White, yellow, orange and red as a fragment cools, ending as grey debris (still the hazard) */
const DEBRIS_RAMP: [number, Rgb][] = [
  [1.0, [255, 252, 240]],
  [0.72, [254, 232, 140]],
  [0.45, [251, 146, 60]],
  [0.2, [214, 64, 36]],
  [0.0, [168, 160, 152]],
];

export function debrisColor(heat: number): Rgb {
  const h = clamp01(heat);
  for (let i = 0; i < DEBRIS_RAMP.length - 1; i++) {
    const [h0, c0] = DEBRIS_RAMP[i];
    const [h1, c1] = DEBRIS_RAMP[i + 1];
    if (h <= h0 && h >= h1) {
      const t = (h - h1) / (h0 - h1);
      return [c1[0] + (c0[0] - c1[0]) * t, c1[1] + (c0[1] - c1[1]) * t, c1[2] + (c0[2] - c1[2]) * t];
    }
  }
  return DEBRIS_RAMP[DEBRIS_RAMP.length - 1][1];
}

// ---------- Burn-ups and impacts at one moment ----------

/** A burning fragment's glowing trail behind it (sim minutes) */
const TRAIL_MIN = 0.3;
const TRAIL_PIECES = 7;
/** The flare when it is gone, then a puff of ash */
const FLARE_MIN = 0.45;
const ASH_MIN = 1.4;
const FLARE_SPARKS = 5;
/** The splash ring where a piece reaches the surface */
const SPLASH_MIN = 2.6;
const SPLASH_RADIUS_KM = [13, 9.5, 6.5, 4.5];
const BURN_SIZE_PX = [15, 11, 8, 6.5];
const SPLASH_COLOR: Rgb = [200, 236, 255];

export interface FxSegment {
  path: [Pos, Pos];
  color: Rgba;
  widthPx: number;
}

export interface FragmentFxFrame {
  /** Glowing trails of fragments that are burning up */
  trails: FxSegment[];
  /** Burning heads and burn-up flares, billboards drawn additively */
  glow: FxSprite[];
  sparks: FxSpark[];
  ash: FxSprite[];
  /** Light on the water where a piece lands: lies flat, sized in metres */
  splashFlash: FxSprite[];
  splashRings: FxRing[];
}

/** Position along a burn-up path at time t (minutes), clamped to its ends */
function pathAt(path: FragmentEvent["path"], t: number): [number, number, number] {
  if (t <= path[0][3]) return [path[0][0], path[0][1], path[0][2]];
  const last = path[path.length - 1];
  if (t >= last[3]) return [last[0], last[1], last[2]];
  let i = 1;
  while (i < path.length - 1 && path[i][3] < t) i++;
  const a = path[i - 1];
  const b = path[i];
  const f = (t - a[3]) / Math.max(1e-6, b[3] - a[3]);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/**
 * The burn-ups and splashes to draw at tMin. zoomFactor scales pixel sizes with the map
 * zoom (as the explosion does); spreads in km are exaggerated by verticalScale like heights.
 */
export function fragmentEventsFrame(
  events: FragmentEvent[] | undefined,
  tMin: number,
  verticalScale: number,
  zoomFactor: number
): FragmentFxFrame {
  const out: FragmentFxFrame = { trails: [], glow: [], sparks: [], ash: [], splashFlash: [], splashRings: [] };
  if (!events || events.length === 0) return out;
  const px = (p: number) => p * zoomFactor;
  const lift = (p: [number, number, number]): Pos => [p[0], p[1], p[2] * verticalScale];

  events.forEach((e, idx) => {
    const mc = Math.max(0, Math.min(3, Math.round(e.mass_class)));
    const tau = tMin - e.time_min;

    if (e.kind === "burnup") {
      if (e.path.length < 2) return;
      const start = e.path[0][3];
      if (tMin < start || tau > ASH_MIN) return;
      const burning = tau < 0;
      // The trail follows the head while it burns and stays at the burn-up point after
      const headT = burning ? tMin : e.time_min;
      const fade = burning ? 1 : clamp01(1 - tau / 0.3);
      const progress = clamp01((headT - start) / Math.max(0.05, e.time_min - start));

      if (fade > 0) {
        const span = Math.min(TRAIL_MIN, headT - start);
        let prev = lift(pathAt(e.path, headT));
        for (let k = 1; k <= TRAIL_PIECES && span > 0; k++) {
          const f = k / TRAIL_PIECES;
          const p = lift(pathAt(e.path, headT - span * f));
          const c = heatColor(1 - 0.8 * f);
          out.trails.push({
            path: [prev, p],
            color: [c[0], c[1], c[2], 235 * Math.pow(1 - f, 1.3) * fade],
            widthPx: Math.max(1.2, px(3.8 - mc * 0.6) * (1 - 0.55 * f)),
          });
          prev = p;
        }
      }

      if (burning) {
        // Brighter as it ablates faster towards the end
        const head = lift(pathAt(e.path, tMin));
        const s = px(BURN_SIZE_PX[mc] * (0.85 + 0.55 * progress));
        out.glow.push(
          { position: head, icon: "glow", sizePx: s * 1.9, color: [255, 150, 60, 105] },
          { position: head, icon: "glow", sizePx: s, color: [255, 250, 235, 250] }
        );
        return;
      }

      const at = lift([e.lon, e.lat, e.alt_m]);
      if (tau < FLARE_MIN) {
        // Flare: up in about two seconds, then fading
        const f = smoothstep(0, 0.03, tau) * Math.exp(-Math.max(0, tau - 0.03) / 0.09);
        const s = px(BURN_SIZE_PX[mc]);
        out.glow.push(
          { position: at, icon: "glow", sizePx: s * 3.0, color: [255, 170, 70, 150 * f] },
          { position: at, icon: "flare", sizePx: s * 2.6 * (0.6 + 0.4 * f), color: [255, 246, 220, 255 * f] }
        );

        // A few last sparks thrown on along its direction of flight
        const a = e.path[e.path.length - 2];
        const b = e.path[e.path.length - 1];
        const cosLat = Math.max(0.2, Math.cos((e.lat * Math.PI) / 180));
        const dE = (b[0] - a[0]) * cosLat;
        const dN = b[1] - a[1];
        const dirLen = Math.hypot(dE, dN) || 1;
        const r = rng(9001 + idx * 31);
        const life = clamp01(tau / FLARE_MIN);
        for (let j = 0; j < FLARE_SPARKS; j++) {
          const ang = (r() - 0.5) * 1.6;
          const ux = (dE / dirLen) * Math.cos(ang) - (dN / dirLen) * Math.sin(ang);
          const uy = (dE / dirLen) * Math.sin(ang) + (dN / dirLen) * Math.cos(ang);
          const reachKm = 2.5 + r() * 4.5;
          const sinkKm = 0.4 + r() * 1.2;
          const spot = (tt: number): Pos => {
            const d = reachKm * (1 - Math.exp(-tt / 0.1));
            return [
              e.lon + (ux * d * verticalScale) / (KM_PER_DEG * cosLat),
              e.lat + (uy * d * verticalScale) / KM_PER_DEG,
              (e.alt_m - sinkKm * 1000 * Math.pow(tt / FLARE_MIN, 2)) * verticalScale,
            ];
          };
          const c = heatColor(1 - 0.85 * life);
          out.sparks.push({
            head: spot(tau),
            trail: [spot(tau), spot(Math.max(0, tau - 0.05)), spot(Math.max(0, tau - 0.1))],
            color: [c[0], c[1], c[2], 240 * (1 - life)],
            radiusPx: px(1.7),
          });
        }
      }
      // What is left: a faint puff of ash
      const ashA = 70 * smoothstep(0, 0.12, tau) * Math.pow(1 - clamp01(tau / ASH_MIN), 2);
      if (ashA > 1) {
        out.ash.push({
          position: at,
          icon: "smoke",
          sizePx: px(BURN_SIZE_PX[mc] * (1.0 + 1.6 * clamp01(tau / ASH_MIN))),
          color: [150, 142, 138, ashA],
          angle: (idx * 47) % 360,
        });
      }
      return;
    }

    // Impact: a flash on the water and a ring spreading out
    if (tau < 0 || tau > SPLASH_MIN) return;
    const ground: Pos = [e.lon, e.lat, 0];
    const rKm = SPLASH_RADIUS_KM[mc];
    const flash = Math.exp(-tau / 0.16);
    // Reduce motion: the ring spreading out stays, the flash does not
    if (flash > 0.02 && !prefersReducedMotion()) {
      out.splashFlash.push({
        position: ground,
        icon: "glow",
        sizePx: rKm * 1000 * 1.7,
        color: [225, 245, 255, 235 * flash],
      });
      out.glow.push({
        position: ground,
        icon: "glow",
        sizePx: px(10 + (3 - mc) * 4) * (0.6 + 0.4 * flash),
        color: [235, 248, 255, 230 * flash],
      });
    }
    const ringAt = (delay: number, scale: number, alpha: number) => {
      const tt = tau - delay;
      if (tt <= 0) return;
      const fadeR = Math.pow(1 - clamp01(tt / (SPLASH_MIN - delay)), 1.6);
      out.splashRings.push({
        position: ground,
        radiusM: rKm * scale * 1000 * (0.15 + 0.85 * (1 - Math.exp(-tt / 0.55))),
        color: [SPLASH_COLOR[0], SPLASH_COLOR[1], SPLASH_COLOR[2], alpha * fadeR],
        widthPx: mc === 0 ? 2.2 : 1.7,
      });
    };
    ringAt(0, 1, 215);
    if (mc <= 1) ringAt(0.3, 0.62, 170);
  });

  return out;
}
