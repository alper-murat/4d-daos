// Each moved flight drawn as a decision: the stretch of its filed route that meets the closures
// (conflict_paths_4d, from the planner's own check) in red on the faint filed route, and while
// it would be there, a ghost of the flight on the filed route tied to where it really is. Its
// tag carries what the change costs.

import type { FlightPathResult, SimulationResponse } from "../types";

type Pos = [number, number, number];
type Path4d = [number, number, number, number][];

export interface ConflictSeg {
  flight: FlightPathResult;
  path: Pos[];
  /** When the filed route is in trouble (minutes) and the band it is in */
  t0: number;
  t1: number;
  band: string;
  /** The flight would be on this stretch about now */
  live: boolean;
}

export interface FiledGhost {
  flight: FlightPathResult;
  position: Pos;
  /** From the ghost to where the flight really is (or the gate it is held at) */
  tether: Pos[] | null;
}

export interface DecisionFrame {
  conflicts: ConflictSeg[];
  ghosts: FiledGhost[];
}

type PoseFn = (path: Path4d, t: number, vs: number) => { position: Pos } | null;

/** The closure band a filed altitude falls in, e.g. "FL280–FL360" */
function bandAt(sim: SimulationResponse, altM: number): string {
  const fl = altM / 30.48 / 100;
  const b = sim.band_reopen_schedule.find((x) => fl >= x.lower_fl && fl <= x.upper_fl);
  return b?.band_label ?? `FL${Math.round(fl / 10) * 10}`;
}

export function decisionFrame(sim: SimulationResponse, t: number, vs: number, pose: PoseFn): DecisionFrame {
  const conflicts: ConflictSeg[] = [];
  const ghosts: FiledGhost[] = [];
  for (const f of sim.flights) {
    const segs = f.conflict_paths_4d;
    if (f.daos_status === "CLEAR" || !segs || segs.length === 0) continue;
    let live = false;
    for (const seg of segs) {
      if (seg.length < 2) continue;
      // The stretch's ends are halfway to the samples outside it; its own samples are inside
      const inner = seg.length > 2 ? seg.slice(1, -1) : seg;
      const t0 = inner[0][3];
      const t1 = inner[inner.length - 1][3];
      const segLive = t >= t0 - 1 && t <= t1 + 1;
      live = live || segLive;
      const mid = inner[Math.floor(inner.length / 2)];
      conflicts.push({
        flight: f,
        path: seg.map(([lon, lat, alt]) => [lon, lat, alt * vs] as Pos),
        t0,
        t1,
        band: bandAt(sim, mid[2]),
        live: segLive,
      });
    }
    if (!live) continue;
    const filed = pose(f.original_path_4d, t, vs);
    if (!filed) continue;
    const actual = pose(f.daos_path_4d, t, vs);
    let tether: Pos[] | null = null;
    if (actual) tether = [filed.position, actual.position];
    else if (f.daos_path_4d.length > 0 && t < f.daos_path_4d[0][3]) {
      // Held on the ground: tie the ghost to the gate
      const [lon, lat] = f.daos_path_4d[0];
      tether = [filed.position, [lon, lat, 0]];
    }
    ghosts.push({ flight: f, position: filed.position, tether });
  }
  return { conflicts, ghosts };
}

/** What the change costs, for the flight's tag: "DETOUR +2 MIN", "HOLD 12 MIN" */
export function decisionTag(f: FlightPathResult): string | null {
  const m = Math.round(f.reroute_delay_min ?? 0);
  if (f.daos_status === "HELD") return m > 0 ? `HOLD ${m} MIN` : "HOLD";
  if (f.reroute_type === "LATERAL_DETOUR") return m > 0 ? `DETOUR +${m} MIN` : "DETOUR";
  if (f.reroute_type === "SPEED_SHIFT") return m > 0 ? `SPEED +${m} MIN` : "SPEED";
  return null;
}

/** The hover on a red stretch: why the flight was moved and what it costs */
export function conflictLines(c: ConflictSeg): string[] {
  const f = c.flight;
  const when = `T+${Math.round(c.t0)}${c.t1 - c.t0 >= 1 ? ` to T+${Math.round(c.t1)}` : ""}`;
  const why = f.conflict_inside
    ? `Its filed route is inside the ${c.band} closure, ${when}`
    : `Its filed route passes the ${c.band} closure ${when} at Pc ${f.unmitigated_risk_pc.toExponential(1)}, above the target`;
  const cost =
    (f.reroute_cost_usd ?? 0) > 0
      ? `Costs ${(f.reroute_delay_min ?? 0).toFixed(1)} min and ${Math.round(f.reroute_fuel_kg ?? 0)} kg of fuel ($${Math.round(
          f.reroute_cost_usd ?? 0
        ).toLocaleString()})`
      : null;
  return [why, f.reroute_note, ...(cost ? [cost] : [])];
}
