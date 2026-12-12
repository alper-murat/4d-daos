// The tracking sensors on the map: a telemetry station and a range radar on the ground and an
// infrared satellite in geostationary orbit, each linked to what it tracks (the vehicle while
// it climbs, then the debris cloud). A sensor switched off in Controls loses its link and
// reads NO TRACK; the plan, re-run without it, widens its volumes (backend/app/sensors.py).
// The sites are representative, placed for the picture: the fusion uses each sensor's
// accuracy, not where it is.

import type { ScenarioId, SensorLocks, SimulationResponse } from "../types";

type Pos = [number, number, number];
type Rgba = [number, number, number, number];
export type SensorKey = keyof SensorLocks;

export const SENSOR_INFO: Record<SensorKey, { name: string; label: string; sigmaKm: number; what: string }> = {
  // 1-sigma breakup-position error of each source, as fused in backend/app/sensors.py
  operator_telemetry: { name: "Telemetry", label: "TELEMETRY", sigmaKm: 1.5, what: "Vehicle GNSS/INS downlink" },
  primary_radar: { name: "Range radar", label: "RANGE RADAR", sigmaKm: 2.0, what: "Skin track of the vehicle and its debris" },
  space_ir: { name: "Space IR", label: "SPACE IR", sigmaKm: 2.5, what: "Infrared detection of the breakup flash" },
};

/** Ground sites [lon, lat] for the built-in scenarios (representative, not real facilities) */
const SITES: Partial<Record<ScenarioId, Record<"operator_telemetry" | "primary_radar", [number, number]>>> = {
  // Up-track on Great Exuma; south of the breakup on Great Inagua
  caribbean_breakup: { operator_telemetry: [-75.76, 23.53], primary_radar: [-73.64, 20.98] },
  // The same sites: the Flight 7 replay breaks up some 50 km from the Caribbean scenario
  starship_flight7: { operator_telemetry: [-75.76, 23.53], primary_radar: [-73.64, 20.98] },
  // Up-track at the Dry Tortugas; Key West, across the Straits from the breakup
  starship_flight8: { operator_telemetry: [-82.87, 24.63], primary_radar: [-81.78, 24.56] },
  // North in Navarre; south-east in La Mancha (both in view beside the Controls panel)
  iberian_reentry: { operator_telemetry: [-1.65, 42.8], primary_radar: [-1.86, 38.95] },
  // Up the coast from the Cape; across the water on Grand Bahama
  cape_canaveral_abort: { operator_telemetry: [-80.98, 29.04], primary_radar: [-78.45, 26.64] },
};

const KM_PER_DEG = 111.32;

/** Offset a lon/lat by km east and north */
function offsetKm(lon: number, lat: number, eastKm: number, northKm: number): [number, number] {
  return [lon + eastKm / (KM_PER_DEG * Math.cos((lat * Math.PI) / 180)), lat + northKm / KM_PER_DEG];
}

function groundSites(sim: SimulationResponse): Record<"operator_telemetry" | "primary_radar", [number, number]> {
  const s = sim.scenario;
  const fixed = SITES[s.scenario_id];
  if (fixed) return fixed;
  // A dropped pin or a tracked object: telemetry up-track, the radar off to the side
  const h = (s.heading_deg * Math.PI) / 180;
  const along = [Math.sin(h), Math.cos(h)];
  const right = [Math.cos(h), -Math.sin(h)];
  const at = (a: number, r: number) =>
    offsetKm(s.breakup_lon, s.breakup_lat, along[0] * a + right[0] * r, along[1] * a + right[1] * r);
  return { operator_telemetry: at(-260, -40), primary_radar: at(-60, 180) };
}

