import type { ConjunctionAlert, SpaceObjectApiRecord } from "../types";

export const EARTH_RADIUS_KM = 6371.0;
export const ORBIT_VISUAL_EXAGGERATION = 2.2;

export type SpaceAssetKind = "station" | "satellite" | "constellation" | "debris";

export interface SpaceObject {
  id: string;
  noradId?: number;
  name: string;
  kind: SpaceAssetKind;
  altKm: number;
  inclinationDeg: number;
  raanDeg: number;
  phase0Deg: number;
  periodMin: number;
  velocityKmS: number;
  operator: string;
  riskNote: string;
  showOrbitRing?: boolean;
}

export function mapApiSpaceObjects(records: SpaceObjectApiRecord[]): SpaceObject[] {
  return records.map((r) => ({
    id: r.id,
    noradId: r.norad_id,
    name: r.name,
    kind: r.kind,
    altKm: r.alt_km,
    inclinationDeg: r.inclination_deg,
    raanDeg: r.raan_deg,
    phase0Deg: r.phase0_deg,
    periodMin: r.period_min,
    velocityKmS: r.velocity_kms,
    operator: r.operator,
    riskNote: r.risk_note,
    showOrbitRing: r.show_orbit_ring,
  }));
}

export interface PropagatedSpaceObject {
  obj: SpaceObject;
  lon: number;
  lat: number;
  altMetersVisual: number;
  speedKmS: number;
  headingDeg: number;
}

export interface OrbitRingPath {
  id: string;
  name: string;
  kind: SpaceAssetKind;
  path: [number, number, number][];
}

