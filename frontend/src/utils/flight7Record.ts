// What the FAA actually closed for Starship Flight 7 (16 Jan 2025), set against the replay's plan
// (the Flight 7 tab, backend scenarios.py).
//
// The zones are ProPublica's map data for "We're Too Close to the Debris" (Heather Vogell and Agnel
// Philip, graphics by Lucas Waldron, 8 Jan 2026), the layer its map labels "FAA's Debris Zone"
// (january_restricted.geojson). Their corners fall on whole arc-minutes, as in FAA documents. The
// article: a ribbon "roughly from the Bahamas to just east of St. Martin" covering all of Turks and
// Caicos, and "a triangular zone south of Key West". Controllers warned pilots at 5:49 p.m. EST, about
// a minute after the flight termination; the aircraft inside cleared within 15 minutes, and the zone
// stayed active another 71: "closed for 86 minutes".

import type { SimulationResponse } from "../types";

export const RECORD_SOURCE = {
  title: "ProPublica, 8 Jan 2026",
  url: "https://www.propublica.org/article/spacex-faa-launch-airlines-safety-explosions-florida-caribbean",
};

export interface FaaZone {
  id: string;
  label: string;
  /** [lon, lat], closed ring */
  polygon: [number, number][];
}

export const FAA_ZONES: FaaZone[] = [
  {
    id: "ribbon",
    label: "Bahamas to east of St. Martin",
    polygon: [
      [-76.916667, 23.25],
      [-69.866667, 21.416667],
      [-61.666667, 18.9],
      [-61.5, 18],
      [-62, 18],
      [-62.1, 17.916667],
      [-75.083333, 21.9],
      [-75.166667, 22],
      [-76.916667, 23.25],
    ],
  },
  {
    id: "key-west",
    label: "South of Key West",
    polygon: [
      [-82.933333, 24.783333],
      [-79.85, 24],
      [-83.866667, 24],
      [-82.933333, 24.783333],
    ],
  },
];

/** How long the zones stayed closed (min) */
export const FAA_CLOSED_MIN = 86;

/** The app's closures are counted surface to FL450 (backend traffic.py), so the FAA's are too */
const FL450_KM = 13.716;
const R_KM = 6371.0088;

/** Area of a lon/lat ring on the sphere (km²) */
export function ringAreaKm2(ring: [number, number][]): number {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [l1, p1] = ring[i];
    const [l2, p2] = ring[(i + 1) % ring.length];
    s += ((l2 - l1) * Math.PI) / 180 * (2 + Math.sin((p1 * Math.PI) / 180) + Math.sin((p2 * Math.PI) / 180));
  }
  return Math.abs((s * R_KM * R_KM) / 2);
}

export function inRing(lon: number, lat: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export interface RecordComparison {
  faaAreaKm2: number;
  /** Airspace closed, as area x hours at every level to FL450 (km²·h) */
  faaKm2h: number;
  staticKm2h: number;
  daosKm2h: number;
  /** Share of the replay's touchdowns inside the FAA's zones (null: no footprint) */
  touchdownsInside: number | null;
  touchdowns: number;
}

const cache = new WeakMap<SimulationResponse, RecordComparison>();

export function recordComparison(sim: SimulationResponse): RecordComparison {
  const hit = cache.get(sim);
  if (hit) return hit;
  const faaAreaKm2 = FAA_ZONES.reduce((a, z) => a + ringAreaKm2(z.polygon), 0);
  const impacts = sim.debris_footprint?.impacts ?? [];
  const inside = impacts.filter(([lon, lat]) => FAA_ZONES.some((z) => inRing(lon, lat, z.polygon))).length;
  const out: RecordComparison = {
    faaAreaKm2,
    faaKm2h: (faaAreaKm2 * FAA_CLOSED_MIN) / 60,
    staticKm2h: sim.economics.volume_hours_static / FL450_KM,
    daosKm2h: sim.economics.volume_hours_daos / FL450_KM,
    touchdownsInside: impacts.length > 0 ? inside / impacts.length : null,
    touchdowns: impacts.length,
  };
  cache.set(sim, out);
  return out;
}

/** The camera that takes in both zones and the replay's closures */
export function recordCamera(view: { width: number; height: number }) {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const z of FAA_ZONES)
    for (const [lon, lat] of z.polygon) {
      minLon = Math.min(minLon, lon);
      maxLon = Math.max(maxLon, lon);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    }
  const lat = (minLat + maxLat) / 2;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const widthKm = (maxLon - minLon) * 111.32 * cosLat;
  const heightKm = (maxLat - minLat) * 110.57;
  // Room below the comparison card (~250 px) and above the legend
  const usableH = Math.max(240, view.height - 340);
  const kmPerPx = Math.max((widthKm * 1.2) / Math.max(320, view.width), (heightKm * 1.6) / usableH);
  // The zones sit mid-way down that room: the camera centres north of them
  const north = (110 * kmPerPx) / 110.57;
  return {
    center: [(minLon + maxLon) / 2, lat + north] as [number, number],
    // Above the globe switch (zoom 3.7)
    zoom: Math.max(4.3, Math.log2((40075 * cosLat) / (512 * kmPerPx))),
    pitch: 30,
    bearing: 0,
  };
}