/** Azimuth and elevation (degrees) of a geostationary satellite at satLon from lon/lat */
function lookAngles(lon: number, lat: number, satLon: number): { az: number; el: number } {
  const R = 6371;
  const G = 42164;
  const f = (lat * Math.PI) / 180;
  const l = (lon * Math.PI) / 180;
  const ls = (satLon * Math.PI) / 180;
  const o = [R * Math.cos(f) * Math.cos(l), R * Math.cos(f) * Math.sin(l), R * Math.sin(f)];
  const d = [G * Math.cos(ls) - o[0], G * Math.sin(ls) - o[1], -o[2]];
  const e = -Math.sin(l) * d[0] + Math.cos(l) * d[1];
  const n = -Math.sin(f) * Math.cos(l) * d[0] - Math.sin(f) * Math.sin(l) * d[1] + Math.cos(f) * d[2];
  const u = Math.cos(f) * Math.cos(l) * d[0] + Math.cos(f) * Math.sin(l) * d[1] + Math.sin(f) * d[2];
  return { az: (Math.atan2(e, n) * 180) / Math.PI, el: (Math.atan2(u, Math.hypot(e, n)) * 180) / Math.PI };
}

/** Where the debris cloud is at each frame: the mean of its airborne pieces */
const centroidCache = new WeakMap<SimulationResponse, { t: number; lon: number; lat: number; altM: number }[]>();
function cloudCentroids(sim: SimulationResponse) {
  let c = centroidCache.get(sim);
  if (c) return c;
  c = [];
  for (const f of sim.debris_frames) {
    if (f.points.length === 0) continue;
    let lon = 0;
    let lat = 0;
    let alt = 0;
    for (const p of f.points) {
      lon += p[0];
      lat += p[1];
      alt += p[2];
    }
    const n = f.points.length;
    c.push({ t: f.time_min, lon: lon / n, lat: lat / n, altM: alt / n });
  }
  c.sort((a, b) => a.t - b.t);
  centroidCache.set(sim, c);
  return c;
}

/** The debris cloud's centre at t, or null before it exists or once it is down */
function cloudAt(sim: SimulationResponse, t: number): { lon: number; lat: number; altM: number } | null {
  const c = cloudCentroids(sim);
  if (c.length === 0 || t < c[0].t || t > c[c.length - 1].t) return null;
  let i = 0;
  while (i < c.length - 2 && c[i + 1].t < t) i++;
  const a = c[i];
  const b = c[Math.min(i + 1, c.length - 1)];
  const k = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
  return { lon: a.lon + (b.lon - a.lon) * k, lat: a.lat + (b.lat - a.lat) * k, altM: a.altM + (b.altM - a.altM) * k };
}

export interface SensorSite {
  key: SensorKey;
  position: Pos;
  locked: boolean;
  text: string;
}

export interface SensorPath {
  path: Pos[];
  color: Rgba;
  width: number;
}

export interface SensorFan {
  polygon: [number, number][];
  color: Rgba;
}

export interface SensorFrame {
  sites: SensorSite[];
  /** Glow under the links (additive) and the links themselves */
  glow: SensorPath[];
  links: SensorPath[];
  fans: SensorFan[];
  /** The Space IR label sits beside its beam, to the left so the beam leads off-screen past it */
  labels: { position: Pos; text: string; locked: boolean; left: boolean }[];
}

const LOCK: [number, number, number] = [45, 212, 191];
const LOCK_CORE: [number, number, number] = [153, 246, 228];
const LOST: [number, number, number] = [248, 113, 113];

const lerp = (a: Pos, b: Pos, k: number): Pos => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/** A dashed line from a to b: n dashes, duty the lit share of each, phase moving them toward b */
function dashes(a: Pos, b: Pos, n: number, duty: number, phase: number): Pos[][] {
  const out: Pos[][] = [];
  const p = ((phase % 1) + 1) % 1;
  for (let i = -1; i < n; i++) {
    const s0 = Math.max(0, (i + p) / n);
    const s1 = Math.min(1, (i + p + duty) / n);
    if (s1 > s0) out.push([lerp(a, b, s0), lerp(a, b, s1)]);
  }
  return out;
}

/**
 * The sensors at time t (minutes; while the climb plays, the vehicle's head is the target).
 * The links light up as the breakup is seen and settle once the cloud is tracked.
 */
