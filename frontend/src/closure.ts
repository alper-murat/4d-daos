import type { HazardSlice, SimulationResponse } from "./types";

/** The static closure runs from the surface to FL450 (13.716 km) for the whole hour. */
export const STATIC_TOP_KM = 13.716;
export const SLOT_MIN = 2;

export const snapToSlot = (timeMin: number) =>
  Math.max(0, Math.min(60, Math.floor(timeMin / SLOT_MIN) * SLOT_MIN));

/** A band can close several pieces at once (a reentry closes one stretch of track per piece). */
export function slicesByBand(slices: HazardSlice[]): Map<string, HazardSlice[]> {
  const out = new Map<string, HazardSlice[]>();
  for (const sl of slices) {
    if (sl.polygon_lonlat.length < 3) continue;
    const list = out.get(sl.band_id);
    if (list) list.push(sl);
    else out.set(sl.band_id, [sl]);
  }
  return out;
}

/** Closed volume at one 2-min slot, as a share of the static closure's volume. */
export function closedShareAt(sim: SimulationResponse, slotMin: number): number {
  const staticKm3 = sim.economics.static_area_km2 * STATIC_TOP_KM;
  if (staticKm3 <= 0) return 0;
  let km3 = 0;
  for (const sl of sim.hazard_slices) {
    if (sl.time_min === slotMin) km3 += sl.area_km2 * ((sl.upper_m - sl.lower_m) / 1000);
  }
  return km3 / staticKm3;
}

export interface ClosedPoint {
  min: number;
  share: number;
}

/** One point per 2-min slot over the hour. Its mean is the 4D plan's share of static volume-hours. */
export function closedSeries(sim: SimulationResponse): ClosedPoint[] {
  const out: ClosedPoint[] = [];
  for (let m = 0; m < 60; m += SLOT_MIN) out.push({ min: m, share: closedShareAt(sim, m) });
  return out;
}
