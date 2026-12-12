// The space-time view: the map with time as height, T+0 on the ground and T+60 at the top.
// The static closure is a block standing the whole hour; the 4D plan is a stack of 2-minute
// slabs, one per band and slot, that narrows and stops as the bands reopen; each flight is a
// line through space and time, so a reroute bends round the stack, a ground hold is a pillar
// standing at the gate, and a filed route that would have met the closures runs into it.
// Height can only be one thing, so altitude is chosen instead: one band at a time (by default
// the one most flights cruise in), or all bands at once, which overlap.
// The view is drawn in components/MapViewport.tsx; this file builds what it draws.

import type { FlightPathResult, HazardSlice, SimulationResponse } from "../types";
import { BAND_ORDER, bandRgb } from "../bandColors";

export type Pos = [number, number, number];
type Path4d = [number, number, number, number][];

export interface Slab {
  slice: HazardSlice;
  polygon: Pos[];
  elevation: number;
  /** 0 for the lowest band up to 3 for the highest */
  bandIdx: number;
}

export interface StFlight {
  flight: FlightPathResult;
  /** What it flies on the plan shown, and (moved flights) what it filed */
  flown: Pos[];
  filed: Pos[] | null;
  conflicts: Pos[][];
  /** A ground hold: standing at the gate from the filed departure to the real one */
  gateWait: Pos[] | null;
}

export interface SpaceTimeData {
  /** Display metres per minute of time, and the height of the hour */
  zPerMin: number;
  height: number;
  staticPoly: number[][];
  /** Around everything drawn: for the now plane and the time ruler */
  bbox: [number, number, number, number];
  center: [number, number];
  /** The extent's longest side (km): the camera backs off for long reentry tracks */
  extentKm: number;
  slabs: Slab[];
  flights: StFlight[];
  /** Rings round the static block every 10 minutes, and the ruler beside it */
  gridRings: Pos[][];
  ruler: { path: Pos[]; ticks: { position: Pos; text: string }[] };
}

const ring = (poly: number[][], z: number): Pos[] => {
  const r: Pos[] = poly.map(([lon, lat]) => [lon, lat, z]);
  if (r.length > 0 && (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1])) r.push([r[0][0], r[0][1], z]);
  return r;
};

/** Where a 4D path is at time t (lon, lat), or null outside it */
export function lonLatAt(path: Path4d, t: number): [number, number] | null {
  if (path.length === 0 || t < path[0][3] || t > path[path.length - 1][3]) return null;
  let lo = 0;
  let hi = path.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path[mid][3] <= t) lo = mid;
    else hi = mid;
  }
  const a = path[lo];
  const b = path[hi];
  const k = b[3] > a[3] ? (t - a[3]) / (b[3] - a[3]) : 0;
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
}

const cache = new WeakMap<SimulationResponse, Map<string, SpaceTimeData>>();

/** The band most flights cruise in: the view's default */
export function busiestBand(sim: SimulationResponse): string {
  const counts = new Map<string, number>();
  for (const f of sim.flights) {
    const b = sim.band_reopen_schedule.find((x) => f.cruise_fl >= x.lower_fl && f.cruise_fl < x.upper_fl);
    if (b) counts.set(b.band_id, (counts.get(b.band_id) ?? 0) + 1);
  }
  let best = "all";
  let n = 0;
  for (const [id, c] of counts) if (c > n) [best, n] = [id, c];
  return best;
}

/** The share of the static closure's area-minutes the 4D plan closes in a band (or overall) */
export function closedShare(sim: SimulationResponse, band: string): number {
  if (band === "all") return (100 - sim.economics.volume_hours_saved_pct) / 100;
  const staticAreaMin = sim.economics.static_area_km2 * 60;
  if (staticAreaMin <= 0) return 0;
  let areaMin = 0;
  for (const sl of sim.hazard_slices) if (sl.band_id === band) areaMin += sl.area_km2 * Math.min(2, 60 - sl.time_min);
  return Math.min(1, areaMin / staticAreaMin);
}