export function sensorFrame(
  sim: SimulationResponse,
  locks: SensorLocks,
  t: number,
  vs: number,
  climbHead: Pos | null
): SensorFrame {
  const frame: SensorFrame = { sites: [], glow: [], links: [], fans: [], labels: [] };
  const ground = groundSites(sim);

  // What the sensors are looking at, at drawn height
  let target: Pos | null = climbHead;
  let since = 0; // minutes since the debris cloud formed
  if (!target) {
    const c = cloudAt(sim, t);
    if (c) {
      target = [c.lon, c.lat, c.altM * vs];
      since = t - cloudCentroids(sim)[0].t;
    }
  }
  // Bright as the breakup is seen, settling to a steady track over the next few minutes
  const strength = climbHead ? 0.85 : 1 - 0.45 * Math.max(0, Math.min(1, (since - 2) / 6));
  const phase = t * 6;

  for (const key of ["operator_telemetry", "primary_radar"] as const) {
    const [lon, lat] = ground[key];
    const locked = locks[key];
    const info = SENSOR_INFO[key];
    frame.sites.push({ key, position: [lon, lat, 0], locked, text: locked ? info.label : `${info.label}  NO TRACK` });
    if (!target) continue;
    const site: Pos = [lon, lat, 0];
    if (!locked) {
      // The lost link: a faint broken line
      for (const d of dashes(site, target, 14, 0.35, 0)) frame.links.push({ path: d, color: [...LOST, 70], width: 1.2 });
      continue;
    }
    if (key === "operator_telemetry") {
      // The downlink: dashes streaming from the vehicle to the station
      frame.glow.push({ path: [target, site], color: [...LOCK, 40 * strength], width: 6 });
      for (const d of dashes(target, site, 16, 0.5, phase)) frame.links.push({ path: d, color: [...LOCK_CORE, 230 * strength], width: 1.8 });
    } else {
      // The radar: a solid track line and its beam fanned out on the ground toward the target
      frame.glow.push({ path: [site, target], color: [...LOCK, 46 * strength], width: 6 });
      frame.links.push({ path: [site, target], color: [...LOCK_CORE, 220 * strength], width: 1.4 });
      const dE = (target[0] - lon) * KM_PER_DEG * Math.cos((lat * Math.PI) / 180);
      const dN = (target[1] - lat) * KM_PER_DEG;
      const dist = Math.hypot(dE, dN);
      if (dist > 5) {
        const az = Math.atan2(dE, dN);
        const half = (7 * Math.PI) / 180;
        const r = dist * 1.12;
        const poly: [number, number][] = [[lon, lat]];
        for (let i = 0; i <= 12; i++) {
          const a = az - half + (2 * half * i) / 12;
          poly.push(offsetKm(lon, lat, r * Math.sin(a), r * Math.cos(a)));
        }
        poly.push([lon, lat]);
        frame.fans.push({ polygon: poly, color: [...LOCK, 30 * strength] });
      }
    }
  }

  // Space IR: a beam down from the geostationary satellite nearest in longitude
  const ir = SENSOR_INFO.space_ir;
  const irLocked = locks.space_ir;
  if (target) {
    const satLon = Math.round(sim.scenario.breakup_lon / 10) * 10;
    const { az, el } = lookAngles(target[0], target[1], satLon);
    // Drawn 520 km long at its true elevation, without the height exaggeration: from the sky
    const L = 520;
    const azR = (az * Math.PI) / 180;
    const elR = (Math.max(15, el) * Math.PI) / 180;
    const [tLon, tLat] = offsetKm(target[0], target[1], L * Math.cos(elR) * Math.sin(azR), L * Math.cos(elR) * Math.cos(azR));
    const top: Pos = [tLon, tLat, target[2] + L * 1000 * Math.sin(elR)];
    const sat = `GEO ${Math.abs(satLon)}${satLon < 0 ? "W" : satLon > 0 ? "E" : ""}`;
    if (irLocked) {
      frame.glow.push({ path: [top, target], color: [...LOCK, 34 * strength], width: 12 });
      frame.links.push({ path: [top, target], color: [...LOCK_CORE, 200 * strength], width: 1.4 });
    } else {
      for (const d of dashes(top, target, 12, 0.35, 0)) frame.links.push({ path: d, color: [...LOST, 70], width: 1.2 });
    }
    frame.labels.push({
      position: lerp(target, top, 0.4),
      text: irLocked ? `${ir.label}  ${sat}` : `${ir.label}  NO TRACK`,
      locked: irLocked,
      left: true,
    });
  }
  return frame;
}