export interface SpaceTrailSegment {
  id: string;
  kind: SpaceAssetKind;
  path: [number, number, number][];
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_ROT_DEG_PER_MIN = 0.250684;

function wrapLon180(lon: number): number {
  let x = ((lon + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
}

function buildCatalog(): SpaceObject[] {
  const items: SpaceObject[] = [
    {
      id: "ISS",
      name: "ISS (ZARYA)",
      kind: "station",
      altKm: 420,
      inclinationDeg: 51.6,
      raanDeg: -68,
      phase0Deg: 28,
      periodMin: 92.9,
      velocityKmS: 7.66,
      operator: "NASA / ESA / JAXA / CSA",
      riskNote: "Crewed LEO station · Active PDAM debris avoidance corridor",
      showOrbitRing: true,
    },
    {
      id: "CSS",
      name: "TIANGONG (CSS)",
      kind: "station",
      altKm: 390,
      inclinationDeg: 41.5,
      raanDeg: 52,
      phase0Deg: 142,
      periodMin: 92.3,
      velocityKmS: 7.68,
      operator: "CMSA",
      riskNote: "Crewed orbital station · 390 km pressurized research module",
      showOrbitRing: true,
    },
    {
      id: "HST",
      name: "HUBBLE (HST)",
      kind: "satellite",
      altKm: 535,
      inclinationDeg: 28.5,
      raanDeg: -118,
      phase0Deg: 74,
      periodMin: 95.3,
      velocityKmS: 7.59,
      operator: "NASA / ESA",
      riskNote: "Space telescope · Optical observatory in low-inclination LEO",
      showOrbitRing: true,
    },
    {
      id: "S2A",
      name: "SENTINEL-2A",
      kind: "satellite",
      altKm: 786,
      inclinationDeg: 98.6,
      raanDeg: -14,
      phase0Deg: 210,
      periodMin: 100.6,
      velocityKmS: 7.45,
      operator: "ESA / EU SST",
      riskNote: "Sun-synchronous EO payload · Screened against polar debris flux",
      showOrbitRing: true,
    },
    {
      id: "NOAA20",
      name: "NOAA-20",
      kind: "satellite",
      altKm: 824,
      inclinationDeg: 98.7,
      raanDeg: 84,
      phase0Deg: 118,
      periodMin: 101.4,
      velocityKmS: 7.43,
      operator: "NOAA",
      riskNote: "Polar weather satellite · Upper-air wind telemetry feed",
      showOrbitRing: false,
    },
    {
      id: "TERRA",
      name: "TERRA-EOS",
      kind: "satellite",
      altKm: 705,
      inclinationDeg: 98.2,
      raanDeg: -145,
      phase0Deg: 315,
      periodMin: 98.9,
      velocityKmS: 7.5,
      operator: "NASA",
      riskNote: "Earth observation flagship · Sun-synchronous 705 km shell",
      showOrbitRing: false,
    },
  ];

  // 48-satellite LEO mega-constellation across 4 orbital planes (550 km, 53.0 deg)
  for (let plane = 0; plane < 4; plane++) {
    const raan = -135 + plane * 90;
    for (let slot = 0; slot < 12; slot++) {
      items.push({
        id: `STAR-P${plane + 1}-${slot + 1}`,
        name: `LEO-SAT P${plane + 1}-${String(slot + 1).padStart(2, "0")}`,
        kind: "constellation",
        altKm: 550,
        inclinationDeg: 53.0,
        raanDeg: raan,
        phase0Deg: (slot * 30 + plane * 11) % 360,
        periodMin: 95.6,
        velocityKmS: 7.58,
        operator: "Commercial LEO Mesh",
        riskNote: "Operational broadband shell · Autonomous CA maneuvering enabled",
        showOrbitRing: slot === 0,
      });
    }
  }

  // 36 tracked orbital debris fragments across 3 high-density shells
  const debrisShells = [
    { label: "COSMOS-1408 DEB", altKm: 495, incl: 82.5, raanBase: -55, period: 94.5, vel: 7.62 },
    { label: "FENGYUN-1C DEB", altKm: 850, incl: 98.9, raanBase: 32, period: 101.9, vel: 7.42 },
    { label: "SL-16 R/B DEB", altKm: 635, incl: 74.0, raanBase: 128, period: 97.4, vel: 7.54 },
  ];
  for (let sIdx = 0; sIdx < debrisShells.length; sIdx++) {
    const shell = debrisShells[sIdx];
    for (let k = 0; k < 12; k++) {
      const altJitter = ((k * 17) % 29) - 14;
      items.push({
        id: `DEB-${sIdx + 1}-${k + 1}`,
        name: `${shell.label}-${String(k + 101)}`,
        kind: "debris",
        altKm: shell.altKm + altJitter,
        inclinationDeg: shell.incl,
        raanDeg: wrapLon180(shell.raanBase + (k % 3) * 18),
        phase0Deg: (k * 30 + sIdx * 23) % 360,
        periodMin: shell.period,
        velocityKmS: shell.vel,
        operator: "Tracked Uncontrolled Fragment",
        riskNote: "High-energy LEO conjunction fragment · Monitored by 4D-DAOS Space Screen",
        showOrbitRing: k === 0 && sIdx < 2,
      });
    }
  }

  return items;
}

export const SPACE_CATALOG: SpaceObject[] = buildCatalog();

function orbitPositionAtAnomaly(
  inclinationDeg: number,
  raanDeg: number,
  uDeg: number,
  altKm: number,
  earthRotDeg: number
): [number, number, number] {
  const incRad = inclinationDeg * DEG2RAD;
  const uRad = uDeg * DEG2RAD;
  const latRad = Math.asin(Math.max(-1, Math.min(1, Math.sin(incRad) * Math.sin(uRad))));
  const lonOrbitRad = Math.atan2(Math.cos(incRad) * Math.sin(uRad), Math.cos(uRad));
  const lonDeg = wrapLon180(raanDeg + lonOrbitRad * RAD2DEG - earthRotDeg);
  const latDeg = latRad * RAD2DEG;
  const altMetersVisual = altKm * 1000 * ORBIT_VISUAL_EXAGGERATION;
  return [lonDeg, latDeg, altMetersVisual];
}

export function propagateSpaceObject(
  obj: SpaceObject,
  simTimeMin: number
): PropagatedSpaceObject {
  const uDeg = obj.phase0Deg + (simTimeMin / obj.periodMin) * 360;
  const earthRotDeg = simTimeMin * EARTH_ROT_DEG_PER_MIN;
  const [lon, lat, altMetersVisual] = orbitPositionAtAnomaly(
    obj.inclinationDeg,
    obj.raanDeg,
    uDeg,
    obj.altKm,
    earthRotDeg
  );
  const dtStepMin = (0.5 / 360) * obj.periodMin;
  const [lonNext, latNext] = orbitPositionAtAnomaly(
    obj.inclinationDeg,
    obj.raanDeg,
    uDeg + 0.5,
    obj.altKm,
    (simTimeMin + dtStepMin) * EARTH_ROT_DEG_PER_MIN
  );
  let dLon = lonNext - lon;
  if (dLon > 180) dLon -= 360;
  if (dLon < -180) dLon += 360;
  const dLat = latNext - lat;
  const headingDeg =
    ((Math.atan2(dLon * Math.cos(lat * DEG2RAD), dLat) * RAD2DEG) + 360) % 360;

  return {
    obj,
    lon,
    lat,
    altMetersVisual,
    speedKmS: obj.velocityKmS,
    headingDeg,
  };
}

export type GlobeVisibilityFn = (lon: number, lat: number, altMetersVisual: number) => boolean;

/**
 * Analytic ray-sphere occlusion tester for Deck.gl GlobeView (interleaved: false).
 * Prevents points/rings on the far hemisphere of Earth from bleeding through Earth's disk,
 * while keeping LEO orbital objects above Earth's limb visible in deep space.
 */
export function createGlobeVisibilityTester(
  camLon: number,
  camLat: number,
  zoom: number,
  viewportHeight: number
): GlobeVisibilityFn {
  const cLatRad = camLat * DEG2RAD;
  const cLonRad = camLon * DEG2RAD;
  const clampedLat = Math.max(-85.051129, Math.min(85.051129, camLat));
  const zoomAdjust = Math.log2(1 / Math.cos(clampedLat * DEG2RAD));
  const scale = Math.pow(2, zoom - zoomAdjust);
  const h = Math.max(240, viewportHeight || 800);
  const rCam = Math.max(1.06, (1.5 * h) / (256 * scale));

  const cx = rCam * Math.cos(cLatRad) * Math.cos(cLonRad);
  const cy = rCam * Math.cos(cLatRad) * Math.sin(cLonRad);
  const cz = rCam * Math.sin(cLatRad);

  const occludeR2 = 0.992 * 0.992;
  const earthM = EARTH_RADIUS_KM * 1000;

  return (lon: number, lat: number, altMetersVisual: number): boolean => {
    const pLat = lat * DEG2RAD;
    const pLon = lon * DEG2RAD;
    const rP = 1 + Math.max(0, altMetersVisual) / earthM;
    const px = rP * Math.cos(pLat) * Math.cos(pLon);
    const py = rP * Math.cos(pLat) * Math.sin(pLon);
    const pz = rP * Math.sin(pLat);

    const dx = px - cx;
    const dy = py - cy;
    const dz = pz - cz;
    const dd = dx * dx + dy * dy + dz * dz;
    if (dd < 1e-9) return true;

    const cDotD = cx * dx + cy * dy + cz * dz;
    const t = Math.max(0, Math.min(1, -cDotD / dd));
    const xx = cx + t * dx;
    const xy = cy + t * dy;
    const xz = cz + t * dz;
    return xx * xx + xy * xy + xz * xz >= occludeR2;
  };
}

export function buildOrbitRingSegments(
  obj: SpaceObject,
  simTimeMin: number,
  isVisibleFn?: GlobeVisibilityFn | null
): OrbitRingPath[] {
  const earthRotDeg = simTimeMin * EARTH_ROT_DEG_PER_MIN;
  const segments: OrbitRingPath[] = [];
  let current: [number, number, number][] = [];
  let prevLon: number | null = null;
  let segIdx = 0;

  for (let step = 0; step <= 120; step++) {
    const uDeg = step * 3;
    const pt = orbitPositionAtAnomaly(
      obj.inclinationDeg,
      obj.raanDeg,
      uDeg,
      obj.altKm,
      earthRotDeg
    );
    const visible = isVisibleFn ? isVisibleFn(pt[0], pt[1], pt[2]) : true;
    const datelineJump = prevLon !== null && Math.abs(pt[0] - prevLon) > 170;

    if (!visible) {
      if (current.length >= 2) {
        segments.push({
          id: `${obj.id}-ring-${segIdx++}`,
          name: obj.name,
          kind: obj.kind,
          path: current,
        });
      }
      current = [];
      prevLon = null;
      continue;
    }

    if (datelineJump && current.length >= 2) {
      segments.push({
        id: `${obj.id}-ring-${segIdx++}`,
        name: obj.name,
        kind: obj.kind,
        path: current,
      });
      current = [];
    }

    current.push(pt);
    prevLon = pt[0];
  }

  if (current.length >= 2) {
    segments.push({
      id: `${obj.id}-ring-${segIdx++}`,
      name: obj.name,
      kind: obj.kind,
      path: current,
    });
  }
  return segments;
}

export function buildSpaceMotionTrail(
  obj: SpaceObject,
  simTimeMin: number,
  trailDeg: number,
  isVisibleFn?: GlobeVisibilityFn | null
): SpaceTrailSegment[] {
  const uNow = obj.phase0Deg + (simTimeMin / obj.periodMin) * 360;
  const earthRotNow = simTimeMin * EARTH_ROT_DEG_PER_MIN;
  const samples = 9;
  const segments: SpaceTrailSegment[] = [];
  let current: [number, number, number][] = [];
  let prevLon: number | null = null;
  let segIdx = 0;

  for (let i = 0; i <= samples; i++) {
    const uDeg = uNow - trailDeg * (1 - i / samples);
    const pt = orbitPositionAtAnomaly(
      obj.inclinationDeg,
      obj.raanDeg,
      uDeg,
      obj.altKm,
      earthRotNow
    );
    const visible = isVisibleFn ? isVisibleFn(pt[0], pt[1], pt[2]) : true;
    const datelineJump = prevLon !== null && Math.abs(pt[0] - prevLon) > 170;

    if (!visible) {
      if (current.length >= 2) {
        segments.push({
          id: `${obj.id}-trail-${segIdx++}`,
          kind: obj.kind,
          path: current,
        });
      }
      current = [];
      prevLon = null;
      continue;
    }

    if (datelineJump && current.length >= 2) {
      segments.push({
        id: `${obj.id}-trail-${segIdx++}`,
        kind: obj.kind,
        path: current,
      });
      current = [];
    }

    current.push(pt);
    prevLon = pt[0];
  }

  if (current.length >= 2) {
    segments.push({
      id: `${obj.id}-trail-${segIdx++}`,
      kind: obj.kind,
      path: current,
    });
  }
  return segments;
}

/**
 * Builds a smooth 48-point ascending/re-entry trajectory arc connecting
 * surface / aviation breakup airspace (0 -> 68 km) past the Kármán Line (100 km) into LEO (420 km).
 */
export function buildLaunchToOrbitArc(
  breakupLat: number,
  breakupLon: number,
  headingDeg: number
): [number, number, number][] {
  const pts: [number, number, number][] = [];
  const steps = 47;
  const hdgRad = headingDeg * DEG2RAD;
  const totalArcDeg = 18.0; // ~2,000 km downrange corridor into LEO
  const lat0 = breakupLat * DEG2RAD;
  const lon0 = breakupLon * DEG2RAD;

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // Center t=0.22 around breakup point, back-projecting launch/uplink toward downrange orbit
    const angularDist = (t - 0.18) * totalArcDeg * DEG2RAD;

    const sinLat =
      Math.sin(lat0) * Math.cos(angularDist) +
      Math.cos(lat0) * Math.sin(angularDist) * Math.cos(hdgRad);
    const latRad = Math.asin(Math.max(-1, Math.min(1, sinLat)));
    const y = Math.sin(hdgRad) * Math.sin(angularDist) * Math.cos(lat0);
    const x = Math.cos(angularDist) - Math.sin(lat0) * Math.sin(latRad);
    const lonRad = lon0 + Math.atan2(y, x);

    // Smooth climb profile from 0 km through 68 km breakup -> 100 km Karman -> 420 km LEO
    const altKm = 420 * Math.pow(t, 1.45);
    const altMetersVisual = altKm * 1000 * ORBIT_VISUAL_EXAGGERATION;
    pts.push([wrapLon180(lonRad * RAD2DEG), latRad * RAD2DEG, altMetersVisual]);
  }
  return pts;
}

/**
 * Generates a closed ground-surface sensor swath circle at z=0
 * adjusted for cosine(latitude) longitude compression.
 */
export function buildGroundSwathCircle(
  lon: number,
  lat: number,
  radiusDeg: number,
  segments = 28
): [number, number, number][] {
  const pts: [number, number, number][] = [];
  const cosLat = Math.max(0.25, Math.cos(lat * DEG2RAD));
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const pLon = wrapLon180(lon + (Math.cos(a) * radiusDeg) / cosLat);
    const pLat = Math.max(-85, Math.min(85, lat + Math.sin(a) * radiusDeg));
    pts.push([pLon, pLat, 0]);
  }
  return pts;
}

function toPhysicalVecKm(lon: number, lat: number, altKm: number): [number, number, number] {
  const r = EARTH_RADIUS_KM + altKm;
  const latR = lat * DEG2RAD;
  const lonR = lon * DEG2RAD;
  return [
    r * Math.cos(latR) * Math.cos(lonR),
    r * Math.cos(latR) * Math.sin(lonR),
    r * Math.sin(latR),
  ];
}

/**
 * Screens all propagated LEO spacecraft & debris against the active launch/re-entry
 * orbital corridor using physical 3D ECEF miss distances (removing visual exaggeration).
 */
export function screenOrbitalConjunctions(
  propagated: PropagatedSpaceObject[],
  reentryArc: [number, number, number][]
): ConjunctionAlert | null {
  if (!propagated.length || !reentryArc.length) return null;

  // Focus on upper-atmosphere & LEO corridor segments (> 80 km real alt)
  const upperArc = reentryArc.filter(
    (pt) => pt[2] / (1000 * ORBIT_VISUAL_EXAGGERATION) >= 80
  );
  const arcPts = upperArc.length > 0 ? upperArc : reentryArc;
  const arcVecs = arcPts.map((pt) =>
    toPhysicalVecKm(pt[0], pt[1], pt[2] / (1000 * ORBIT_VISUAL_EXAGGERATION))
  );

  let bestDistKm = Infinity;
  let bestObj: PropagatedSpaceObject | null = null;
  let bestArcPos: [number, number, number] = arcPts[arcPts.length - 1];

  for (const s of propagated) {
    const sv = toPhysicalVecKm(s.lon, s.lat, s.obj.altKm);
    for (let i = 0; i < arcVecs.length; i++) {
      const av = arcVecs[i];
      const d = Math.hypot(sv[0] - av[0], sv[1] - av[1], sv[2] - av[2]);
      if (d < bestDistKm) {
        bestDistKm = d;
        bestObj = s;
        bestArcPos = arcPts[i];
      }
    }
  }

  if (!bestObj || !Number.isFinite(bestDistKm)) return null;
  const status: ConjunctionAlert["status"] =
    bestDistKm < 250 ? "ALERT" : bestDistKm < 650 ? "WATCH" : "NOMINAL";

  return {
    assetName: bestObj.obj.name,
    assetId: bestObj.obj.id,
    kind: bestObj.obj.kind,
    missDistanceKm: Math.round(bestDistKm),
    altKm: Math.round(bestObj.obj.altKm),
    status,
    assetPos: [bestObj.lon, bestObj.lat, bestObj.altMetersVisual],
    arcPos: bestArcPos,
  };
}