export function spaceTimeData(sim: SimulationResponse, staticPlan: boolean, band = "all"): SpaceTimeData {
  const key = `${staticPlan ? "static" : "daos"}:${band}`;
  let bySim = cache.get(sim);
  if (!bySim) {
    bySim = new Map();
    cache.set(sim, bySim);
  }
  const hit = bySim.get(key);
  if (hit) return hit;

  const staticPoly = sim.static_closure_polygon.length >= 3 ? sim.static_closure_polygon : [];
  // Extent of the closures (the static footprint holds every slice)
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  const grow = (lon: number, lat: number) => {
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  };
  for (const [lon, lat] of staticPoly) grow(lon, lat);
  for (const sl of sim.hazard_slices) for (const [lon, lat] of sl.polygon_lonlat) grow(lon, lat);
  if (!Number.isFinite(minLon)) grow(sim.scenario.breakup_lon, sim.scenario.breakup_lat);
  const center: [number, number] = [(minLon + maxLon) / 2, (minLat + maxLat) / 2];

  const cosLat = Math.cos((center[1] * Math.PI) / 180);
  const extentKm = Math.max((maxLon - minLon) * 111.32 * cosLat, (maxLat - minLat) * 110.57);
  // The hour stands about as tall as the static footprint is wide, at most 500 km
  const areaKm2 = Math.max(4000, sim.economics.static_area_km2 || 0);
  const height = Math.min(500, 1.1 * Math.sqrt(areaKm2)) * 1000;
  const zPerMin = height / 60;
  const z = (t: number) => Math.max(0, Math.min(60, t)) * zPerMin;

  const bandOrder = [...sim.band_reopen_schedule].sort((a, b) => a.lower_fl - b.lower_fl).map((b) => b.band_id);
  const slabs: Slab[] = [];
  if (!staticPlan) {
    for (const sl of sim.hazard_slices) {
      if (sl.polygon_lonlat.length < 3 || (band !== "all" && sl.band_id !== band)) continue;
      slabs.push({
        slice: sl,
        polygon: sl.polygon_lonlat.map(([lon, lat]) => [lon, lat, z(sl.time_min)] as Pos),
        // A hairline gap between slots, so the 2-minute steps read
        elevation: 2 * zPerMin * 0.94,
        bandIdx: Math.max(0, bandOrder.indexOf(sl.band_id)),
      });
    }
    // Lowest band first: the higher (smaller, earlier-reopening) bands draw over it
    slabs.sort((a, b) => a.bandIdx - b.bandIdx);
  }

  const toSt = (p: Path4d): Pos[] => p.filter((q) => q[3] <= 60).map(([lon, lat, , t]) => [lon, lat, z(t)] as Pos);
  const inBand = sim.band_reopen_schedule.find((b) => b.band_id === band);
  const shown = inBand
    ? sim.flights.filter((f) => f.cruise_fl >= inBand.lower_fl && f.cruise_fl < inBand.upper_fl)
    : sim.flights;
  const flights: StFlight[] = shown.map((f) => {
    const moved = !staticPlan && f.daos_status !== "CLEAR";
    const flownSrc = staticPlan ? f.original_path_4d : f.daos_path_4d;
    let gateWait: Pos[] | null = null;
    if (moved && f.daos_path_4d.length > 0 && f.original_path_4d.length > 0) {
      const d0 = f.daos_path_4d[0];
      const o0 = f.original_path_4d[0];
      if (d0[3] > o0[3] + 0.5) gateWait = [[d0[0], d0[1], z(o0[3])], [d0[0], d0[1], z(d0[3])]];
    }
    return {
      flight: f,
      flown: toSt(flownSrc),
      filed: moved ? toSt(f.original_path_4d) : null,
      conflicts: moved ? (f.conflict_paths_4d ?? []).map(toSt).filter((c) => c.length >= 2) : [],
      gateWait,
    };
  });

  const gridRings: Pos[][] = [];
  if (staticPoly.length >= 3) for (let t = 0; t <= 60; t += 10) gridRings.push(ring(staticPoly, z(t)));

  // The ruler stands at the footprint's west corner, a little outside it
  const padLon = (maxLon - minLon) * 0.08 + 0.2;
  const base: [number, number] = [minLon - padLon, minLat];
  const ticks = [0, 10, 20, 30, 40, 50, 60].map((t) => ({ position: [base[0], base[1], z(t)] as Pos, text: `T+${t}` }));
  const data: SpaceTimeData = {
    zPerMin,
    height,
    staticPoly,
    bbox: [minLon, minLat, maxLon, maxLat],
    center,
    extentKm,
    slabs,
    flights,
    gridRings,
    ruler: { path: [[base[0], base[1], 0], [base[0], base[1], height]], ticks },
  };
  bySim.set(key, data);
  return data;
}

/** The camera for the view: an oblique look from the scenario's side that fits the footprint
 * across the window and the hour up it (a 3,000 km reentry track backs off further than a
 * 400 km launch box). Below zoom 3.7 the map turns into the globe, which MapViewport holds
 * off while this view is on. */
