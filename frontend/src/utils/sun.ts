// Where the sun is, which side of the Earth is in night, and what is in the Earth's shadow.
// Positions are Earth-fixed (lon/lat), the frame the globe and the space objects are drawn in.

import { EARTH_RADIUS_KM } from "./spaceOrbits";

const DEG = Math.PI / 180;

function wrap180(lon: number): number {
  const x = (((lon + 180) % 360) + 360) % 360 - 180;
  return x === -180 ? 180 : x;
}

/**
 * The point where the sun is overhead at a UTC time (ms), from the Astronomical Almanac's
 * low-precision solar coordinates and Greenwich mean sidereal time: good to about 0.01 degrees.
 */
export function subsolarPoint(utcMs: number): { lat: number; lon: number } {
  const n = utcMs / 86400000 + 2440587.5 - 2451545.0; // days from J2000
  const meanLon = 280.46 + 0.9856474 * n;
  const g = (357.528 + 0.9856003 * n) * DEG;
  const eclLon = (meanLon + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const obliquity = (23.439 - 0.0000004 * n) * DEG;
  const ra = Math.atan2(Math.cos(obliquity) * Math.sin(eclLon), Math.cos(eclLon));
  const dec = Math.asin(Math.sin(obliquity) * Math.sin(eclLon));
  const gmstDeg = 280.46061837 + 360.98564736629 * n;
  return { lat: dec / DEG, lon: wrap180(ra / DEG - gmstDeg) };
}

export type Vec3 = [number, number, number];

function unit(lon: number, lat: number): Vec3 {
  const la = lat * DEG;
  const lo = lon * DEG;
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
}

/** Unit vector from the Earth's centre to the sun, Earth-fixed */
export function sunDirection(utcMs: number): Vec3 {
  const s = subsolarPoint(utcMs);
  return unit(s.lon, s.lat);
}

/**
 * Is an object at this altitude in the Earth's shadow? The sun is far enough for the shadow
 * to be a cylinder of the Earth's radius behind it (the penumbra is a few seconds of an orbit).
 */
export function inEarthShadow(lon: number, lat: number, altKm: number, sun: Vec3): boolean {
  const r = EARTH_RADIUS_KM + altKm;
  const p = unit(lon, lat);
  const along = r * (p[0] * sun[0] + p[1] * sun[1] + p[2] * sun[2]);
  if (along >= 0) return false;
  return r * r - along * along < EARTH_RADIUS_KM * EARTH_RADIUS_KM;
}

/** Split a path into runs in sunlight and in shadow (points are [lon, lat, altitude]). */
export function splitPathBySunlight(
  path: [number, number, number][],
  sun: Vec3,
  altKmOf: (pt: [number, number, number]) => number
): { path: [number, number, number][]; lit: boolean }[] {
  const runs: { path: [number, number, number][]; lit: boolean }[] = [];
  let cur: [number, number, number][] = [];
  let curLit: boolean | null = null;
  for (const pt of path) {
    const lit = !inEarthShadow(pt[0], pt[1], altKmOf(pt), sun);
    if (curLit !== null && lit !== curLit) {
      // Share the boundary point so the two runs join
      cur.push(pt);
      if (cur.length >= 2) runs.push({ path: cur, lit: curLit });
      cur = [pt];
    } else {
      cur.push(pt);
    }
    curLit = lit;
  }
  if (cur.length >= 2 && curLit !== null) runs.push({ path: cur, lit: curLit });
  return runs;
}

/**
 * Darkness of the ground against the sun's zenith angle: it starts with a low sun (86 degrees),
 * passes sunset (90.8) and civil and nautical twilight, and is full night once the sun is
 * 18 degrees down (astronomical twilight ends at 108). A smoothstep, so there is no visible edge.
 */
export const NIGHT_START_DEG = 86;
export const NIGHT_FULL_DEG = 108;
export const NIGHT_MAX_DARKNESS = 0.6;
const NIGHT_STEP_DEG = 0.5;

export function nightDarkness(zenithDeg: number): number {
  const t = Math.max(0, Math.min(1, (zenithDeg - NIGHT_START_DEG) / (NIGHT_FULL_DEG - NIGHT_START_DEG)));
  return NIGHT_MAX_DARKNESS * t * t * (3 - 2 * t);
}

function capRing(centerLat: number, centerLon: number, radiusDeg: number): [number, number][] {
  const cosR = Math.cos(radiusDeg * DEG);
  const c = unit(centerLon, centerLat);
  const inside = (lat: number, lon: number) => {
    const p = unit(lon, lat);
    return p[0] * c[0] + p[1] * c[1] + p[2] * c[2] > cosR;
  };
  const holdsNorth = 90 - centerLat < radiusDeg;
  const holdsSouth = 90 + centerLat < radiusDeg;

  if (holdsNorth || holdsSouth) {
    // Each meridian leaves a cap around a pole once: find where by bisection, then close over the pole
    const pole = holdsNorth ? 90 : -90;
    const ring: [number, number][] = [];
    for (let lon = -180; lon <= 180; lon += 2) {
      let inLat = pole;
      let outLat = -pole;
      for (let i = 0; i < 22; i++) {
        const mid = (inLat + outLat) / 2;
        if (inside(mid, lon)) inLat = mid;
        else outLat = mid;
      }
      ring.push([lon, (inLat + outLat) / 2]);
    }
    ring.push([180, pole], [-180, pole], ring[0]);
    return ring;
  }

  // A cap clear of both poles: go round it, keeping longitude continuous across 180
  const la1 = centerLat * DEG;
  const lo1 = centerLon * DEG;
  const d = radiusDeg * DEG;
  const ring: [number, number][] = [];
  let prevLon: number | null = null;
  for (let b = 0; b <= 360; b += 2) {
    const br = b * DEG;
    const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(br));
    let lon =
      (lo1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2))) /
      DEG;
    if (prevLon !== null) {
      while (lon - prevLon > 180) lon -= 360;
      while (lon - prevLon < -180) lon += 360;
    }
    prevLon = lon;
    ring.push([lon, la2 / DEG]);
  }
  return ring;
}

/**
 * The night side as caps around the antisolar point, one every half degree of the sun's zenith
 * angle, drawn on top of each other. Each cap's opacity "a" is set so that where k caps overlap,
 * the ground is darkened by exactly nightDarkness() of the k-th cap's zenith: steps of 2% at most.
 */
export function nightCapsGeoJSON(utcMs: number): GeoJSON.FeatureCollection<GeoJSON.Polygon> {
  const s = subsolarPoint(utcMs);
  const antiLat = -s.lat;
  const antiLon = wrap180(s.lon + 180);
  const features: GeoJSON.Feature<GeoJSON.Polygon>[] = [];
  let prevDark = 0;
  for (let z = NIGHT_START_DEG + NIGHT_STEP_DEG; z <= NIGHT_FULL_DEG + 1e-9; z += NIGHT_STEP_DEG) {
    const dark = nightDarkness(z);
    const a = 1 - (1 - dark) / (1 - prevDark);
    prevDark = dark;
    features.push({
      type: "Feature",
      properties: { zenith: z, a },
      geometry: { type: "Polygon", coordinates: [capRing(antiLat, antiLon, 180 - z)] },
    });
  }
  return { type: "FeatureCollection", features };
}
