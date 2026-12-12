// The climb from liftoff to the breakup, for launch anomalies (`ascent` in the simulation).
// Drawn like a long exposure of a launch: a smoke trail from the pad, a glowing exhaust
// streak behind the vehicle and a white-hot flame at its head, with the pad lit and
// smoking at liftoff. Visual only, and the path is illustrative too (see build_ascent).

import type { AscentPath } from "../types";
import type { FxSprite } from "./explosionFx";

type Pos = [number, number, number];

/** Real seconds the climb takes on screen: about 16 times faster than flown, 6 to 9 s */
export function ascentRealSec(a: AscentPath): number {
  return Math.max(6, Math.min(9, a.duration_s / 16));
}

export interface AscentFrame {
  head: Pos;
  altM: number;
  speedMs: number;
  /** Smoke trail from the pad to the head; exhaust: its last 18 s; flame: the last 4 s */
  smoke: Pos[];
  exhaust: Pos[];
  flame: Pos[];
  /** Additive light (flame, pad glow) and smoke at the pad (normal blending) */
  glow: FxSprite[];
  padSmoke: FxSprite[];
  pad: Pos;
  label: string;
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** "T-1:42" for 102 s before the breakup */
export function fmtCountdown(tSec: number): string {
  const s = Math.max(0, Math.ceil(-tSec));
  return `T-${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The point of the climb tSec seconds from the breakup (-duration_s to 0), unscaled */
function sampleAt(a: AscentPath, tSec: number): { lon: number; lat: number; altM: number; speedMs: number } {
  const p = a.points;
  const t0 = p[0][3];
  const dt = (p[p.length - 1][3] - t0) / (p.length - 1);
  const x = Math.max(0, Math.min(p.length - 1, (tSec - t0) / dt));
  const i = Math.min(p.length - 2, Math.floor(x));
  const w = x - i;
  const lerp = (k: number) => p[i][k] + (p[i + 1][k] - p[i][k]) * w;
  return { lon: lerp(0), lat: lerp(1), altM: lerp(2), speedMs: lerp(4) };
}

/** The climb from tFrom to tTo (seconds from breakup), drawn height */
function stretch(a: AscentPath, tFrom: number, tTo: number, vs: number): Pos[] {
  const lo = Math.max(a.points[0][3], tFrom);
  if (tTo <= lo) return [];
  const out: Pos[] = [];
  const first = sampleAt(a, lo);
  out.push([first.lon, first.lat, first.altM * vs]);
  for (const q of a.points) {
    if (q[3] > lo && q[3] < tTo) out.push([q[0], q[1], q[2] * vs]);
  }
  const last = sampleAt(a, tTo);
  out.push([last.lon, last.lat, last.altM * vs]);
  return out;
}

/** The whole climb as a path at drawn height (the trail it leaves, once flown) */
export function ascentPath(a: AscentPath, vs: number): Pos[] {
  return a.points.map((q) => [q[0], q[1], q[2] * vs]);
}

export function ascentFrame(a: AscentPath, tSec: number, vs: number): AscentFrame {
  const t = Math.max(-a.duration_s, Math.min(0, tSec));
  const since = t + a.duration_s; // seconds since liftoff
  const now = sampleAt(a, t);
  const head: Pos = [now.lon, now.lat, now.altM * vs];
  const pad: Pos = [a.points[0][0], a.points[0][1], 0];

  // The flame flickers; it is brightest once the vehicle is clear of the pad
  const flicker = 1 + 0.12 * Math.sin(since * 23.0) + 0.06 * Math.sin(since * 61.0);
  const lit = smoothstep(0, 4, since);
  const glow: FxSprite[] = [
    { position: head, icon: "glow", sizePx: (22 + 14 * lit) * flicker, color: [255, 170, 90, 210] },
    { position: head, icon: "glow", sizePx: 11 * flicker, color: [255, 248, 235, 255] },
    { position: head, icon: "flare", sizePx: 30 * lit * flicker, color: [255, 214, 160, 150], angle: 0 },
  ];
  // Liftoff: the pad lit by the engines, fading as the vehicle climbs away
  const padLight = 1 - smoothstep(4, 26, since);
  if (padLight > 0.02) {
    glow.push({ position: pad, icon: "glow", sizePx: 70 * padLight + 20, color: [255, 160, 80, 190 * padLight] });
  }
  // A ground cloud that billows out from the pad and thins
  const billow = smoothstep(0, 30, since);
  const padSmoke: FxSprite[] = [
    { position: pad, icon: "smoke", sizePx: 26 + 64 * billow, color: [214, 220, 228, 150 - 70 * billow] },
    {
      position: [pad[0], pad[1], 1800 * vs * billow],
      icon: "smoke",
      sizePx: 18 + 40 * billow,
      color: [214, 220, 228, 110 - 60 * billow],
    },
  ];

  const km = Math.round(now.altM / 1000);
  const kms = (now.speedMs / 1000).toFixed(1);
  return {
    head,
    altM: now.altM,
    speedMs: now.speedMs,
    smoke: stretch(a, -a.duration_s, t, vs),
    exhaust: stretch(a, t - 18, t, vs),
    flame: stretch(a, t - 4, t, vs),
    glow,
    padSmoke,
    pad,
    label: `${fmtCountdown(t)}  ${km} KM  ${kms} KM/S`,
  };
}
