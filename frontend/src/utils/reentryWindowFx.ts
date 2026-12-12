// The reentry window closing in. A decaying object can break up anywhere along a stretch of
// its ground track (reentry_window), and the forecast plan covers all of it. With re-plan on
// the breakup seen, the window closes from both ends onto the breakup point while the breakup
// is being detected (observed_breakup_min to replan_min), and the re-issued closures land with
// a pulse there; the window stays drawn faintly behind it.

import type { ReentryWindow } from "../types";

type Pos = [number, number, number];

export interface WindowFrame {
  /** The stretch still possible, and (once the breakup is seen) the whole window, faintly */
  open: Pos[] | null;
  ruledOut: Pos[] | null;
  /** Markers: the open stretch's ends, or the breakup point once seen */
  ends: Pos[];
  label: { position: Pos; text: string };
  /** The re-issue: a ring growing out of the breakup point (0..1), null when not playing */
  pulse: { position: Pos; k: number } | null;
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Where on the track a breakup at time tau would be */
function pointAt(rw: ReentryWindow, pts: Pos[], tau: number): Pos {
  const [early, nominal, late] = pts;
  const f = Math.max(-1, Math.min(1, (tau - rw.nominal_min) / rw.half_width_min));
  const end = f < 0 ? early : late;
  const k = Math.abs(f);
  return [nominal[0] + (end[0] - nominal[0]) * k, nominal[1] + (end[1] - nominal[1]) * k, nominal[2]];
}

/** The track from time a to time b, through the nominal point if it lies between them */
function stretch(rw: ReentryWindow, pts: Pos[], a: number, b: number): Pos[] {
  const out: Pos[] = [pointAt(rw, pts, a)];
  if (a < rw.nominal_min && rw.nominal_min < b) out.push(pts[1]);
  out.push(pointAt(rw, pts, b));
  return out;
}

const fmtKm = (km: number) => Math.round(km).toLocaleString("en-US");

export function reentryWindowFrame(rw: ReentryWindow, t: number, trackAltM: number): WindowFrame {
  const pts = rw.track_lonlat.map(([lon, lat]) => [lon, lat, trackAltM] as Pos);
  const opens = rw.opens_min;
  const closes = rw.closes_min;
  // deck.gl's default font atlas is ASCII only
  const windowText = `Breakup window T+0 to T+${Math.round(closes)} min, +/-${fmtKm(rw.along_track_km)} km`;
  const seenAt = rw.observed_breakup_min;
  const replanAt = rw.replan_min;

  if (seenAt === null || replanAt === null) {
    return {
      open: stretch(rw, pts, opens, closes),
      ruledOut: null,
      ends: [pts[0], pts[2]],
      label: { position: pts[1], text: windowText },
      pulse: null,
    };
  }

  const seenPt = pointAt(rw, pts, seenAt);
  if (t < seenAt) {
    return {
      open: stretch(rw, pts, opens, closes),
      ruledOut: null,
      ends: [pts[0], pts[2]],
      label: { position: pts[1], text: windowText },
      pulse: null,
    };
  }
  if (t < replanAt) {
    // Broken up, being seen: both ends draw in onto the breakup point
    const k = smoothstep(seenAt, replanAt, t);
    const near = seenAt - (seenAt - opens) * (1 - k);
    const far = seenAt + (closes - seenAt) * (1 - k);
    return {
      open: far - near > 1e-3 ? stretch(rw, pts, near, far) : null,
      ruledOut: stretch(rw, pts, opens, closes),
      ends: [pointAt(rw, pts, near), pointAt(rw, pts, far)],
      label: { position: seenPt, text: `Breakup seen at T+${seenAt} min: window closing` },
      pulse: null,
    };
  }
  const k = (t - replanAt) / 1.5;
  return {
    open: null,
    ruledOut: stretch(rw, pts, opens, closes),
    ends: [seenPt],
    label: { position: seenPt, text: `Breakup seen here at T+${seenAt} min: closures re-issued` },
    pulse: k >= 0 && k < 1 ? { position: seenPt, k } : null,
  };
}