/** The view looks from a little left of the scenario's own camera, so the hour stands out from the map */
export const spaceTimeBearing = (sim: SimulationResponse) => sim.scenario.map_view.bearing - 28;

export function spaceTimeCamera(sim: SimulationResponse, d: SpaceTimeData, view: { width: number; height: number }) {
  const mv = sim.scenario.map_view;
  const pitch = 58;
  const bearing = spaceTimeBearing(sim);
  const b = (bearing * Math.PI) / 180;
  const cosLat = Math.cos((d.center[1] * Math.PI) / 180);
  // The footprint in the camera's frame (km): x across the screen, y away from the viewer
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  const take = (lon: number, lat: number) => {
    const e = (lon - d.center[0]) * 111.32 * cosLat;
    const n = (lat - d.center[1]) * 110.57;
    const x = e * Math.cos(b) - n * Math.sin(b);
    const y = e * Math.sin(b) + n * Math.cos(b);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  };
  for (const [lon, lat] of d.staticPoly) take(lon, lat);
  for (const sl of d.slabs) for (const [lon, lat] of sl.polygon) take(lon, lat);
  if (!Number.isFinite(x0)) take(d.center[0], d.center[1]);
  const width = Math.max(50, x1 - x0);
  const depth = Math.max(50, y1 - y0);
  const heightKm = d.height / 1000;
  const p = (pitch * Math.PI) / 180;
  // Room left between the banner and the timeline
  const usableH = Math.max(300, view.height - 260);
  const kmPerPx = Math.max(
    // the time ruler and the block's label stand outside the footprint on either side
    (width * 1.45) / Math.max(320, view.width),
    // a tall hour reaches toward the camera, and perspective swells its top: more room than its size
    ((heightKm * Math.sin(p) + depth * Math.cos(p)) * 2.3) / usableH
  );
  const zoom = Math.log2((40075 * cosLat) / (512 * kmPerPx));
  // Centred on the footprint, nudged away from the viewer so the hour standing on it sits mid-screen
  const fwd = (y0 + y1) / 2 + 0.25 * heightKm;
  const mid = (x0 + x1) / 2;
  const e = mid * Math.cos(b) + fwd * Math.sin(b);
  const n = -mid * Math.sin(b) + fwd * Math.cos(b);
  return {
    center: [d.center[0] + e / (111.32 * cosLat), d.center[1] + n / 110.57] as [number, number],
    zoom: Math.max(3.1, Math.min(mv.zoom + 0.5, zoom)),
    pitch,
    bearing,
  };
}

/** Where the static block's label goes: on its top ring, at the far side of its middle as the
 * view's camera sees it (a 3,000 km reentry track leaves no room at either end) */
export function staticLabelAt(sim: SimulationResponse, d: SpaceTimeData): Pos | null {
  const top = d.gridRings[d.gridRings.length - 1];
  if (!top || top.length === 0) return null;
  const b = (spaceTimeBearing(sim) * Math.PI) / 180;
  const cosLat = Math.cos((d.center[1] * Math.PI) / 180);
  const frame = (p: Pos) => {
    const e = (p[0] - d.center[0]) * cosLat;
    const n = p[1] - d.center[1];
    return { x: e * Math.cos(b) - n * Math.sin(b), y: e * Math.sin(b) + n * Math.cos(b) };
  };
  const xs = top.map((p) => frame(p).x);
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const mid = (lo + hi) / 2;
  const band = Math.max(0.2 * (hi - lo), 1e-6);
  let best: Pos | null = null;
  let bestY = -Infinity;
  for (const p of top) {
    const f = frame(p);
    if (Math.abs(f.x - mid) <= band && f.y > bestY) [best, bestY] = [p, f.y];
  }
  return best;
}

/** The now plane: a sheet across the extent at time t */
export function nowPlane(d: SpaceTimeData, t: number): Pos[] {
  const [a, b, c, e] = d.bbox;
  const px = (c - a) * 0.12 + 0.15;
  const py = (e - b) * 0.12 + 0.15;
  const zz = Math.max(0, Math.min(60, t)) * d.zPerMin;
  return [
    [a - px, b - py, zz],
    [c + px, b - py, zz],
    [c + px, e + py, zz],
    [a - px, e + py, zz],
    [a - px, b - py, zz],
  ];
}

/** Band colours, lowest to highest: the same ramp as the map and the charts (bandColors.ts) */
export const BAND_RGB: [number, number, number][] = [...BAND_ORDER].reverse().map(bandRgb);
