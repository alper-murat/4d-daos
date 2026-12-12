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
 * The ground where the sun is below the horizon: sunset (zenith 90.833, with refraction and
 * the sun's radius), then civil, nautical and astronomical twilight (96, 102, 108). Each is a
 * cap around the antisolar point; drawn on top of each other they darken towards full night.
 */
export const NIGHT_ZENITHS_DEG = [90.833, 96, 102, 108];
/** Opacity of each band: four on top of each other darken full night by 1 - 0.81^4 = 57% */
export const NIGHT_BAND_OPACITY = 0.19;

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
      for (let i = 0; i < 28; i++) {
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

export function nightCapsGeoJSON(utcMs: number): GeoJSON.FeatureCollection<GeoJSON.Polygon> {
  const s = subsolarPoint(utcMs);
  const antiLat = -s.lat;
  const antiLon = wrap180(s.lon + 180);
  return {
    type: "FeatureCollection",
    features: NIGHT_ZENITHS_DEG.map((z) => ({
      type: "Feature",
      properties: { zenith: z },
      geometry: { type: "Polygon", coordinates: [capRing(antiLat, antiLon, 180 - z)] },
    })),
  };
}
