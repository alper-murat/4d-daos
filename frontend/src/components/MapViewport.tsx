import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { patchRasterTileAbortRace } from "../utils/maplibrePatches";
import { IconLayer, PathLayer, PolygonLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import { bandVolumeStyle, type SliceVisualStyle } from "../bandColors";
import { SimpleMeshLayer } from "@deck.gl/mesh-layers";
import { JET_MESH } from "../utils/jetMesh";
import {
  buildGroundSwathCircle,
  buildLaunchToOrbitArc,
  buildOrbitRingSegments,
  buildSpaceMotionTrail,
  createGlobeVisibilityTester,
  ORBIT_VISUAL_EXAGGERATION,
  propagateSpaceObject,
  SPACE_CATALOG,
  type OrbitRingPath,
  type PropagatedSpaceObject,
  type SpaceObject,
  type SpaceTrailSegment,
} from "../utils/spaceOrbits";
import {
  ADDITIVE_PARAMS,
  breakupFx,
  explosionFrame,
  fxLabelAlpha,
  FX_ATLAS_URL,
  FX_ICON_MAPPING,
  OVERLAY_PARAMS,
  type FxRing,
  type FxSpark,
  type FxSprite,
} from "../utils/explosionFx";
import { prefersReducedMotion } from "../utils/motion";
import {
  inEarthShadow,
  nightCapsGeoJSON,
  splitPathBySunlight,
  sunDirection,
} from "../utils/sun";
import {
  GLOBAL_PLANE_ATLAS_URL,
  GLOBAL_PLANE_MAPPING,
} from "../utils/spaceIcons";
import {
  CONSTELLATION_MESH,
  DEBRIS_MESH,
  SATELLITE_MESH,
  STATION_MESH,
} from "../utils/spaceMesh";
import {
  buildCurvedMeteorWake,
  buildSheddingSparks,
  interpolateDebrisParticles,
  type MeteorFragment,
} from "../utils/meteorGraphics";
import { debrisColor, fragmentEventsFrame, type FxSegment } from "../utils/fragmentFx";
import { ascentFrame, ascentPath } from "../utils/ascentFx";
import { footprintFrame } from "../utils/footprintFx";
import { dashRing, hazardArea } from "../utils/hazardArea";
import { windFlowFrame, type WindStreak } from "../utils/windFlow";
import { reentryWindowFrame } from "../utils/reentryWindowFx";
import {
  declutterLabels,
  LABEL_PRIORITY,
  labelCollision,
  labelsOnTop,
  liftStack,
  overlayViewport,
  spreadStack,
} from "../utils/labelCollision";
import { cooledColor, debrisTrails, ENGINE_MIN_KG, SIZE_RGB, touchdowns, type Touchdown, type Trail } from "../utils/debrisSizeFx";
import { FAA_CLOSED_MIN, FAA_ZONES, recordComparison, ringAreaKm2, type FaaZone } from "../utils/flight7Record";
import { BAND_RGB, closedShare, lonLatAt, nowPlane, spaceTimeData, staticLabelAt, type Pos as StPos, type Slab, type StFlight } from "../utils/spaceTime";
import { conflictLines, decisionFrame, decisionTag, type ConflictSeg, type FiledGhost } from "../utils/rerouteFx";
import { SENSOR_INFO, sensorFrame, type SensorFan, type SensorPath, type SensorSite } from "../utils/sensorFx";
import { fmtMiss, fmtSimTime, nearMissKept, nearMissPlanText } from "../utils/nearMiss";
import { morphClosures, type DisplaySlice } from "../utils/closureMorph";
import { slicesByBand } from "../closure";
import type { CloudPoint } from "../breakup";
import { PRIMARY_COLOR, SECONDARY_COLOR, STATUS_COLOR, fmtOdds } from "./ConjunctionsTab";
import { fmtUtc } from "./WatchlistTab";

const CONJUNCTION_STATUS_TEXT: Record<Conjunction["status"], string> = {
  act: "act: above 1 in 10,000",
  watch: "watch: above 1 in a million",
  low: "low: under 1 in a million",
};
import type {
  Conjunction,
  FlightPathResult,
  GlobalPlaneTuple,
  HazardSlice,
  NearMiss,
  SensorLocks,
  SimulationResponse,
  ViewMode,
  WatchTrack,
} from "../types";

export type MapTheme = "satellite" | "topo" | "dark";

const DARK_STYLE_URL =
  "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";

function buildTerrainStyle(
  theme: "satellite" | "topo",
  terrainExaggeration: number
): maplibregl.StyleSpecification {
  const terrainTileUrl = `${window.location.origin}/api/terrain/{z}/{x}/{y}.png?v=2`;
  const isSat = theme === "satellite";
  const baseTiles = isSat
    ? "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
    : "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}";

  return {
    version: 8,
    sources: {
      "esri-base": {
        type: "raster",
        tiles: [baseTiles],
        tileSize: 256,
        maxzoom: 17,
        attribution: "Esri, Maxar, Earthstar Geographics",
      },
      "esri-labels": {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        maxzoom: 17,
      },
      "terrain-dem": {
        type: "raster-dem",
        tiles: [terrainTileUrl],
        tileSize: 256,
        encoding: "terrarium",
        maxzoom: 13,
      },
    },
    layers: [
      {
        id: "base-imagery",
        type: "raster",
        source: "esri-base",
        paint: isSat
          ? {
              "raster-brightness-max": 0.8,
              "raster-contrast": 0.14,
              "raster-saturation": -0.18,
            }
          : {
              "raster-brightness-max": 0.86,
              "raster-contrast": 0.14,
              "raster-saturation": -0.08,
            },
      },
      {
        id: "terrain-hillshade",
        type: "hillshade",
        source: "terrain-dem",
        paint: {
          "hillshade-exaggeration": isSat ? 0.78 : 0.85,
          "hillshade-shadow-color": "#050a18",
          "hillshade-highlight-color": "#fef3c7",
          "hillshade-accent-color": "#1e293b",
        },
      },
      ...(isSat
        ? [
            {
              id: "place-labels",
              type: "raster" as const,
              source: "esri-labels",
              paint: {
                "raster-opacity": 0.78,
              },
            },
          ]
        : []),
    ],
    terrain:
      terrainExaggeration > 0
        ? { source: "terrain-dem", exaggeration: terrainExaggeration }
        : undefined,
  };
}

function applySkyAndTerrain(
  map: maplibregl.Map,
  theme: MapTheme,
  exaggeration: number
): void {
  const terrainTileUrl = `${window.location.origin}/api/terrain/{z}/{x}/{y}.png?v=2`;
  try {
    if (!map.getSource("terrain-dem")) {
      map.addSource("terrain-dem", {
        type: "raster-dem",
        tiles: [terrainTileUrl],
        tileSize: 256,
        encoding: "terrarium",
        maxzoom: 13,
      });
    }
    if (theme === "dark" && !map.getLayer("terrain-hillshade")) {
      map.addLayer({
        id: "terrain-hillshade",
        type: "hillshade",
        source: "terrain-dem",
        paint: {
          "hillshade-exaggeration": 0.55,
          "hillshade-shadow-color": "#020617",
          "hillshade-highlight-color": "#38bdf8",
          "hillshade-accent-color": "#0f172a",
        },
      });
    }
    map.setTerrain(
      exaggeration > 0
        ? { source: "terrain-dem", exaggeration }
        : null
    );
    const skyMap = map as unknown as {
      setSky?: (sky: Record<string, unknown>) => void;
    };
    skyMap.setSky?.({
      "sky-color": theme === "dark" ? "#050a18" : "#0b1e42",
      "horizon-color": theme === "dark" ? "#0f294a" : "#2563a8",
      "fog-color": theme === "dark" ? "#081226" : "#0e2240",
      "sky-horizon-blend": 0.45,
      "horizon-fog-blend": 0.5,
      "fog-ground-blend": 0.52,
    });
  } catch {
    // Style may still be mid-transition; next style.load will apply cleanly
  }
}

function getSliceVisualStyle(sl: HazardSlice): SliceVisualStyle {
  return bandVolumeStyle(sl.band_id);
}

function getStratifiedBandZ(
  sl: HazardSlice,
  verticalScale: number
): { lowZ: number; highZ: number; elevZ: number } {
  const slabLowM = sl.lower_m > 0 ? sl.lower_m + 140 : sl.lower_m;
  const slabHighM = Math.max(slabLowM + 400, sl.upper_m - 140);
  const lowZ = slabLowM * verticalScale;
  const highZ = slabHighM * verticalScale;
  return { lowZ, highZ, elevZ: highZ - lowZ };
}

function shrinkPolygonForCore(poly: number[][], conformalMarginKm: number): number[][] {
  if (poly.length < 3) return poly;
  let sumLon = 0;
  let sumLat = 0;
  for (const [lon, lat] of poly) {
    sumLon += lon;
    sumLat += lat;
  }
  const cLon = sumLon / poly.length;
  const cLat = sumLat / poly.length;
  const cosLat = Math.max(0.2, Math.cos((cLat * Math.PI) / 180));

  let totalKm = 0;
  for (const [lon, lat] of poly) {
    totalKm += Math.hypot((lon - cLon) * 111 * cosLat, (lat - cLat) * 111);
  }
  const avgKm = totalKm / poly.length;
  const ratio = Math.max(0.42, Math.min(0.78, 1 - conformalMarginKm / Math.max(avgKm, 1)));

  const shrunk = poly.map(([lon, lat]) => [
    cLon + (lon - cLon) * ratio,
    cLat + (lat - cLat) * ratio,
  ]);
  const first = shrunk[0];
  const last = shrunk[shrunk.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    shrunk.push([first[0], first[1]]);
  }
  return shrunk;
}

function closeRing3D(poly: number[][], z: number): [number, number, number][] {
  if (poly.length === 0) return [];
  const ring: [number, number, number][] = poly.map(([lon, lat]) => [lon, lat, z]);
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    ring.push([first[0], first[1], z]);
  }
  return ring;
}

/** Split a lon/lat ring into dashes (deck.gl's PathLayer has no dash without extensions). */
function dashedRing3D(poly: number[][], z: number, dashKm = 22, gapKm = 14): [number, number, number][][] {
  const ring = closeRing3D(poly, z);
  const dashes: [number, number, number][][] = [];
  let current: [number, number, number][] = [];
  let drawing = true;
  let left = dashKm;
  for (let i = 0; i < ring.length - 1; i++) {
    let [lon0, lat0] = ring[i];
    const [lon1, lat1] = ring[i + 1];
    const kx = 111.32 * Math.cos((((lat0 + lat1) / 2) * Math.PI) / 180);
    let segKm = Math.hypot((lon1 - lon0) * kx, (lat1 - lat0) * 110.57);
    if (drawing && current.length === 0) current.push([lon0, lat0, z]);
    while (segKm > left) {
      const f = left / segKm;
      lon0 += (lon1 - lon0) * f;
      lat0 += (lat1 - lat0) * f;
      segKm -= left;
      if (drawing) {
        current.push([lon0, lat0, z]);
        dashes.push(current);
        current = [];
        left = gapKm;
      } else {
        current = [[lon0, lat0, z]];
        left = dashKm;
      }
      drawing = !drawing;
    }
    left -= segKm;
    if (drawing) current.push([lon1, lat1, z]);
  }
  if (current.length >= 2) dashes.push(current);
  return dashes;
}

// Night side of the globe: MapLibre fill caps under the place labels, so they stay readable
const NIGHT_SOURCE = "night-side";
const NIGHT_LAYER = "night-side-fill";

function applyNightSide(
  map: maplibregl.Map,
  data: GeoJSON.FeatureCollection,
  visible: boolean
): void {
  try {
    const src = map.getSource(NIGHT_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (src) src.setData(data);
    else map.addSource(NIGHT_SOURCE, { type: "geojson", data });
    if (!map.getLayer(NIGHT_LAYER)) {
      const beforeId = map
        .getStyle()
        .layers.find((l) => l.type === "symbol" || l.id === "place-labels")?.id;
      map.addLayer(
        {
          id: NIGHT_LAYER,
          type: "fill",
          source: NIGHT_SOURCE,
          // Each cap carries its own opacity: stacked, they make a smooth gradient (utils/sun.ts)
          paint: { "fill-color": "#01030c", "fill-opacity": ["get", "a"], "fill-antialias": false },
        },
        beforeId
      );
    }
    map.setLayoutProperty(NIGHT_LAYER, "visibility", visible ? "visible" : "none");
  } catch {
    // Style mid-load: style.load re-applies it
  }
}

/** The atmosphere's lit limb follows the light: point it at the sun (MapLibre's globe frame). */
function applySunLight(map: maplibregl.Map, utcMs: number, globe: boolean): void {
  if (!globe) {
    try {
      map.setLight({ anchor: "viewport", position: [1.15, 210, 30] }); // MapLibre's default
    } catch {
      // Style mid-load
    }
    return;
  }
  const [ex, ey, ez] = sunDirection(utcMs); // x to 0°E, y to 90°E, z north
  // MapLibre's globe: x to 90°E, y north, z to 0°E; light position is [r, azimuth, polar]
  const sx = ey;
  const sy = ez;
  const sz = ex;
  const polar = (Math.acos(Math.max(-1, Math.min(1, -sz))) * 180) / Math.PI;
  const azimuth = (Math.atan2(sx, -sy) * 180) / Math.PI;
  try {
    map.setLight({ anchor: "map", position: [1.5, (azimuth + 360) % 360, polar] });
  } catch {
    // Style mid-load
  }
}

function applyProjectionAndAtmosphere(
  map: maplibregl.Map,
  globe: boolean,
  theme: MapTheme,
  exaggeration: number
): void {
  try {
    map.setProjection?.({ type: globe ? "globe" : "mercator" });
    if (globe) {
      map.setTerrain(null);
      map.setSky?.({
        "sky-color": "rgba(2, 5, 16, 0)",
        "horizon-color": theme === "dark" ? "#1d4ed8" : "#2563eb",
        "fog-color": "#09152b",
        "atmosphere-blend": 0.88,
      });
    } else {
      applySkyAndTerrain(map, theme, exaggeration);
    }
  } catch {
    // Style may still be mid-load
  }
}

// The place names are a raster layer. While the camera zooms a long way (leaving the globe,
// flying to another scenario), MapLibre stretches the lower-zoom label tiles it already has
// until sharper ones arrive, so names show up huge and blurred for seconds. Hide them until the
// map settles.
function hideLabelsUntilIdle(map: maplibregl.Map): void {
  if (!map.getLayer("place-labels")) return;
  map.setLayoutProperty("place-labels", "visibility", "none");
  map.once("idle", () => {
    if (map.getLayer("place-labels")) map.setLayoutProperty("place-labels", "visibility", "visible");
  });
}

export interface CameraCommand {
  center?: [number, number];
  pitch?: number;
  bearing?: number;
  zoom?: number;
  duration?: number;
  seq: number;
}

// The plan's layers: hidden while the rocket is still climbing to the breakup
const PLAN_LAYER_PREFIXES = [
  "daos-",
  "static-closure-",
  "near-miss-",
  "surface-hazard-",
  "debris-footprint",
  "reentry-window-",
  "flight-ghost-",
  "flight-conflict",
  "flight-filed-",
];
const PLAN_LAYER_IDS = new Set([
  "flight-active-paths",
  "maneuver-halos",
  "atc-flight-tags",
  "sky-callout-labels",
  "altitude-ladder-leaders",
]);
function isPlanLayerId(id: string): boolean {
  return PLAN_LAYER_IDS.has(id) || PLAN_LAYER_PREFIXES.some((p) => id.startsWith(p));
}

// Layers kept in space mode: tracked objects, the breakup cloud in orbit and the close approaches.
// The scenario's own "breakup-fx-*", "breakup-glow" and "breakup-beacon" (the breakup over the airspace) are not.
const SPACE_LAYER_PREFIXES = ["space-", "tracked-window-", "conjunction-"];
const SPACE_LAYER_IDS = new Set([
  "breakup-parent-orbit",
  "breakup-fragments",
  "breakup-point",
  "breakup-point-label",
]);
const isSpaceLayerId = (id: string) =>
  id !== "space-reentry-corridor" &&
  (SPACE_LAYER_IDS.has(id) || SPACE_LAYER_PREFIXES.some((p) => id.startsWith(p)));

interface MapViewportProps {
  sim: SimulationResponse | null;
  currentTimeMin: number;
  viewMode: ViewMode;
  selectedCallsign: string | null;
  onSelectCallsign: (callsign: string | null) => void;
  windSpeedMultiplier: number;
  windDirOffsetDeg: number;
  globalPlanes: GlobalPlaneTuple[];
  showGlobalPlanes: boolean;
  dropPinMode: boolean;
  onDropCustomBreakup: (lat: number, lon: number) => void;
  zoomWorldTrigger: number;
  verticalScale: number;
  cameraPitch: number;
  cameraBearing: number;
  cameraCommand: CameraCommand | null;
  orbitDragMode: boolean;
  autoOrbit: boolean;
  onCameraChange: (pitch: number, bearing: number) => void;
  mapTheme: MapTheme;
  terrainExaggeration: number;
  showSpaceLayer: boolean;
  onGlobeModeChange: (isGlobe: boolean) => void;
  spaceCatalog: SpaceObject[];
  followFlight: boolean;
  onStopFollowFlight: () => void;
  heldBandIds: string[];
  /** Space mode (Space tab open on the globe): draw only the space layers, not the airspace scenario. */
  spaceMode: boolean;
  /** UTC (ms) of the globe's clock: where the sun is, for the night side and the Earth's shadow */
  globeClockMs: number;
  /** Spotlight: strip traffic and labels so the closures read, and frame the static footprint top-down. */
  spotlight: boolean;
  /** Screen space the side panels cover, kept clear when framing. */
  insetLeft: number;
  insetRight: number;
  /** Tracked reentry: the ground track flown during its whole reentry window */
  watchTrack?: WatchTrack | null;
  /** Breakup in orbit: fragments still up, and the parent's orbit, at the scrubbed time */
  breakupCloud?: BreakupCloudView | null;
  /** Close approaches in the next day, where they happen; the selected one with both tracks */
  conjunctions?: Conjunction[] | null;
  selectedConjunction?: string | null;
  onSelectConjunction?: (id: string | null) => void;
  /** Filed routes that debris came within separation of (independent safety check) */
  nearMisses?: NearMiss[] | null;
  /** The near-miss picked to be played: the camera flies to it */
  nearMissFocus?: { callsign: string; nonce: number } | null;
  onFocusNearMiss?: (callsign: string) => void;
  /** While the climb to the breakup plays: seconds to the breakup (negative), else null */
  ascentSec?: number | null;
  /** Which tracking sensors hold the vehicle (Controls); drawn with their links on the map */
  sensors?: SensorLocks;
  /** The space-time view: height is time (utils/spaceTime.ts), for one band or "all" */
  spaceTime?: boolean;
  spaceTimeBand?: string;
}

/** A near-miss is played from this long before it to this long after (sim minutes) */
const NEAR_MISS_LEAD_MIN = 6;
const NEAR_MISS_TAIL_MIN = 3;
const SEPARATION_M = 9260; // 5 NM

export interface BreakupCloudView {
  points: CloudPoint[];
  ring: [number, number, number][];
  breakupLonLat: [number, number];
  altKm: number;
}

interface HoverInfo {
  x: number;
  y: number;
  title: string;
  lines: string[];
}

function interpolateFlightPose(
  path: [number, number, number, number][],
  tMin: number,
  verticalScale: number
): {
  position: [number, number, number];
  bearingDeg: number;
  altM: number;
  climbDir: "↑" | "↓" | "";
} | null {
  if (path.length === 0) return null;
  const firstT = path[0][3];
  const lastT = path[path.length - 1][3];
  if (tMin < firstT || tMin > lastT) return null;

  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    if (tMin >= a[3] && tMin <= b[3]) {
      const span = Math.max(1e-6, b[3] - a[3]);
      const alpha = (tMin - a[3]) / span;
      const lat = a[1] + alpha * (b[1] - a[1]);
      const cosLat = Math.cos((lat * Math.PI) / 180);
      const dx = (b[0] - a[0]) * cosLat;
      const dy = b[1] - a[1];
      const bearingDeg = (Math.atan2(dx, dy) * 180) / Math.PI;
      const altM = a[2] + alpha * (b[2] - a[2]);
      const dAltPerMin = (b[2] - a[2]) / span;
      const climbDir: "↑" | "↓" | "" =
        dAltPerMin > 80 ? "↑" : dAltPerMin < -80 ? "↓" : "";
      return {
        position: [a[0] + alpha * (b[0] - a[0]), lat, altM * verticalScale],
        bearingDeg,
        altM,
        climbDir,
      };
    }
  }
  const last = path[path.length - 1];
  const prev = path[Math.max(0, path.length - 2)];
  const cosLat = Math.cos((last[1] * Math.PI) / 180);
  const bearingDeg =
    (Math.atan2((last[0] - prev[0]) * cosLat, last[1] - prev[1]) * 180) / Math.PI;
  return {
    position: [last[0], last[1], last[2] * verticalScale],
    bearingDeg,
    altM: last[2],
    climbDir: "",
  };
}

/**
 * A route's alpha at each of its points (one a minute): `peak` where the flight is about to fly,
 * easing down over the next `aheadMin` minutes, `base` everywhere else. The whole hour's route
 * stays readable, faint, and only the stretch ahead of each aircraft stands out.
 */
function routeAlphas(
  path: [number, number, number, number][],
  tMin: number,
  base: number,
  peak: number,
  aheadMin = 15
): number[] {
  return path.map((pt) => {
    const ahead = pt[3] - tMin;
    if (ahead < -1 || ahead > aheadMin) return base;
    const x = Math.max(0, ahead) / aheadMin;
    // In over the minute behind the aircraft (the contrail covers the rest), out ahead of it
    const w = ahead < 0 ? 1 + ahead : 1 - x * x * (3 - 2 * x);
    return base + (peak - base) * w;
  });
}

function sliceContrailPath(
  path: [number, number, number, number][],
  tMin: number,
  tailMin: number,
  verticalScale: number
): [number, number, number][] {
  if (path.length < 2) return [];
  const startT = Math.max(path[0][3], tMin - tailMin);
  if (tMin <= startT) return [];

  const sampleAt = (t: number): [number, number, number] | null => {
    const p = interpolateFlightPose(path, t, verticalScale);
    return p ? p.position : null;
  };

  const out: [number, number, number][] = [];
  const p0 = sampleAt(startT);
  if (p0) out.push(p0);
  for (const pt of path) {
    if (pt[3] > startT && pt[3] < tMin) {
      out.push([pt[0], pt[1], pt[2] * verticalScale]);
    }
  }
  const pEnd = sampleAt(tMin);
  if (pEnd) out.push(pEnd);
  return out;
}

function deadReckonGlobalPlane(
  p: GlobalPlaneTuple,
  driftSec: number,
  verticalScale: number
): [number, number, number] {
  const lon0 = p[2];
  const lat0 = p[3];
  const altM = p[4];
  const velMs = p[5];
  const trackRad = (p[6] * Math.PI) / 180;
  const distKm = (velMs * driftSec) / 1000;
  const kmPerDegLat = 111.195;
  const cosLat = Math.max(0.2, Math.cos((lat0 * Math.PI) / 180));
  const dLat = (distKm * Math.cos(trackRad)) / kmPerDegLat;
  const dLon = (distKm * Math.sin(trackRad)) / (kmPerDegLat * cosLat);
  const lat = Math.max(-84, Math.min(84, lat0 + dLat));
  const lon = ((((lon0 + dLon) + 180) % 360) + 360) % 360 - 180;
  return [lon, lat, altM * verticalScale];
}

export const MapViewport: React.FC<MapViewportProps> = ({
  sim,
  currentTimeMin,
  viewMode,
  selectedCallsign,
  onSelectCallsign,
  windSpeedMultiplier,
  windDirOffsetDeg,
  globalPlanes,
  showGlobalPlanes,
  dropPinMode,
  onDropCustomBreakup,
  zoomWorldTrigger,
  verticalScale,
  cameraPitch,
  cameraBearing,
  cameraCommand,
  orbitDragMode,
  autoOrbit,
  onCameraChange,
  mapTheme,
  terrainExaggeration,
  showSpaceLayer,
  onGlobeModeChange,
  spaceCatalog,
  followFlight,
  onStopFollowFlight,
  heldBandIds,
  spaceMode,
  globeClockMs,
  spotlight,
  insetLeft,
  insetRight,
  watchTrack,
  breakupCloud,
  conjunctions,
  selectedConjunction,
  onSelectConjunction,
  nearMisses,
  nearMissFocus,
  onFocusNearMiss,
  ascentSec = null,
  sensors,
  spaceTime = false,
  spaceTimeBand = "all",
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const prevScenarioRef = useRef<string | null>(null);
  const prevThemeRef = useRef<MapTheme>(mapTheme);
  const terrainExagRef = useRef<number>(terrainExaggeration);
  const mapThemeRef = useRef<MapTheme>(mapTheme);
  const dropPinModeRef = useRef<boolean>(dropPinMode);
  const onDropRef = useRef<(lat: number, lon: number) => void>(onDropCustomBreakup);
  const onCameraChangeRef = useRef<(p: number, b: number) => void>(onCameraChange);
  const onGlobeModeChangeRef = useRef<(g: boolean) => void>(onGlobeModeChange);
  const onStopFollowRef = useRef<() => void>(onStopFollowFlight);
  const isOrbitDraggingRef = useRef<boolean>(false);
  const isGlobeRef = useRef<boolean>(false);
  // The space-time view frames long reentry tracks below the globe switch (zoom 3.7), so the
  // switch waits lower while the view is on, and until the camera has climbed back out of it
  const spaceTimeRef = useRef<boolean>(spaceTime);
  const lowGlobeRef = useRef<boolean>(spaceTime);
  useEffect(() => {
    spaceTimeRef.current = spaceTime;
    if (spaceTime) lowGlobeRef.current = true;
  }, [spaceTime]);
  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  // A new plan: whatever was hovered may be gone, and the mouse may not move to clear it
  useEffect(() => setHoverInfo(null), [sim]);
  const [mapZoom, setMapZoom] = useState<number>(5.7);
  const [mapCenter, setMapCenter] = useState<[number, number]>([-71.5, 21.7]);
  const [isGlobeMode, setIsGlobeMode] = useState<boolean>(false);

  // The sun moves 0.25 degrees a minute: recompute it once a minute of the globe's clock
  const sunMinute = Math.floor(globeClockMs / 60000);
  const sunVec = useMemo(() => sunDirection(sunMinute * 60000), [sunMinute]);
  const nightCaps = useMemo(() => nightCapsGeoJSON(sunMinute * 60000), [sunMinute]);
  const nightStateRef = useRef<{ caps: GeoJSON.FeatureCollection; utcMs: number; globe: boolean }>({
    caps: nightCaps,
    utcMs: sunMinute * 60000,
    globe: false,
  });

  useEffect(() => {
    dropPinModeRef.current = dropPinMode;
  }, [dropPinMode]);

  useEffect(() => {
    onDropRef.current = onDropCustomBreakup;
  }, [onDropCustomBreakup]);

  useEffect(() => {
    onCameraChangeRef.current = onCameraChange;
  }, [onCameraChange]);

  useEffect(() => {
    onGlobeModeChangeRef.current = onGlobeModeChange;
  }, [onGlobeModeChange]);

  useEffect(() => {
    onStopFollowRef.current = onStopFollowFlight;
  }, [onStopFollowFlight]);

  useEffect(() => {
    terrainExagRef.current = terrainExaggeration;
  }, [terrainExaggeration]);

  useEffect(() => {
    mapThemeRef.current = mapTheme;
  }, [mapTheme]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    patchRasterTileAbortRace();

    const initialStyle =
      mapThemeRef.current === "dark"
        ? DARK_STYLE_URL
        : buildTerrainStyle(mapThemeRef.current, terrainExagRef.current);

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: initialStyle,
      center: [-71.5, 21.7],
      zoom: 5.7,
      minZoom: 0.85,
      pitch: 48,
      maxPitch: 85,
      bearing: 10,
      dragRotate: true,
      pitchWithRotate: true,
      touchPitch: true,
      canvasContextAttributes: { antialias: true, alpha: true },
    });

    const overlay = new MapboxOverlay({
      interleaved: false,
      layers: [],
    });
    map.addControl(overlay as unknown as maplibregl.IControl);

    map.on("style.load", () => {
      applySkyAndTerrain(map, mapThemeRef.current, terrainExagRef.current);
      const night = nightStateRef.current;
      applyNightSide(map, night.caps, night.globe);
      applySunLight(map, night.utcMs, night.globe);
      if (isGlobeRef.current) {
        applyProjectionAndAtmosphere(
          map,
          true,
          mapThemeRef.current,
          terrainExagRef.current
        );
      }
    });

    map.on("click", (ev) => {
      if (dropPinModeRef.current) {
        onDropRef.current(ev.lngLat.lat, ev.lngLat.lng);
      }
    });

    map.on("dragstart", () => {
      onStopFollowRef.current();
    });

    map.on("move", () => {
      const z = map.getZoom();
      const c = map.getCenter();
      setMapZoom(Number(z.toFixed(2)));
      setMapCenter([Number(c.lng.toFixed(2)), Number(c.lat.toFixed(2))]);
      if (lowGlobeRef.current && !spaceTimeRef.current && z >= 4.2) lowGlobeRef.current = false;
      const globeIn = lowGlobeRef.current ? 2.9 : 3.7;
      const globeOut = lowGlobeRef.current ? 3.3 : 4.2;
      if (!isGlobeRef.current && z <= globeIn) {
        isGlobeRef.current = true;
        setIsGlobeMode(true);
        onGlobeModeChangeRef.current(true);
        applyProjectionAndAtmosphere(
          map,
          true,
          mapThemeRef.current,
          terrainExagRef.current
        );
      } else if (isGlobeRef.current && z >= globeOut) {
        hideLabelsUntilIdle(map);
        isGlobeRef.current = false;
        setIsGlobeMode(false);
        onGlobeModeChangeRef.current(false);
        applyProjectionAndAtmosphere(
          map,
          false,
          mapThemeRef.current,
          terrainExagRef.current
        );
      }
      onCameraChangeRef.current(
        Math.round(map.getPitch()),
        Math.round(map.getBearing())
      );
    });

    mapRef.current = map;
    overlayRef.current = overlay;
    (window as unknown as { __STRATA_MAP__?: maplibregl.Map }).__STRATA_MAP__ = map;

    return () => {
      delete (window as unknown as { __STRATA_MAP__?: maplibregl.Map }).__STRATA_MAP__;
      overlay.finalize();
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
    };
  }, []);

  // Switch map theme (Satellite / Topo / Dark)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || prevThemeRef.current === mapTheme) return;
    prevThemeRef.current = mapTheme;
    const nextStyle =
      mapTheme === "dark"
        ? DARK_STYLE_URL
        : buildTerrainStyle(mapTheme, terrainExagRef.current);
    map.setStyle(nextStyle);
  }, [mapTheme]);

  // Night side and sunlit atmosphere follow the globe's clock; shown on the globe only
  useEffect(() => {
    nightStateRef.current = { caps: nightCaps, utcMs: sunMinute * 60000, globe: isGlobeMode };
    const map = mapRef.current;
    if (!map) return;
    applyNightSide(map, nightCaps, isGlobeMode);
    applySunLight(map, sunMinute * 60000, isGlobeMode);
  }, [nightCaps, sunMinute, isGlobeMode]);

  // Adjust 3D mountain terrain relief in real time without reloading tiles
  useEffect(() => {
    const map = mapRef.current;
    // Not gated on isStyleLoaded(): it stays false while any tile is still streaming,
    // which silently dropped slider changes. setTerrain only needs the style itself;
    // if that is mid-reload it throws, and the style.load handler re-applies terrainExagRef.
    if (!map || isGlobeRef.current) return;
    try {
      if (map.getSource("terrain-dem")) {
        map.setTerrain(
          terrainExaggeration > 0
            ? { source: "terrain-dem", exaggeration: terrainExaggeration }
            : null
        );
      }
    } catch {
      // Ignored if style is mid-reload
    }
  }, [terrainExaggeration]);

  // Left-drag Orbit & Tilt mode (no Ctrl or Right-Click required)
  useEffect(() => {
    const map = mapRef.current;
    const el = containerRef.current;
    if (!map || !el) return;

    if (!orbitDragMode || dropPinMode) {
      map.dragPan.enable();
      return;
    }

    map.dragPan.disable();
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || dropPinModeRef.current) return;
      dragging = true;
      isOrbitDraggingRef.current = true;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      const nextBearing = map.getBearing() + dx * 0.42;
      const nextPitch = Math.max(0, Math.min(84, map.getPitch() - dy * 0.35));
      map.jumpTo({ bearing: nextBearing, pitch: nextPitch });
    };
    const onUp = () => {
      dragging = false;
      isOrbitDraggingRef.current = false;
    };

    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);

    return () => {
      map.dragPan.enable();
      isOrbitDraggingRef.current = false;
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [orbitDragMode, dropPinMode]);

  // Smooth Auto-Orbit turntable loop
  useEffect(() => {
    if (!autoOrbit) return;
    let rafId = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      if (mapRef.current && !isOrbitDraggingRef.current) {
        if (isGlobeRef.current) {
          const c = mapRef.current.getCenter();
          mapRef.current.setCenter([c.lng + dt * 7.5, c.lat]);
        } else {
          mapRef.current.setBearing(mapRef.current.getBearing() + dt * 9.0);
        }
      }
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [autoOrbit]);

  // Execute external camera preset / slider commands
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !cameraCommand) return;
    const opts: maplibregl.CameraOptions = {};
    if (cameraCommand.pitch !== undefined) opts.pitch = cameraCommand.pitch;
    if (cameraCommand.bearing !== undefined) opts.bearing = cameraCommand.bearing;
    if (cameraCommand.zoom !== undefined) opts.zoom = cameraCommand.zoom;
    if (cameraCommand.center !== undefined) opts.center = cameraCommand.center;

    if ((cameraCommand.duration ?? 0) === 0) {
      map.jumpTo(opts);
    } else {
      map.easeTo({ ...opts, duration: cameraCommand.duration ?? 650 });
    }
  }, [cameraCommand]);

  // Fly camera when scenario or custom pin coordinates change
  useEffect(() => {
    if (!sim || !mapRef.current) return;
    const key = `${sim.scenario.scenario_id}|${sim.scenario.breakup_lat.toFixed(3)}|${sim.scenario.breakup_lon.toFixed(3)}`;
    if (prevScenarioRef.current !== key) {
      prevScenarioRef.current = key;
      // The space-time view frames the new scenario itself (App), without the fly's zoom-out
      if (spaceTime) return;
      const mv = sim.scenario.map_view;
      hideLabelsUntilIdle(mapRef.current);
      mapRef.current.flyTo({
        center: [mv.longitude, mv.latitude],
        zoom: mv.zoom,
        pitch: mv.pitch,
        bearing: mv.bearing,
        duration: 1100,
      });
    }
  }, [sim, spaceTime]);

  // Spotlight: frame the whole static footprint top-down, so the 4D pieces read at true size
  // against it. Re-frame when the scenario or the footprint changes; restore the view on exit.
  const spotlightKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !sim) return;
    if (!spotlight) {
      if (spotlightKeyRef.current !== null) {
        spotlightKeyRef.current = null;
        const mv = sim.scenario.map_view;
        map.flyTo({ center: [mv.longitude, mv.latitude], zoom: mv.zoom, pitch: mv.pitch, bearing: mv.bearing, duration: 1000 });
      }
      return;
    }
    const poly = sim.static_closure_polygon;
    if (poly.length < 3 || isGlobeRef.current) return;
    const key = `${prevScenarioRef.current}|${Math.round(sim.economics.static_area_km2 / 1000)}|${insetLeft}|${insetRight}`;
    if (spotlightKeyRef.current === key) return;
    spotlightKeyRef.current = key;
    const lons = poly.map(([lon]) => lon);
    const lats = poly.map(([, lat]) => lat);
    const box = map.getContainer().getBoundingClientRect();
    // Keep at least 40% of the width for the map on small screens
    const sideRoom = Math.max(0, box.width * 0.6);
    const scale = Math.min(1, sideRoom / Math.max(1, insetLeft + insetRight));
    const cam = map.cameraForBounds(
      [
        [Math.min(...lons), Math.min(...lats)],
        [Math.max(...lons), Math.max(...lats)],
      ],
      {
        padding: { left: insetLeft * scale + 24, right: insetRight * scale + 24, top: 70, bottom: 110 },
        pitch: 0,
        bearing: 0,
      }
    );
    if (!cam) return;
    // Stay above the zoom where the flat map turns into a globe (3.7); ease, don't fly, so the
    // camera doesn't arc out through it on the way
    map.easeTo({
      center: cam.center,
      zoom: Math.min(7.5, Math.max(3.8, cam.zoom ?? 5)),
      pitch: 0,
      bearing: 0,
      duration: 1200,
    });
    // isGlobeMode: framing waits while on the globe, and runs once the map has left it
  }, [spotlight, sim, insetLeft, insetRight, isGlobeMode]);

  // Toggle between whole-Earth Globe + Space view and local aviation corridor
  useEffect(() => {
    if (zoomWorldTrigger <= 0 || !mapRef.current) return;
    if (isGlobeRef.current) {
      const mv = sim?.scenario.map_view ?? {
        longitude: -71.5,
        latitude: 21.7,
        zoom: 5.7,
        pitch: 48,
        bearing: 10,
      };
      mapRef.current.flyTo({
        center: [mv.longitude, mv.latitude],
        zoom: mv.zoom,
        pitch: mv.pitch,
        bearing: mv.bearing,
        duration: 1200,
      });
    } else {
      mapRef.current.flyTo({
        center: [sim?.scenario.breakup_lon ?? -40, 22],
        zoom: 1.55,
        pitch: 20,
        bearing: 0,
        duration: 1200,
      });
    }
  }, [zoomWorldTrigger]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fly camera when user clicks a specific flight
  useEffect(() => {
    if (!sim || !mapRef.current || !selectedCallsign) return;
    const f = sim.flights.find((fl) => fl.callsign === selectedCallsign);
    if (!f) return;
    const src = viewMode === "static" ? f.original_path_4d : f.daos_path_4d;
    const pose =
      interpolateFlightPose(src, currentTimeMin, verticalScale) ??
      interpolateFlightPose(src, src[0]?.[3] ?? 0, verticalScale);
    if (!pose) return;
    mapRef.current.flyTo({
      center: [pose.position[0], pose.position[1]],
      zoom: Math.max(sim.scenario.map_view.zoom, 6.3),
      pitch: Math.max(50, mapRef.current.getPitch()),
      duration: 850,
    });
  }, [selectedCallsign]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fly to a near-miss picked in the results panel. Its point is drawn at height H, which
  // a camera pitched p sees where the ground is H tan(p) further along the view
  useEffect(() => {
    if (!nearMissFocus || !nearMisses || !mapRef.current || isGlobeRef.current) return;
    const nm = nearMisses.find((n) => n.callsign === nearMissFocus.callsign);
    if (!nm) return;
    const map = mapRef.current;
    const pitch = 55;
    const bearing = map.getBearing();
    const shiftKm = (nm.alt_m * verticalScale * Math.tan((pitch * Math.PI) / 180)) / 1000;
    const b = (bearing * Math.PI) / 180;
    const cosLat = Math.max(0.2, Math.cos((nm.lat * Math.PI) / 180));
    map.flyTo({
      center: [nm.lon + (shiftKm * Math.sin(b)) / (111.2 * cosLat), nm.lat + (shiftKm * Math.cos(b)) / 111.2],
      zoom: 7.6,
      pitch,
      bearing,
      // Not essential: with reduced motion on, MapLibre jumps there instead of flying
      duration: 1600,
    });
  }, [nearMissFocus]); // eslint-disable-line react-hooks/exhaustive-deps

  // Smooth Follow-Flight 3D Chase Camera
  useEffect(() => {
    if (!followFlight || !selectedCallsign || !sim || !mapRef.current || isGlobeRef.current || spaceTime) return;
    const f = sim.flights.find((fl) => fl.callsign === selectedCallsign);
    if (!f) return;
    const src = viewMode === "static" ? f.original_path_4d : f.daos_path_4d;
    const pose = interpolateFlightPose(src, currentTimeMin, verticalScale);
    if (!pose) return;
    mapRef.current.easeTo({
      center: [pose.position[0], pose.position[1]],
      bearing: pose.bearingDeg,
      pitch: 72,
      zoom: 7.3,
      duration: 120,
    });
  }, [followFlight, selectedCallsign, sim, currentTimeMin, viewMode, verticalScale]);

  const frameTimeDiscrete = useMemo(() => {
    // Slices cover [t, t+2): floor, so a band clears exactly at its reopen_min
    const snapped = Math.floor(currentTimeMin / 2) * 2;
    return Math.max(0, Math.min(60, snapped));
  }, [currentTimeMin]);

  useEffect(() => {
    if (!overlayRef.current || !sim) return;

    const layers: unknown[] = [];

    // The space-time view replaces the scene: height is time, T+0 on the ground and T+60 at
    // the top. The static closure is a block standing the hour, the 4D plan a stack of
    // 2-minute slabs per band, and each flight a line through space and time
    if (spaceTime && !isGlobeMode) {
      const staticPlan = viewMode === "static";
      const st = spaceTimeData(sim, staticPlan, spaceTimeBand);
      const staticLabel = st.staticPoly.length >= 3 ? staticLabelAt(sim, st) : null;
      const bandLabel = sim.band_reopen_schedule.find((b) => b.band_id === spaceTimeBand)?.band_label;
      const tNow = Math.max(0, Math.min(60, currentTimeMin));
      const nowSlot = Math.floor(tNow / 2) * 2;
      const GLASS = { depthWriteEnabled: false } as const;
      const mono = { fontFamily: "JetBrains Mono, monospace", fontWeight: 600 } as const;

      if (st.staticPoly.length >= 3) {
        layers.push(
          new PolygonLayer<{ polygon: number[][] }>({
            id: "st-static-block",
            data: [{ polygon: st.staticPoly }],
            extruded: true,
            filled: true,
            stroked: false,
            pickable: true,
            getPolygon: (d) => d.polygon,
            getElevation: st.height,
            getFillColor: [239, 68, 68, staticPlan ? 52 : viewMode === "compare" ? 28 : 18],
            parameters: GLASS,
            onHover: (info: { x: number; y: number; object?: unknown }) => {
              if (info.object) {
                setHoverInfo({
                  x: info.x,
                  y: info.y,
                  title: "Static closure: surface to FL450, all hour",
                  lines: [
                    `${sim.economics.static_area_km2.toLocaleString()} km² closed from T+0 to T+60 at every level`,
                    bandLabel
                      ? `In ${bandLabel} the 4D plan closes ${Math.round(100 * closedShare(sim, spaceTimeBand))}% of its area-minutes`
                      : `The 4D plan closes ${Math.round(100 * closedShare(sim, "all"))}% of its volume-hours`,
                  ],
                });
              } else {
                setHoverInfo(null);
              }
            },
          }),
          // Its edges, standing the hour
          new PathLayer<StPos[]>({
            id: "st-static-pillars",
            data: [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875].map((f) => {
              const [lon, lat] = st.staticPoly[Math.min(st.staticPoly.length - 1, Math.floor(f * st.staticPoly.length))];
              return [
                [lon, lat, 0],
                [lon, lat, st.height],
              ] as StPos[];
            }),
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d,
            getColor: [248, 113, 113, staticPlan ? 170 : 90],
            getWidth: 1,
          }),
          new PathLayer<StPos[]>({
            id: "st-static-grid",
            data: st.gridRings,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d,
            getColor: (_d, { index }) =>
              index === 0 || index === st.gridRings.length - 1
                ? [248, 113, 113, staticPlan ? 220 : 150]
                : [248, 113, 113, staticPlan ? 120 : 75],
            getWidth: (_d, { index }) => (index === 0 || index === st.gridRings.length - 1 ? 1.8 : 1),
          })
        );
      }

      if (st.slabs.length > 0) {
        const slabHover = (info: { x: number; y: number; object?: Slab }) => {
          if (info.object) {
            const sl = info.object.slice;
            setHoverInfo({
              x: info.x,
              y: info.y,
              title: `Closed: ${sl.band_label}, T+${sl.time_min} to T+${Math.min(60, sl.time_min + 2)}`,
              lines: [
                `${sl.area_km2.toLocaleString()} km², ${sl.active_fragments} fragments in the band`,
                `Pc per minute inside ${sl.peak_risk_pc.toExponential(1)}, at the edge ${sl.boundary_risk_pc.toExponential(1)}`,
              ],
            });
          } else {
            setHoverInfo(null);
          }
        };
        layers.push(
          new PolygonLayer<Slab>({
            id: "st-slabs",
            data: st.slabs,
            extruded: true,
            filled: true,
            stroked: false,
            pickable: true,
            getPolygon: (d) => d.polygon,
            getElevation: (d) => d.elevation,
            // Ahead of now: fainter, still to come
            getFillColor: (d) => [...BAND_RGB[d.bandIdx], d.slice.time_min >= nowSlot + 2 ? 34 : 92] as [number, number, number, number],
            updateTriggers: { getFillColor: [nowSlot] },
            parameters: GLASS,
            onHover: slabHover,
          }),
          new PathLayer<Slab>({
            id: "st-slab-tops",
            data: st.slabs,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => [...d.polygon.map(([lon, lat, zz]) => [lon, lat, zz + d.elevation] as StPos), [d.polygon[0][0], d.polygon[0][1], d.polygon[0][2] + d.elevation]],
            getColor: (d) => {
              const [r, g, b] = BAND_RGB[d.bandIdx];
              return [Math.min(255, r + 40), Math.min(255, g + 60), Math.min(255, b + 60), d.slice.time_min >= nowSlot + 2 ? 60 : 170];
            },
            updateTriggers: { getColor: [nowSlot] },
            getWidth: 1,
          })
        );
      }

      // Flights: filed routes of moved flights (red), where they meet the closures (bright),
      // ground holds standing at the gate, and what each flies
      const moved = st.flights.filter((f) => f.filed);
      const flightColor = (f: StFlight): [number, number, number, number] => {
        const fl = f.flight;
        if (selectedCallsign === fl.callsign) return [56, 189, 248, 255];
        if (staticPlan) return fl.static_status === "BLOCKED" ? [248, 113, 113, 190] : [52, 211, 153, 70];
        if (fl.daos_status === "REROUTED") return [251, 191, 36, 220];
        if (fl.daos_status === "HELD") return [251, 113, 133, 220];
        return [52, 211, 153, 75];
      };
      const flightHover = (info: { x: number; y: number; object?: StFlight }) => {
        if (info.object) {
          const fl = info.object.flight;
          const cost = (fl.reroute_cost_usd ?? 0) > 0
            ? [`Costs ${(fl.reroute_delay_min ?? 0).toFixed(1)} min and ${Math.round(fl.reroute_fuel_kg ?? 0)} kg of fuel ($${Math.round(fl.reroute_cost_usd ?? 0).toLocaleString()})`]
            : [];
          setHoverInfo({
            x: info.x,
            y: info.y,
            title: `${fl.callsign} ${fl.origin}→${fl.destination}`,
            lines: staticPlan
              ? [fl.static_status === "BLOCKED" ? "Static plan: blocked by the closure" : "Static plan: clear"]
              : [fl.reroute_note, ...cost],
          });
        } else {
          setHoverInfo(null);
        }
      };
      layers.push(
        new PathLayer<StFlight>({
          id: "st-filed",
          data: moved,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.filed as StPos[],
          getColor: [248, 113, 113, 80],
          getWidth: 1,
        }),
        new PathLayer<{ path: StPos[] }>({
          id: "st-conflicts",
          data: moved.flatMap((f) => f.conflicts.map((path) => ({ path }))),
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: [254, 202, 202, 235],
          getWidth: 2.4,
          capRounded: true,
        }),
        new PathLayer<StFlight>({
          id: "st-gate-waits",
          data: st.flights.filter((f) => f.gateWait),
          pickable: true,
          widthUnits: "pixels",
          getPath: (d) => d.gateWait as StPos[],
          getColor: [251, 113, 133, 235],
          getWidth: 3.5,
          capRounded: true,
          onHover: flightHover,
        }),
        new PathLayer<StFlight>({
          id: "st-flown",
          data: st.flights.filter((f) => f.flown.length >= 2),
          pickable: true,
          widthUnits: "pixels",
          getPath: (d) => d.flown,
          getColor: flightColor,
          getWidth: (d) =>
            selectedCallsign === d.flight.callsign ? 3.5 : d.filed || (staticPlan && d.flight.static_status === "BLOCKED") ? 2 : 1,
          updateTriggers: { getColor: [selectedCallsign], getWidth: [selectedCallsign] },
          onHover: flightHover,
          onClick: (info: { object?: StFlight }) => {
            if (info.object) {
              const cs = info.object.flight.callsign;
              onSelectCallsign(selectedCallsign === cs ? null : cs);
            }
          },
        })
      );

      // Now: a sheet sweeping up through the hour, with each flight where it is
      const plane = nowPlane(st, tNow);
      const markers = st.flights
        .map((f) => {
          const src = staticPlan ? f.flight.original_path_4d : f.flight.daos_path_4d;
          const ll = lonLatAt(src, tNow);
          return ll ? { f, position: [ll[0], ll[1], tNow * st.zPerMin] as StPos } : null;
        })
        .filter((m): m is { f: StFlight; position: StPos } => m !== null);
      layers.push(
        new PolygonLayer<{ polygon: StPos[] }>({
          id: "st-now-plane",
          data: [{ polygon: plane }],
          extruded: false,
          filled: true,
          stroked: false,
          pickable: false,
          getPolygon: (d) => d.polygon,
          getFillColor: [226, 232, 240, 16],
          parameters: GLASS,
        }),
        new PathLayer<StPos[]>({
          id: "st-now-ring",
          data: [plane],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [226, 232, 240, 150],
          getWidth: 1.2,
        }),
        new ScatterplotLayer<{ f: StFlight; position: StPos }>({
          id: "st-now-flights",
          data: markers,
          pickable: false,
          radiusUnits: "pixels",
          getPosition: (d) => d.position,
          getRadius: (d) => (d.f.filed || selectedCallsign === d.f.flight.callsign ? 4 : 2.6),
          getFillColor: (d) => {
            const c = flightColor(d.f);
            return [c[0], c[1], c[2], 255];
          },
          updateTriggers: { getFillColor: [selectedCallsign] },
          parameters: OVERLAY_PARAMS,
        }),
        new TextLayer<{ position: StPos; text: string; now?: boolean }>({
          id: "st-labels",
          data: [...st.ruler.ticks, { position: plane[0], text: `NOW T+${Math.floor(tNow)}`, now: true }],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: (d) => (d.now ? 10.5 : 9.5),
          getColor: (d) => (d.now ? [241, 245, 249, 245] : d.text.startsWith("STATIC") ? [252, 165, 165, 235] : [203, 213, 225, 220]),
          getTextAnchor: "end",
          getAlignmentBaseline: "center",
          getPixelOffset: [-8, 0],
          background: true,
          getBackgroundColor: [17, 18, 21, 190],
          backgroundPadding: [4, 2],
          parameters: OVERLAY_PARAMS,
          ...mono,
        }),
        // The static block's label above the far side of its top ring (utils/spaceTime.ts)
        new TextLayer<{ position: StPos; text: string }>({
          id: "st-static-label",
          data: staticLabel ? [{ position: staticLabel, text: "STATIC CLOSURE: ALL LEVELS, ALL HOUR" }] : [],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 9.5,
          getColor: [252, 165, 165, 235],
          getTextAnchor: "middle",
          getAlignmentBaseline: "bottom",
          getPixelOffset: [0, -6],
          background: true,
          getBackgroundColor: [17, 18, 21, 190],
          backgroundPadding: [4, 2],
          parameters: OVERLAY_PARAMS,
          ...mono,
        }),
        new PathLayer<StPos[]>({
          id: "st-ruler",
          data: [st.ruler.path],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [203, 213, 225, 150],
          getWidth: 1.2,
        })
      );
      overlayRef.current.setProps({ layers: layers as never[] });
      return;
    }

    // The climb to the breakup is playing: the clock waits at T+0 and the breakup has not
    // happened yet, so its explosion, fragments and label are not drawn
    const climbing = ascentSec != null && !!sim.ascent;
    const globeVisible = isGlobeMode
      ? createGlobeVisibilityTester(
          mapCenter[0],
          mapCenter[1],
          mapZoom,
          containerRef.current?.clientHeight || 800
        )
      : null;

    // 0. Worldwide Live OpenSky Aircraft Layer (60fps dead-reckoned motion + altitude coding)
    if (showGlobalPlanes && globalPlanes.length > 0) {
      const globalDriftSec = currentTimeMin * 24.0;
      const horizonBillboard = isGlobeMode || cameraPitch >= 60;
      const visibleGlobalPlanes = globeVisible
        ? globalPlanes.filter((p) => globeVisible(p[2], p[3], p[4]))
        : globalPlanes;
      const globalPlaneSize = isGlobeMode
        ? Math.max(9, Math.min(15, 7.5 + mapZoom * 2.2))
        : horizonBillboard
        ? 13
        : 15;
      const jetStreamContrails = visibleGlobalPlanes.filter(
        (p, idx) => idx % 4 === 0 && p[4] >= 9500 && p[5] >= 200
      );

      if (jetStreamContrails.length > 0) {
        layers.push(
          new PathLayer<GlobalPlaneTuple>({
            id: "global-plane-contrails",
            data: jetStreamContrails,
            pickable: false,
            widthUnits: "pixels",
            getPath: (p): [number, number, number][] => [
              deadReckonGlobalPlane(p, globalDriftSec - 260, verticalScale),
              deadReckonGlobalPlane(p, globalDriftSec, verticalScale),
            ],
            getColor: [125, 211, 252, 85],
            getWidth: 1.1,
            updateTriggers: {
              getPath: [globalDriftSec, verticalScale],
            },
          })
        );
      }

      layers.push(
        new IconLayer<GlobalPlaneTuple>({
          id: "global-live-planes",
          data: visibleGlobalPlanes,
          pickable: !dropPinMode,
          billboard: horizonBillboard,
          iconAtlas: GLOBAL_PLANE_ATLAS_URL,
          iconMapping: GLOBAL_PLANE_MAPPING,
          getIcon: (p) => (p[4] >= 10668 ? "high" : p[4] >= 6096 ? "mid" : "low"),
          sizeUnits: "pixels",
          getPosition: (p) => deadReckonGlobalPlane(p, globalDriftSec, verticalScale),
          getSize: globalPlaneSize,
          getAngle: (p) => (horizonBillboard ? -(p[6] - cameraBearing) : -p[6]),
          getColor: [255, 255, 255, 235],
          onHover: (info) => {
            if (info.object) {
              const [cs, country, , , altM, velMs, trk] = info.object;
              const fl = Math.round(altM / 30.48 / 10) * 10;
              const kt = Math.round(velMs * 1.94384);
              setHoverInfo({
                x: info.x,
                y: info.y,
                title: `${cs} (${country}) · live traffic`,
                lines: [
                  `Altitude: FL${fl} (${Math.round(altM).toLocaleString()} m)`,
                  `${kt} kt · heading ${Math.round(trk)}°`,
                ],
              });
            } else {
              setHoverInfo(null);
            }
          },
          updateTriggers: {
            pickable: [dropPinMode],
            billboard: [horizonBillboard],
            getPosition: [globalDriftSec, verticalScale],
            getAngle: [horizonBillboard, cameraBearing],
            getSize: [globalPlaneSize],
          },
        })
      );
    }

    // 1. Conventional Static Monolithic NOTAM Volume (SFC -> FL450)
    if ((viewMode === "static" || viewMode === "compare") && sim.static_closure_polygon.length >= 3) {
      const staticTopM = 13716 * verticalScale;
      const staticColor: [number, number, number, number] = [
        248,
        113,
        113,
        viewMode === "static" ? 225 : 135,
      ];
      const staticPoly = sim.static_closure_polygon;
      const sn = staticPoly.length;
      const staticRingsAndPillars: [number, number, number][][] = [
        closeRing3D(staticPoly, staticTopM),
        closeRing3D(staticPoly, 120),
      ];
      for (const frac of [0, 0.25, 0.5, 0.75]) {
        const idx = Math.min(sn - 1, Math.floor(frac * sn));
        const [lon, lat] = staticPoly[idx];
        staticRingsAndPillars.push([
          [lon, lat, 120],
          [lon, lat, staticTopM],
        ]);
      }
      layers.push(
        new PolygonLayer({
          id: "static-closure-layer",
          data: [{ polygon: staticPoly, area: sim.economics.static_area_km2 }],
          extruded: true,
          wireframe: false,
          filled: true,
          stroked: false,
          pickable: true,
          getPolygon: (d: { polygon: number[][] }) => d.polygon,
          getElevation: staticTopM,
          getFillColor: viewMode === "static" ? [239, 68, 68, 56] : [239, 68, 68, 26],
          onHover: (info: { x: number; y: number; object?: { area: number } }) => {
            if (info.object) {
              setHoverInfo({
                x: info.x,
                y: info.y,
                title: "Static closure (surface to FL450)",
                lines: [
                  `Area: ${info.object.area.toLocaleString()} km²`,
                  "Closed for the whole hour at every level",
                  `Flights blocked: ${sim.economics.static_blocked_flights}`,
                ],
              });
            } else {
              setHoverInfo(null);
            }
          },
        }),
        new PathLayer<[number, number, number][]>({
          id: "static-closure-rings",
          data: staticRingsAndPillars,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: staticColor,
          getWidth: 2.0,
        })
      );
    }

    // 1b. In the dynamic view, outline what the static closure would have shut, for scale
    if (viewMode === "daos" && sim.static_closure_polygon.length >= 3) {
      const staticPoly = sim.static_closure_polygon;
      // Label the outline on its left-hand edge, ~300 km down track: on screen, clear of the breakup callout
      const h = (sim.scenario.heading_deg * Math.PI) / 180;
      const cosB = Math.max(0.2, Math.cos((sim.scenario.breakup_lat * Math.PI) / 180));
      const targetKm = [300 * Math.sin(h) - 2000 * Math.cos(h), 300 * Math.cos(h) + 2000 * Math.sin(h)];
      const target = [
        sim.scenario.breakup_lon + targetKm[0] / (111.32 * cosB),
        sim.scenario.breakup_lat + targetKm[1] / 110.57,
      ];
      let north = staticPoly[0];
      let bestKm = Infinity;
      for (const p of staticPoly) {
        const km = Math.hypot((p[0] - target[0]) * 111.32 * cosB, (p[1] - target[1]) * 110.57);
        if (km < bestKm) {
          bestKm = km;
          north = p;
        }
      }
      // Dashes about 10 px long whatever the zoom (Web Mercator metres per pixel at this latitude)
      const kmPerPx = Math.max(0.3, (156.543 * Math.cos((north[1] * Math.PI) / 180)) / Math.pow(2, mapZoom));
      layers.push(
        new PolygonLayer<{ polygon: number[][] }>({
          id: "static-closure-ghost",
          data: [{ polygon: staticPoly }],
          pickable: false,
          stroked: false,
          getPolygon: (d) => d.polygon.map(([lon, lat]) => [lon, lat, 100]),
          getFillColor: [239, 68, 68, 16],
        }),
        new PathLayer<[number, number, number][]>({
          id: "static-closure-outline",
          data: dashedRing3D(staticPoly, 120, 10 * kmPerPx, 6 * kmPerPx),
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [248, 113, 113, 230],
          getWidth: 2,
        }),
        new TextLayer<{ position: [number, number, number]; text: string }>({
          id: "static-closure-outline-label",
          ...labelCollision(LABEL_PRIORITY.staticOutline),
          // deck.gl's default font atlas is ASCII only
          data: [
            {
              position: [north[0], north[1], 120],
              text: `Static closure: ${Math.round(sim.economics.static_area_km2).toLocaleString("en-US")} sq km, every level, all hour`,
            },
          ],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 11,
          getColor: [252, 165, 165, 235],
          getTextAnchor: "middle",
          getAlignmentBaseline: "bottom",
          getPixelOffset: [0, -6],
          fontFamily: "Inter, system-ui, sans-serif",
          background: true,
          getBackgroundColor: [17, 18, 21, 215],
          getBorderColor: [248, 113, 113, 140],
          getBorderWidth: 1,
          backgroundPadding: [5, 3],
        })
      );
    }

    // 1c. Flight 7: what the FAA actually closed that evening, beside the replay's plan (utils/flight7Record.ts)
    // Its label goes on last, over the traffic that crosses the zone
    let faaLabel: unknown = null;
    if (sim.scenario.scenario_id === "starship_flight7" && !isGlobeMode && !spotlight) {
      const ribbon = FAA_ZONES[0].polygon;
      // The label on the ribbon's north edge out east, north of Puerto Rico: clear of the replay's own labels
      const labelAt: [number, number, number] = [
        ribbon[1][0] + 0.6 * (ribbon[2][0] - ribbon[1][0]),
        ribbon[1][1] + 0.6 * (ribbon[2][1] - ribbon[1][1]),
        150,
      ];
      const kw = FAA_ZONES[1].polygon;
      const kwAt: [number, number, number] = [
        kw.slice(0, -1).reduce((a, p) => a + p[0], 0) / (kw.length - 1),
        kw.slice(0, -1).reduce((a, p) => a + p[1], 0) / (kw.length - 1),
        150,
      ];
      const rec = recordComparison(sim);
      layers.push(
        new PolygonLayer<FaaZone>({
          id: "faa-zone-fill",
          data: FAA_ZONES,
          pickable: true,
          stroked: false,
          getPolygon: (d) => d.polygon.map(([lon, lat]) => [lon, lat, 90]),
          getFillColor: [167, 139, 250, 34],
          parameters: { depthWriteEnabled: false },
          onHover: (info: { x: number; y: number; object?: FaaZone }) => {
            if (info.object) {
              setHoverInfo({
                x: info.x,
                y: info.y,
                title: "What the FAA closed, 16 Jan 2025",
                lines: [
                  `${info.object.label}: ${Math.round(ringAreaKm2(info.object.polygon)).toLocaleString("en-US")} km²`,
                  `Both zones: ${Math.round(rec.faaAreaKm2).toLocaleString("en-US")} km², every level, about ${FAA_CLOSED_MIN} min`,
                  "Map data: ProPublica, 8 Jan 2026",
                ],
              });
            } else {
              setHoverInfo(null);
            }
          },
        }),
        new PathLayer<[number, number, number][]>({
          id: "faa-zone-outline",
          data: FAA_ZONES.map((z) => z.polygon.map(([lon, lat]) => [lon, lat, 140] as [number, number, number])),
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [196, 181, 253, 235],
          getWidth: 2.2,
          parameters: OVERLAY_PARAMS,
        })
      );
      faaLabel = new TextLayer<{ position: [number, number, number]; text: string; small?: boolean }>({
        id: "faa-zone-label",
        ...labelCollision(LABEL_PRIORITY.faaZone),
        // ASCII only (deck.gl's default font atlas)
        data: [
          {
            position: labelAt,
            text: "What the FAA closed, 16 Jan 2025",
          },
          { position: kwAt, text: "FAA closure south of Key West", small: true },
        ],
        pickable: false,
        getPosition: (d) => d.position,
        getText: (d) => d.text,
        getSize: (d) => (d.small ? 10 : 11),
        getColor: [221, 214, 254, 240],
        getTextAnchor: "middle",
        getAlignmentBaseline: (d) => (d.small ? "center" : "bottom"),
        getPixelOffset: (d) => (d.small ? [0, 0] : [0, -6]),
        fontFamily: "Inter, system-ui, sans-serif",
        background: true,
        getBackgroundColor: [17, 18, 21, 215],
        getBorderColor: [167, 139, 250, 150],
        getBorderWidth: 1,
        backgroundPadding: [5, 3],
        parameters: OVERLAY_PARAMS,
      });
    }

    // 2. 4D-DAOS Stratified Volumetric Shells, Dual Conformal Envelopes & 8-Octant Ribs
    if (viewMode === "daos" || viewMode === "compare") {
      // A band can close several stretches at once, so keep every piece
      const bandsAt = (slot: number) => {
        const byBand = slicesByBand(sim.hazard_slices.filter((sl) => sl.time_min === slot));
        for (const heldId of heldBandIds) {
          if (byBand.has(heldId)) continue;
          // Held past its reopening: keep showing the band's last closed pieces
          const earlier = sim.hazard_slices.filter(
            (sl) => sl.band_id === heldId && sl.time_min <= slot && sl.polygon_lonlat.length >= 3
          );
          if (earlier.length > 0) {
            const lastMin = earlier[earlier.length - 1].time_min;
            byBand.set(heldId, earlier.filter((sl) => sl.time_min === lastMin));
          }
        }
        return byBand;
      };
      // Each slot's volumes ease in from the last slot's; bands that reopen fade out
      // (utils/closureMorph.ts)
      const { slices: activeSlices, reopened } = morphClosures(
        bandsAt(frameTimeDiscrete),
        frameTimeDiscrete >= 2 ? bandsAt(frameTimeDiscrete - 2) : new Map(),
        currentTimeMin - frameTimeDiscrete
      );
      const RELEASE_GREEN: [number, number, number] = [52, 211, 153];
      const tint = (c: [number, number, number, number], d: DisplaySlice): [number, number, number, number] => [
        c[0] + (RELEASE_GREEN[0] - c[0]) * d.release,
        c[1] + (RELEASE_GREEN[1] - c[1]) * d.release,
        c[2] + (RELEASE_GREEN[2] - c[2]) * d.release,
        c[3] * d.fade,
      ];

      const contourRings: {
        path: [number, number, number][];
        color: [number, number, number, number];
        width: number;
      }[] = [];
      const cardinalPillars: {
        path: [number, number, number][];
        color: [number, number, number, number];
      }[] = [];
      const groundRingPaths: { path: [number, number, number][]; color: [number, number, number, number] }[] = [];

      for (const sl of activeSlices) {
        const style = getSliceVisualStyle(sl);
        const { lowZ, highZ } = getStratifiedBandZ(sl, verticalScale);
        const outerPoly = sl.polygon_lonlat;
        const corePoly = shrinkPolygonForCore(sl.polygon_lonlat, sl.conformal_margin_km);

        contourRings.push({
          path: closeRing3D(outerPoly, highZ),
          color: tint(style.ceilingLine, sl),
          width: 2.6,
        });
        contourRings.push({
          path: closeRing3D(outerPoly, lowZ),
          color: tint(style.floorLine, sl),
          width: 1.5,
        });
        contourRings.push({
          path: closeRing3D(corePoly, highZ),
          color: tint(style.coreLine, sl),
          width: 1.6,
        });
        groundRingPaths.push({ path: closeRing3D(outerPoly, 120), color: tint(style.groundRing, sl) });

        const n = outerPoly.length;
        for (const frac of [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]) {
          const idx = Math.min(n - 1, Math.floor(frac * n));
          const [lon, lat] = outerPoly[idx];
          cardinalPillars.push({
            path: [
              [lon, lat, lowZ],
              [lon, lat, highZ],
            ],
            color: tint(style.pillarLine, sl),
          });
        }
      }

      if (activeSlices.length > 0) {
        layers.push(
          new PolygonLayer<DisplaySlice>({
            id: "daos-ground-footprint",
            data: activeSlices,
            extruded: false,
            filled: true,
            stroked: false,
            pickable: false,
            getPolygon: (sl) =>
              sl.polygon_lonlat.map(
                ([lon, lat]) => [lon, lat, 120]
              ),
            getFillColor: (sl) => tint(getSliceVisualStyle(sl).groundFill, sl),
          }),
          new PathLayer<{ path: [number, number, number][]; color: [number, number, number, number] }>({
            id: "daos-ground-footprint-rings",
            data: groundRingPaths,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => d.color,
            getWidth: 1.6,
          }),
          new PolygonLayer<DisplaySlice>({
            id: "daos-4d-slices",
            data: activeSlices,
            extruded: true,
            wireframe: false,
            filled: true,
            stroked: false,
            pickable: true,
            getPolygon: (sl) => {
              const { lowZ } = getStratifiedBandZ(sl, verticalScale);
              return sl.polygon_lonlat.map(
                ([lon, lat]) => [lon, lat, lowZ]
              );
            },
            getElevation: (sl) => getStratifiedBandZ(sl, verticalScale).elevZ,
            getFillColor: (sl) => tint(getSliceVisualStyle(sl).outerFill, sl),
            parameters: { depthWriteEnabled: false },
            onHover: (info) => {
              if (info.object) {
                const sl = info.object;
                setHoverInfo({
                  x: info.x,
                  y: info.y,
                  title: `Debris volume · ${sl.band_label}`,
                  lines: [
                    `Window: T+${sl.time_min}–T+${Math.min(60, sl.time_min + 2)} min`,
                    `Area: ${sl.area_km2.toLocaleString()} km² (incl. ±${Math.round(sl.conformal_margin_km)} km margin)`,
                    `Fragments: ${sl.active_fragments}`,
                    `Pc per minute inside: ${sl.peak_risk_pc.toExponential(1)} · at edge: ${sl.boundary_risk_pc.toExponential(1)}`,
                  ],
                });
              } else {
                setHoverInfo(null);
              }
            },
          }),
          new PolygonLayer<DisplaySlice>({
            id: "daos-4d-inner-cores",
            data: activeSlices,
            extruded: true,
            wireframe: false,
            filled: true,
            stroked: false,
            pickable: false,
            getPolygon: (sl) => {
              const { lowZ } = getStratifiedBandZ(sl, verticalScale);
              return shrinkPolygonForCore(sl.polygon_lonlat, sl.conformal_margin_km).map(
                ([lon, lat]) => [lon, lat, lowZ]
              );
            },
            getElevation: (sl) => getStratifiedBandZ(sl, verticalScale).elevZ,
            getFillColor: (sl) => tint(getSliceVisualStyle(sl).innerFill, sl),
            parameters: { depthWriteEnabled: false },
          }),
          new PathLayer<{
            path: [number, number, number][];
            color: [number, number, number, number];
            width: number;
          }>({
            id: "daos-contour-rings",
            data: contourRings,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => d.color,
            getWidth: (d) => d.width,
          }),
          new PathLayer<{
            path: [number, number, number][];
            color: [number, number, number, number];
          }>({
            id: "daos-cardinal-pillars",
            data: cardinalPillars,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => d.color,
            getWidth: 1.3,
          })
        );
      }
      if (reopened.length > 0) {
        layers.push(
          new TextLayer<(typeof reopened)[number]>({
            id: "daos-reopened-labels",
            ...labelCollision(LABEL_PRIORITY.reopened),
            data: reopened,
            pickable: false,
            getPosition: (d) => [d.lon, d.lat, d.upperM * verticalScale],
            getText: (d) => d.text,
            getSize: 11,
            getColor: (d) => [167, 243, 208, 255 * d.alpha],
            getTextAnchor: "middle",
            getAlignmentBaseline: "bottom",
            getPixelOffset: [0, -8],
            fontFamily: "Inter, system-ui, sans-serif",
            background: true,
            getBackgroundColor: (d) => [17, 18, 21, 215 * d.alpha],
            getBorderColor: (d) => [52, 211, 153, 170 * d.alpha],
            getBorderWidth: 1,
            backgroundPadding: [5, 3],
            parameters: OVERLAY_PARAMS,
          })
        );
      }
    }

    // 3. Ghost original paths for rerouted flights (in 4D-DAOS or Compare mode)
    if (viewMode !== "static" && !isGlobeMode && !spotlight) {
      const rerouted = sim.flights.filter((f) => f.daos_status === "REROUTED");
      layers.push(
        new PathLayer<FlightPathResult>({
          id: "flight-ghost-orig-paths",
          data: rerouted,
          pickable: false,
          widthUnits: "pixels",
          getPath: (f): [number, number, number][] =>
            f.original_path_4d.map(([lon, lat, alt]) => [
              lon,
              lat,
              alt * verticalScale,
            ]),
          // Faint: the stretch that met the closures is drawn on its own (3b)
          getColor: [248, 113, 113, 40],
          getWidth: 1.2,
        })
      );

      // 3b. Each move as a decision (utils/rerouteFx.ts): the stretch of the filed route that
      // meets the closures in red, drawn through them, and while the flight would be there, a
      // ghost of it on the filed route tied to where it really is
      const dec = decisionFrame(sim, currentTimeMin, verticalScale, interpolateFlightPose);
      if (dec.conflicts.length > 0) {
        const conflictHover = (info: { x: number; y: number; object?: ConflictSeg }) => {
          if (info.object) {
            setHoverInfo({
              x: info.x,
              y: info.y,
              title: `${info.object.flight.callsign}: why it was moved`,
              lines: conflictLines(info.object),
            });
          } else {
            setHoverInfo(null);
          }
        };
        layers.push(
          new PathLayer<ConflictSeg>({
            id: "flight-conflict-glow",
            data: dec.conflicts.filter((c) => c.live),
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: [248, 113, 113, 70],
            getWidth: 9,
            capRounded: true,
            jointRounded: true,
            parameters: ADDITIVE_PARAMS,
          }),
          new PathLayer<ConflictSeg>({
            id: "flight-conflicts",
            data: dec.conflicts,
            pickable: true,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => (d.live ? [254, 202, 202, 245] : [248, 113, 113, 150]),
            getWidth: (d) => (d.live ? 2.6 : 1.8),
            widthMinPixels: 1.5,
            capRounded: true,
            jointRounded: true,
            // Inside a closure by definition: drawn through it
            parameters: OVERLAY_PARAMS,
            onHover: conflictHover,
          })
        );
      }
      if (dec.ghosts.length > 0) {
        const tethers = dec.ghosts.filter((g) => g.tether !== null);
        layers.push(
          new PathLayer<FiledGhost>({
            id: "flight-filed-tethers",
            data: tethers,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.tether as [number, number, number][],
            getColor: [254, 202, 202, 120],
            getWidth: 1,
            parameters: OVERLAY_PARAMS,
          }),
          new ScatterplotLayer<FiledGhost>({
            id: "flight-filed-ghosts",
            data: dec.ghosts,
            pickable: false,
            radiusUnits: "pixels",
            lineWidthUnits: "pixels",
            filled: true,
            stroked: true,
            getPosition: (d) => d.position,
            getRadius: 6,
            getFillColor: [127, 29, 29, 120],
            getLineColor: [254, 202, 202, 235],
            getLineWidth: 1.4,
            parameters: OVERLAY_PARAMS,
          }),
          new TextLayer<FiledGhost>({
            id: "flight-filed-ghost-labels",
            ...labelCollision(LABEL_PRIORITY.filedGhost),
            data: dec.ghosts.slice(0, 8),
            pickable: false,
            getPosition: (d) => d.position,
            getText: () => "FILED",
            getSize: 9,
            getColor: [254, 202, 202, 235],
            getTextAnchor: "end",
            getAlignmentBaseline: "center",
            getPixelOffset: [-10, 0],
            fontFamily: "JetBrains Mono, monospace",
            fontWeight: 700,
            background: true,
            getBackgroundColor: [40, 10, 12, 200],
            backgroundPadding: [3, 1],
            parameters: OVERLAY_PARAMS,
          })
        );
      }
    }

    // 4. Subtle Airway Guide Lines (prominent for rerouted/selected, faint for clear flights)
    layers.push(
      new PathLayer<FlightPathResult>({
        id: "flight-active-paths",
        data: spotlight ? sim.flights.filter((f) => f.callsign === selectedCallsign) : sim.flights,
        pickable: true,
        widthUnits: "pixels",
        getPath: (f): [number, number, number][] => {
          const src = viewMode === "static" ? f.original_path_4d : f.daos_path_4d;
          return src.map(([lon, lat, alt]) => [lon, lat, alt * verticalScale]);
        },
        getColor: (f) => {
          const dimmed = selectedCallsign && selectedCallsign !== f.callsign;
          const alphaScale = dimmed ? 0.25 : 1.0;
          if (viewMode === "static") {
            if (selectedCallsign === f.callsign) return [56, 189, 248, 255];
            return f.static_status === "BLOCKED"
              ? [239, 68, 68, Math.round(135 * alphaScale)]
              : [16, 185, 129, Math.round(42 * alphaScale)];
          }
          // Per point from here on (one colour per vertex for every route in this layer)
          if (selectedCallsign === f.callsign) return f.daos_path_4d.map(() => [56, 189, 248, 255] as [number, number, number, number]);
          // The plan's moves stand out only where the flight is about to fly; the rest of its
          // hour stays faint, so a dozen moved routes no longer cross the whole scene
          const [rgb, base, peak]: [[number, number, number], number, number] =
            f.daos_status === "REROUTED"
              ? [[251, 191, 36], 60, 200]
              : f.daos_status === "HELD"
              ? [[244, 63, 94], 60, 200]
              : f.static_status === "BLOCKED"
              ? [[16, 185, 129], 34, 120]
              : [[52, 211, 153], 26, 26];
          return routeAlphas(f.daos_path_4d, currentTimeMin, base, peak).map(
            (a) => [rgb[0], rgb[1], rgb[2], Math.round(a * alphaScale)] as [number, number, number, number]
          );
        },
        getWidth: (f) => (selectedCallsign === f.callsign ? 3.5 : f.daos_status === "REROUTED" ? 1.8 : 1.0),
        onClick: (info) => {
          if (info.object) {
            onSelectCallsign(
              selectedCallsign === info.object.callsign ? null : info.object.callsign
            );
          }
        },
        updateTriggers: {
          getColor: [viewMode, selectedCallsign, currentTimeMin],
          getWidth: [selectedCallsign],
          getPath: [viewMode, verticalScale],
        },
      })
    );

    // 4B. Glowing 8-Minute Contrails Trailing Active Airborne Aircraft
    const contrails = sim.flights
      .map((f) => {
        const src = viewMode === "static" ? f.original_path_4d : f.daos_path_4d;
        const trail = sliceContrailPath(src, currentTimeMin, 8.0, verticalScale);
        if (trail.length < 2) return null;
        return { flight: f, trail };
      })
      .filter((x): x is { flight: FlightPathResult; trail: [number, number, number][] } => x !== null);

    if (contrails.length > 0 && !spotlight) {
      layers.push(
        new PathLayer<{ flight: FlightPathResult; trail: [number, number, number][] }>({
          id: "flight-contrails",
          data: contrails,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.trail,
          getColor: (d) => {
            const f = d.flight;
            if (selectedCallsign === f.callsign) return [125, 211, 252, 255];
            if (viewMode === "static") {
              return f.static_status === "BLOCKED" ? [248, 113, 113, 225] : [52, 211, 153, 165];
            }
            if (f.daos_status === "REROUTED") return [253, 224, 71, 235];
            if (f.daos_status === "HELD") return [251, 113, 133, 235];
            return [52, 211, 153, 200];
          },
          getWidth: (d) => (selectedCallsign === d.flight.callsign ? 4.2 : 2.5),
          updateTriggers: {
            getColor: [viewMode, selectedCallsign],
          },
        })
      );
    }

    // 5. Directional Aircraft Icons interpolated at currentTimeMin
    const aircraftMarkers = sim.flights
      .map((f) => {
        const src = viewMode === "static" ? f.original_path_4d : f.daos_path_4d;
        const pose = interpolateFlightPose(src, currentTimeMin, verticalScale);
        if (!pose) return null;
        return {
          flight: f,
          position: pose.position,
          bearingDeg: pose.bearingDeg,
          altM: pose.altM,
          climbDir: pose.climbDir,
        };
      })
      .filter(
        (
          x
        ): x is {
          flight: FlightPathResult;
          position: [number, number, number];
          bearingDeg: number;
          altM: number;
          climbDir: "↑" | "↓" | "";
        } => x !== null
      );

    const visibleAircraftMarkers = globeVisible
      ? aircraftMarkers.filter((m) =>
          globeVisible(m.position[0], m.position[1], m.position[2])
        )
      : aircraftMarkers;

    // 5A. Maneuver Highlight Halos around active Rerouted / Held / Selected Aircraft
    const maneuverHalos = visibleAircraftMarkers.filter(
      (m) =>
        selectedCallsign === m.flight.callsign ||
        (viewMode !== "static" &&
          !spotlight &&
          (m.flight.daos_status === "REROUTED" || m.flight.daos_status === "HELD"))
    );
    if (maneuverHalos.length > 0) {
      layers.push(
        new ScatterplotLayer<(typeof aircraftMarkers)[number]>({
          id: "maneuver-halos",
          data: maneuverHalos,
          pickable: false,
          radiusUnits: "pixels",
          filled: false,
          stroked: true,
          getPosition: (d) => d.position,
          getRadius: (d) => (selectedCallsign === d.flight.callsign ? 16 : 12),
          getLineColor: (d) =>
            selectedCallsign === d.flight.callsign
              ? [56, 189, 248, 220]
              : d.flight.daos_status === "HELD"
              ? [244, 63, 94, 210]
              : [251, 191, 36, 200],
          lineWidthMinPixels: 1.5,
        })
      );
    }

    // 5B. Vertical Altitude Stems when tilted toward horizontal view (>= 55°)
    if (cameraPitch >= 55 && !isGlobeMode && visibleAircraftMarkers.length > 0) {
      layers.push(
        new PathLayer<{ flight: FlightPathResult; position: [number, number, number] }>({
          id: "aircraft-altitude-stems",
          data: visibleAircraftMarkers,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d): [number, number, number][] => [
            [d.position[0], d.position[1], 0],
            d.position,
          ],
          getColor: (d) => {
            const f = d.flight;
            if (selectedCallsign === f.callsign) return [56, 189, 248, 175];
            if (viewMode === "static") {
              return f.static_status === "BLOCKED" ? [239, 68, 68, 95] : [16, 185, 129, 65];
            }
            if (f.daos_status === "REROUTED") return [251, 191, 36, 125];
            if (f.daos_status === "HELD") return [244, 63, 94, 110];
            return [16, 185, 129, 75];
          },
          getWidth: 1.1,
        })
      );
    }

    // 5C. Live ATC Radar Data-Blocks for Rerouted, Held, & Selected Aircraft
    if (maneuverHalos.length > 0) {
      layers.push(
        new TextLayer<(typeof aircraftMarkers)[number]>({
          id: "atc-flight-tags",
          ...labelCollision<{ flight: { callsign: string; daos_status: string } }>((d) =>
            d.flight.callsign === selectedCallsign
              ? LABEL_PRIORITY.selectedFlight
              : d.flight.daos_status === "HELD"
              ? LABEL_PRIORITY.heldFlight
              : LABEL_PRIORITY.flight
          ),
          data: maneuverHalos.slice(0, 18),
          pickable: false,
          billboard: true,
          sizeUnits: "pixels",
          getPosition: (d) => d.position,
          getPixelOffset: [16, -12],
          getText: (d) => {
            const fl = Math.round(d.altM / 30.48 / 10) * 10;
            const f = d.flight;
            if (d.climbDir) return `${f.callsign} FL${fl}${d.climbDir}`;
            // The move and what it costs: "DETOUR +2 MIN", "HOLD 12 MIN"
            const tag = viewMode === "static" ? null : decisionTag(f);
            if (tag) return `${f.callsign} ${tag}`;
            if (f.daos_status === "HELD") return `${f.callsign} HOLD`;
            return `${f.callsign} FL${fl}`;
          },
          getSize: 9.5,
          getColor: (d) =>
            selectedCallsign === d.flight.callsign
              ? [125, 211, 252, 255]
              : d.flight.daos_status === "HELD"
              ? [253, 164, 175, 245]
              : [253, 224, 71, 245],
          fontFamily: "JetBrains Mono, monospace",
          fontWeight: 700,
          background: true,
          getBackgroundColor: [6, 11, 24, 195],
          backgroundPadding: [4, 2],
          getBorderColor: [56, 189, 248, 90],
          getBorderWidth: 1,
        })
      );
    }

    const jetScaleMeters = Math.max(5500, Math.min(130000, 18000 * Math.pow(2, 5.7 - mapZoom)));
    const resolveJetColor = (
      f: FlightPathResult,
      alphaOverride?: number
    ): [number, number, number, number] => {
      if (selectedCallsign === f.callsign) {
        return [56, 189, 248, alphaOverride ?? 255];
      }
      const a = alphaOverride ?? (selectedCallsign || spotlight ? 125 : 250);
      // Before the breakup no plan has been issued: every flight is still on its filed route
      if (climbing) return [16, 185, 129, a];
      if (viewMode === "static") {
        return f.static_status === "BLOCKED" ? [239, 68, 68, a] : [16, 185, 129, a];
      }
      if (f.daos_status === "REROUTED") return [251, 191, 36, a];
      if (f.daos_status === "HELD") return [244, 63, 94, a];
      return [16, 185, 129, a];
    };

    layers.push(
      new ScatterplotLayer<{
        flight: FlightPathResult;
        position: [number, number, number];
        bearingDeg: number;
      }>({
        id: "aircraft-nav-beacons",
        data: visibleAircraftMarkers,
        pickable: false,
        radiusUnits: "pixels",
        getPosition: (d) => d.position,
        getRadius: (d) => (selectedCallsign === d.flight.callsign ? 5.2 : 3.2),
        getFillColor: (d) => resolveJetColor(d.flight, 190),
        updateTriggers: {
          getFillColor: [viewMode, selectedCallsign, climbing],
          getRadius: [selectedCallsign],
        },
      }),
      new SimpleMeshLayer<{
        flight: FlightPathResult;
        position: [number, number, number];
        bearingDeg: number;
      }>({
        id: "live-aircraft-3d-jets",
        data: visibleAircraftMarkers,
        mesh: JET_MESH,
        pickable: true,
        sizeScale: jetScaleMeters,
        getPosition: (d) => d.position,
        getOrientation: (d) => [0, -d.bearingDeg, 0],
        getScale: (d) =>
          selectedCallsign === d.flight.callsign ? [1.38, 1.38, 1.38] : [1, 1, 1],
        getColor: (d) => resolveJetColor(d.flight),
        onClick: (info) => {
          if (info.object) {
            const cs = info.object.flight.callsign;
            onSelectCallsign(selectedCallsign === cs ? null : cs);
          }
        },
        onHover: (info) => {
          if (info.object) {
            const f = info.object.flight;
            setHoverInfo({
              x: info.x,
              y: info.y,
              title: `${f.callsign} (${f.aircraft_type}) · ${f.origin} → ${f.destination}`,
              lines: climbing
                ? [`FL${f.cruise_fl} · on its filed route`, "No plan yet: the breakup has not happened"]
                : [
                `FL${f.cruise_fl} · static: ${f.static_status.toLowerCase()} · dynamic: ${f.daos_status.toLowerCase()}`,
                f.reroute_note,
                `Pc: ${f.unmitigated_risk_pc.toExponential(1)} unmitigated → ${f.max_risk_pc.toExponential(1)}`,
                `Saved vs static: ${f.delay_saved_min} min · $${f.cost_saved_usd.toLocaleString()}`,
                  ],
            });
          } else {
            setHoverInfo(null);
          }
        },
        updateTriggers: {
          getColor: [viewMode, selectedCallsign, climbing],
          getScale: [selectedCallsign],
        },
      })
    );

    // 5C. Near-misses the plan avoids: where a flight on its filed route would have come
    // within 5 NM and 1,000 ft of debris on the independent run (the safety check). A
    // marker stays all hour; around the moment, the flight flies its filed route as a ghost
    // inside its separation bubble, and the fragment flashes in it
    if (nearMisses && nearMisses.length > 0 && viewMode !== "static" && !isGlobeMode) {
      const flightsBy = new Map(sim.flights.map((f) => [f.callsign, f]));
      const focusCs = nearMissFocus?.callsign ?? null;
      const smooth01 = (x: number) => {
        const t = Math.max(0, Math.min(1, x));
        return t * t * (3 - 2 * t);
      };
      type Pos3 = [number, number, number];
      type NearMissGhost = { nm: NearMiss; pos: Pos3; bearingDeg: number; trail: Pos3[]; a: number; flash: number };
      const ghosts: NearMissGhost[] = [];
      const filedStretches: { nm: NearMiss; path: Pos3[] }[] = [];
      for (const nm of nearMisses) {
        const f = flightsBy.get(nm.callsign);
        if (!f) continue;
        // The stretch of the filed route leading into the near-miss
        const stretch = sliceContrailPath(f.original_path_4d, nm.time_min + 1.5, 9, verticalScale);
        if (stretch.length >= 2) filedStretches.push({ nm, path: stretch });
        const dt = currentTimeMin - nm.time_min;
        if (dt < -NEAR_MISS_LEAD_MIN || dt > NEAR_MISS_TAIL_MIN) continue;
        const pose = interpolateFlightPose(f.original_path_4d, currentTimeMin, verticalScale);
        if (!pose) continue;
        const a =
          dt < 0 ? smooth01((dt + NEAR_MISS_LEAD_MIN) / 1.2) : 1 - smooth01((dt - (NEAR_MISS_TAIL_MIN - 1.2)) / 1.2);
        ghosts.push({
          nm,
          pos: pose.position,
          bearingDeg: pose.bearingDeg,
          trail: sliceContrailPath(f.original_path_4d, currentTimeMin, 5, verticalScale),
          a,
          flash: Math.exp(-Math.abs(dt) / 0.35),
        });
      }
      const red = (nm: NearMiss): [number, number, number] =>
        nearMissKept(nm) ? [239, 68, 68] : [248, 113, 113];

      layers.push(
        new PathLayer<{ nm: NearMiss; path: Pos3[] }>({
          id: "near-miss-filed-routes",
          data: filedStretches,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: (d) => [...red(d.nm), d.nm.callsign === focusCs ? 170 : 95] as [number, number, number, number],
          getWidth: (d) => (d.nm.callsign === focusCs ? 2.2 : 1.5),
          // Drawn through the closure volumes: the near-misses happen inside them
          parameters: OVERLAY_PARAMS,
          updateTriggers: { getColor: [focusCs], getWidth: [focusCs] },
        })
      );

      if (ghosts.length > 0) {
        const debris = ghosts.filter((g) => g.flash > 0.05);
        const reducedMotion = prefersReducedMotion();
        layers.push(
          new ScatterplotLayer<NearMissGhost>({
            id: "near-miss-bubbles",
            data: ghosts,
            pickable: false,
            radiusUnits: "meters",
            getPosition: (g) => g.pos,
            getRadius: SEPARATION_M,
            filled: true,
            getFillColor: (g) => [...red(g.nm), (16 + 80 * g.flash) * g.a] as [number, number, number, number],
            stroked: true,
            lineWidthUnits: "pixels",
            getLineWidth: 1.6,
            getLineColor: (g) => [252, 165, 165, 215 * g.a],
            parameters: OVERLAY_PARAMS,
          }),
          new PathLayer<NearMissGhost>({
            id: "near-miss-ghost-trails",
            data: ghosts.filter((g) => g.trail.length >= 2),
            pickable: false,
            widthUnits: "pixels",
            getPath: (g) => g.trail,
            getColor: (g) => [252, 165, 165, 150 * g.a],
            getWidth: 2.2,
            parameters: OVERLAY_PARAMS,
          }),
          new SimpleMeshLayer<NearMissGhost>({
            id: "near-miss-ghost-jets",
            data: ghosts,
            mesh: JET_MESH,
            pickable: false,
            sizeScale: jetScaleMeters,
            getPosition: (g) => g.pos,
            getOrientation: (g) => [0, -g.bearingDeg, 0],
            getColor: (g) => [252, 165, 165, 175 * g.a],
            parameters: OVERLAY_PARAMS,
          })
        );
        if (debris.length > 0) {
          layers.push(
            new PathLayer<NearMissGhost>({
              id: "near-miss-links",
              data: debris,
              pickable: false,
              widthUnits: "pixels",
              getPath: (g) => [g.pos, [g.nm.debris_lon, g.nm.debris_lat, g.nm.debris_alt_m * verticalScale]],
              getColor: (g) => [255, 255, 255, 190 * g.flash * g.a],
              getWidth: 1.2,
              parameters: OVERLAY_PARAMS,
            }),
            new IconLayer<NearMissGhost>({
              id: "near-miss-debris-glow",
              data: debris,
              pickable: false,
              billboard: true,
              iconAtlas: FX_ATLAS_URL,
              iconMapping: FX_ICON_MAPPING,
              sizeUnits: "pixels",
              getPosition: (g) => [g.nm.debris_lon, g.nm.debris_lat, g.nm.debris_alt_m * verticalScale],
              getIcon: () => "glow",
              // Reduce motion: the glow fades but does not swell
              getSize: (g) => (reducedMotion ? 14 : 14 + 30 * g.flash),
              getColor: (g) => [255, 196, 130, 255 * g.flash * g.a],
              parameters: ADDITIVE_PARAMS,
            }),
            new ScatterplotLayer<NearMissGhost>({
              id: "near-miss-debris",
              data: debris,
              pickable: false,
              radiusUnits: "pixels",
              getPosition: (g) => [g.nm.debris_lon, g.nm.debris_lat, g.nm.debris_alt_m * verticalScale],
              getRadius: 3,
              getFillColor: (g) => [255, 246, 232, 255 * Math.min(1, g.flash * 2) * g.a],
              stroked: true,
              lineWidthUnits: "pixels",
              getLineWidth: 1,
              getLineColor: (g) => [24, 22, 20, 200 * Math.min(1, g.flash * 2) * g.a],
              parameters: OVERLAY_PARAMS,
            })
          );
        }
        // One label at a time, as near-misses cluster: the one picked, else the one closest
        // to its moment
        const labelled =
          ghosts.find((g) => g.nm.callsign === focusCs) ??
          ghosts.reduce((best, g) =>
            Math.abs(currentTimeMin - g.nm.time_min) < Math.abs(currentTimeMin - best.nm.time_min) ? g : best
          );
        layers.push(
          new TextLayer<NearMissGhost>({
            id: "near-miss-labels",
            ...labelCollision(LABEL_PRIORITY.nearMiss),
            // deck.gl's default font atlas is ASCII only
            data: [labelled],
            pickable: false,
            getPosition: (g) => g.pos,
            getText: (g) =>
              `${g.nm.callsign} on its filed route\n${fmtMiss(g.nm.miss_km)} from debris at ${fmtSimTime(g.nm.time_min)}\n${nearMissPlanText(g.nm)}`,
            getSize: 11,
            lineHeight: 1.25,
            getColor: (g) => [254, 202, 202, 255 * g.a],
            getTextAnchor: "middle",
            getAlignmentBaseline: "bottom",
            getPixelOffset: [0, -30],
            fontFamily: "Inter, system-ui, sans-serif",
            background: true,
            getBackgroundColor: (g) => [17, 18, 21, 220 * g.a],
            getBorderColor: (g) => [...red(g.nm), 170 * g.a] as [number, number, number, number],
            getBorderWidth: 1,
            backgroundPadding: [6, 4],
            parameters: OVERLAY_PARAMS,
          })
        );
      }

      layers.push(
        new ScatterplotLayer<NearMiss>({
          id: "near-miss-markers",
          data: nearMisses.filter((nm) => flightsBy.has(nm.callsign)),
          pickable: true,
          radiusUnits: "pixels",
          getPosition: (nm) => [nm.lon, nm.lat, nm.alt_m * verticalScale],
          getRadius: (nm) => (nm.callsign === focusCs ? 7.5 : 5.5),
          filled: true,
          getFillColor: (nm) => [...red(nm), 80] as [number, number, number, number],
          stroked: true,
          lineWidthUnits: "pixels",
          getLineWidth: 1.6,
          getLineColor: (nm) => [...red(nm), 240] as [number, number, number, number],
          parameters: OVERLAY_PARAMS,
          onClick: (info) => {
            if (info.object && onFocusNearMiss) onFocusNearMiss(info.object.callsign);
          },
          onHover: (info) => {
            if (info.object) {
              const nm = info.object;
              setHoverInfo({
                x: info.x,
                y: info.y,
                title: `${nm.callsign}: near-miss on its filed route`,
                lines: [
                  `${fmtMiss(nm.miss_km)} from debris at ${fmtSimTime(nm.time_min)}, FL${Math.round(nm.alt_m / 30.48 / 10) * 10}`,
                  nearMissPlanText(nm),
                  "On a Monte Carlo run the plan never saw. Click to play it.",
                ],
              });
            } else {
              setHoverInfo(null);
            }
          },
          updateTriggers: { getRadius: [focusCs] },
        })
      );
    }

    // 6. Winds by height: streaks flowing with the wind at each band's middle height and at
    // 20 km, over where the debris falls; the sheets turning with height is the shear that
    // drifts it (utils/windFlow.ts)
    if (!spotlight && !isGlobeMode) {
      const wind = windFlowFrame(sim, currentTimeMin, windSpeedMultiplier, windDirOffsetDeg, verticalScale);
      if (wind.streaks.length > 0) {
        layers.push(
          new PathLayer<WindStreak>({
            id: "wind-flow",
            data: wind.streaks,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => d.color,
            getWidth: 2,
            capRounded: true,
            parameters: ADDITIVE_PARAMS,
          }),
          new TextLayer<{ position: [number, number, number]; text: string }>({
            id: "wind-flow-labels",
            ...labelCollision(LABEL_PRIORITY.wind),
            data: wind.labels,
            pickable: false,
            getPosition: (d) => d.position,
            getText: (d) => d.text,
            getSize: 9.5,
            getColor: [186, 230, 253, 210],
            getTextAnchor: "end",
            getAlignmentBaseline: "center",
            getPixelOffset: [-6, 0],
            fontFamily: "JetBrains Mono, monospace",
            fontWeight: 600,
            background: true,
            getBackgroundColor: [17, 18, 21, 170],
            backgroundPadding: [4, 2],
          })
        );
      }
    }

    // 7. The path to the breakup. A launch anomaly climbs from its pad (utils/ascentFx.ts):
    // while the climb plays, a smoke trail, a glowing exhaust streak and the flame at its head;
    // afterwards the trail it left, fading. A reentry: the plasma arc of its descent.
    const ascent = sim.ascent && sim.ascent.points.length >= 2 ? sim.ascent : null;
    if (ascent && climbing && ascentSec != null) {
      const af = ascentFrame(ascent, ascentSec, verticalScale);
      layers.push(
        new IconLayer<FxSprite>({
          id: "ascent-pad-smoke",
          data: af.padSmoke,
          pickable: false,
          billboard: true,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "pixels",
          getPosition: (d) => d.position,
          getIcon: (d) => d.icon,
          getSize: (d) => d.sizePx,
          getColor: (d) => d.color,
        }),
        new PathLayer<[number, number, number][]>({
          id: "ascent-smoke-trail",
          // Face the camera: the climb is near vertical, and a path widened along the ground has no width
          billboard: true,
          data: af.smoke.length >= 2 ? [af.smoke] : [],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [226, 232, 240, 105],
          getWidth: 4.5,
          capRounded: true,
          jointRounded: true,
          // The closures, not yet faded in at T+0, would hide it behind them
          parameters: OVERLAY_PARAMS,
        }),
        new PathLayer<[number, number, number][]>({
          id: "ascent-exhaust",
          billboard: true,
          data: af.exhaust.length >= 2 ? [af.exhaust] : [],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [251, 146, 60, 190],
          getWidth: 3.4,
          capRounded: true,
          jointRounded: true,
          parameters: ADDITIVE_PARAMS,
        }),
        new PathLayer<[number, number, number][]>({
          id: "ascent-flame",
          billboard: true,
          data: af.flame.length >= 2 ? [af.flame] : [],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [255, 245, 230, 240],
          getWidth: 1.8,
          capRounded: true,
          parameters: ADDITIVE_PARAMS,
        }),
        new IconLayer<FxSprite>({
          id: "ascent-glow",
          data: af.glow,
          pickable: false,
          billboard: true,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "pixels",
          getPosition: (d) => d.position,
          getIcon: (d) => d.icon,
          getSize: (d) => d.sizePx,
          getAngle: (d) => d.angle ?? 0,
          getColor: (d) => d.color,
          parameters: ADDITIVE_PARAMS,
        }),
        new TextLayer<{ position: [number, number, number]; text: string; small: boolean }>({
          id: "ascent-labels",
          ...labelCollision(LABEL_PRIORITY.ascent),
          data: [
            { position: af.head, text: af.label, small: false },
            ...(ascent.launch_site ? [{ position: af.pad, text: ascent.launch_site, small: true }] : []),
          ],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: (d) => (d.small ? 10 : 11.5),
          getColor: (d) => (d.small ? [203, 213, 225, 220] : [254, 215, 170, 255]),
          getTextAnchor: "start",
          getAlignmentBaseline: "center",
          getPixelOffset: (d) => (d.small ? [10, 10] : [16, 0]),
          fontFamily: "JetBrains Mono, monospace",
          fontWeight: 600,
          background: true,
          getBackgroundColor: [17, 18, 21, 200],
          backgroundPadding: [5, 3],
          parameters: OVERLAY_PARAMS,
        })
      );
    } else if (ascent) {
      // The trail the climb left: a faint contrail from the pad to the breakup
      const trail = [ascentPath(ascent, verticalScale)];
      layers.push(
        new PathLayer<[number, number, number][]>({
          id: "ascent-trail",
          billboard: true,
          data: trail,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [226, 232, 240, 55],
          getWidth: 3.2,
          capRounded: true,
          jointRounded: true,
          parameters: OVERLAY_PARAMS,
        }),
        new PathLayer<[number, number, number][]>({
          id: "ascent-trail-core",
          billboard: true,
          data: trail,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [254, 215, 170, 120],
          getWidth: 1,
          parameters: OVERLAY_PARAMS,
        })
      );
    } else if (sim.rocket_trajectory && sim.rocket_trajectory.length >= 2) {
      const arcData = [
        sim.rocket_trajectory.map(([lon, lat, alt]) => [lon, lat, alt * verticalScale]),
      ];
      layers.push(
        new PathLayer<[number, number, number][]>({
          id: "rocket-pre-breakup-glow",
          data: arcData,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [244, 63, 94, 48],
          getWidth: 7.5,
        }),
        new PathLayer<[number, number, number][]>({
          id: "rocket-pre-breakup-arc",
          data: arcData,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [251, 113, 133, 215],
          getWidth: 2.6,
        }),
        new PathLayer<[number, number, number][]>({
          id: "rocket-pre-breakup-core",
          data: arcData,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [255, 241, 242, 240],
          getWidth: 1.2,
        })
      );
    }

    // 7b. Reentry window: the stretch of ground track where the breakup can happen, closing in
    // as the breakup is seen (utils/reentryWindowFx.ts). Lavender so it does not read as a
    // reroute (amber) or a closure (red), and drawn over the hazard volumes, which would
    // otherwise hide the part of the track inside them.
    const rw = sim.reentry_window;
    if (rw && rw.half_width_min > 0 && rw.track_lonlat.length === 3) {
      const wf = reentryWindowFrame(rw, currentTimeMin, 600 * verticalScale);
      const onTop = { depthCompare: "always" as const };
      layers.push(
        new PathLayer<[number, number, number][]>({
          id: "reentry-window-ruled-out",
          data: wf.ruledOut ? [wf.ruledOut] : [],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [196, 181, 253, 80],
          getWidth: 1.5,
          parameters: onTop,
        }),
        new PathLayer<[number, number, number][]>({
          id: "reentry-window-corridor",
          data: wf.open ? [wf.open] : [],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [196, 181, 253, 40],
          getWidth: 14,
          capRounded: true,
          parameters: onTop,
        }),
        new PathLayer<[number, number, number][]>({
          id: "reentry-window-track",
          data: wf.open ? [wf.open] : [],
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [196, 181, 253, 235],
          getWidth: 2.5,
          parameters: onTop,
        }),
        new ScatterplotLayer<{ position: [number, number, number]; k: number }>({
          id: "reentry-window-pulse",
          data: wf.pulse ? [wf.pulse] : [],
          pickable: false,
          radiusUnits: "pixels",
          lineWidthUnits: "pixels",
          filled: false,
          stroked: true,
          getPosition: (d) => d.position,
          getRadius: (d) => 6 + 54 * Math.sqrt(d.k),
          getLineWidth: (d) => 2.5 * (1 - d.k) + 0.5,
          getLineColor: (d) => [221, 214, 254, Math.round(230 * (1 - d.k))],
          parameters: onTop,
        }),
        new ScatterplotLayer<[number, number, number]>({
          id: "reentry-window-ends",
          data: wf.ends,
          pickable: false,
          radiusUnits: "pixels",
          getPosition: (d) => d,
          getRadius: 5,
          getFillColor: [196, 181, 253, 240],
          parameters: onTop,
        }),
        new TextLayer<{ position: [number, number, number]; text: string }>({
          id: "reentry-window-label",
          ...labelCollision(LABEL_PRIORITY.reentryWindow),
          // Under the breakup marker: the window ends are often off-screen
          data: [wf.label],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 11,
          getColor: [236, 236, 238, 235],
          // Extends right of the marker, away from the left-hand panel
          getTextAnchor: "start",
          getPixelOffset: [12, 20],
          fontFamily: "Inter, system-ui, sans-serif",
          background: true,
          getBackgroundColor: [17, 18, 21, 215],
          getBorderColor: [196, 181, 253, 160],
          getBorderWidth: 1,
          backgroundPadding: [5, 3],
          parameters: onTop,
        })
      );
    }

    // 7c. Tracked object: every pass it flies in its reentry window (hours to days), any of
    // which it may come down on. Same lavender as the final-pass window, fading away from the
    // nominal time. Split where it crosses the antimeridian or goes behind the globe.
    if (watchTrack && watchTrack.points.length > 1) {
      const half = Math.max(1, watchTrack.window_half_min);
      const z = 600 * verticalScale;
      const segs: { path: [number, number, number][]; alpha: number }[] = [];
      let cur: [number, number, number][] = [];
      let dtSum = 0;
      const flush = () => {
        if (cur.length > 1) {
          const near = 1 - Math.min(1, dtSum / cur.length / half);
          segs.push({ path: cur, alpha: Math.round(70 + 170 * near * near) });
        }
        cur = [];
        dtSum = 0;
      };
      let prevLon: number | null = null;
      for (const [lon, lat, dt] of watchTrack.points) {
        const visible = !globeVisible || globeVisible(lon, lat, z);
        if (!visible || (prevLon !== null && Math.abs(lon - prevLon) > 180) || cur.length >= 24) {
          const last = cur[cur.length - 1];
          flush();
          // Keep chunks joined unless the track jumped or went out of sight
          if (visible && last && prevLon !== null && Math.abs(lon - prevLon) <= 180) cur.push(last);
        }
        prevLon = lon;
        if (!visible) continue;
        cur.push([lon, lat, z]);
        dtSum += Math.abs(dt);
      }
      flush();
      const [nLon, nLat] = watchTrack.nominal_lonlat;
      const name = sim.scenario.name.split(" · ")[0];
      const rwT = sim.reentry_window;
      const nominalUtc =
        rwT?.opens_utc != null
          ? new Date(new Date(rwT.opens_utc).getTime() + rwT.nominal_min * 60000)
          : null;
      // Breakup fragments can come down minutes after the breakup: their windows are seconds wide
      const rawHalf = watchTrack.window_half_min;
      const halfH = rawHalf / 60;
      const spanText =
        rawHalf < 1
          ? `${Math.max(1, Math.round(rawHalf * 60))} s`
          : rawHalf < 90
          ? `${Math.round(rawHalf)} min`
          : halfH < 48
          ? `${Math.round(halfH)} h`
          : `${(halfH / 24).toFixed(1)} days`;
      // "17 Dec 16:37 UTC"; the year is left out
      const whenText = nominalUtc
        ? `${nominalUtc.toUTCString().slice(5, 11)} ${nominalUtc.toUTCString().slice(17, 22)} UTC +/-${spanText}`
        : `+/-${spanText}`;
      layers.push(
        new PathLayer<{ path: [number, number, number][]; alpha: number }>({
          id: "tracked-window-passes",
          data: segs,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: (d) => [196, 181, 253, d.alpha],
          getWidth: 1.8,
          parameters: { depthCompare: "always" as const },
        }),
        new TextLayer<{ position: [number, number, number]; text: string }>({
          id: "tracked-window-label",
          ...labelCollision(LABEL_PRIORITY.trackedWindow),
          data: [
            {
              position: [nLon, nLat, z],
              text: `${name}: nominal reentry ${whenText}`,
            },
          ],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 11,
          getColor: [236, 236, 238, 235],
          getTextAnchor: "start",
          getPixelOffset: [12, -22],
          fontFamily: "Inter, system-ui, sans-serif",
          background: true,
          getBackgroundColor: [17, 18, 21, 215],
          getBorderColor: [196, 181, 253, 110],
          getBorderWidth: 1,
          backgroundPadding: [5, 3],
          parameters: { depthCompare: "always" as const },
        })
      );
    }

    // 7d. Tracking sensors: the telemetry station and range radar on the ground and the
    // infrared satellite above, linked to the climbing vehicle and then the debris cloud. One
    // switched off in Controls reads NO TRACK (utils/sensorFx.ts)
    if (sensors && !spotlight && !isGlobeMode) {
      const head = climbing && ascent && ascentSec != null ? ascentFrame(ascent, ascentSec, verticalScale).head : null;
      const sf = sensorFrame(sim, sensors, currentTimeMin, verticalScale, head);
      layers.push(
        new PolygonLayer<SensorFan>({
          id: "sensor-fans",
          data: sf.fans,
          pickable: false,
          stroked: false,
          getPolygon: (d) => d.polygon,
          getFillColor: (d) => d.color,
          parameters: OVERLAY_PARAMS,
        }),
        new PathLayer<SensorPath>({
          id: "sensor-link-glow",
          billboard: true,
          data: sf.glow,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: (d) => d.color,
          getWidth: (d) => d.width,
          capRounded: true,
          parameters: ADDITIVE_PARAMS,
        }),
        new PathLayer<SensorPath>({
          id: "sensor-links",
          billboard: true,
          data: sf.links,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: (d) => d.color,
          getWidth: (d) => d.width,
          capRounded: true,
          parameters: OVERLAY_PARAMS,
        }),
        new ScatterplotLayer<SensorSite>({
          id: "sensor-sites",
          data: sf.sites,
          pickable: true,
          billboard: true,
          radiusUnits: "pixels",
          lineWidthUnits: "pixels",
          stroked: true,
          getPosition: (d) => d.position,
          getRadius: 4.5,
          getLineWidth: 1.6,
          getFillColor: (d) => (d.locked ? [45, 212, 191, 235] : [82, 82, 91, 220]),
          getLineColor: (d) => (d.locked ? [204, 251, 241, 255] : [248, 113, 113, 220]),
          parameters: OVERLAY_PARAMS,
          onHover: (info: { x: number; y: number; object?: SensorSite }) => {
            const d = info.object;
            if (d) {
              const s = SENSOR_INFO[d.key];
              setHoverInfo({
                x: info.x,
                y: info.y,
                title: `${s.name} (representative site)`,
                lines: [
                  s.what,
                  `Position error ${s.sigmaKm.toFixed(1)} km (1 sigma)`,
                  d.locked ? "Locked: fused into the plan" : "No track: the plan's volumes widen without it",
                ],
              });
            } else {
              setHoverInfo(null);
            }
          },
        }),
        new TextLayer<{ position: [number, number, number]; text: string; locked: boolean; left: boolean }>({
          id: "sensor-labels",
          ...labelCollision(LABEL_PRIORITY.sensor),
          data: [...sf.sites.map((d) => ({ position: d.position, text: d.text, locked: d.locked, left: false })), ...sf.labels],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 9.5,
          getColor: (d) => (d.locked ? [153, 246, 228, 235] : [252, 165, 165, 230]),
          getTextAnchor: (d) => (d.left ? "end" : "start"),
          getAlignmentBaseline: "center",
          getPixelOffset: (d) => (d.left ? [-10, 0] : [10, 0]),
          fontFamily: "JetBrains Mono, monospace",
          fontWeight: 600,
          background: true,
          getBackgroundColor: [17, 18, 21, 190],
          backgroundPadding: [4, 2],
          parameters: OVERLAY_PARAMS,
        })
      );
    }

    // 8. Where pieces land, a splash on the water (fragment_events; utils/fragmentFx.ts).
    // The falling fragments themselves (9a) are coloured by heat: white-hot while high and
    // fast, cooling through orange to grey debris as drag slows them
    const fxZoom = Math.max(0.25, Math.min(3, Math.pow(2, (mapZoom - 5.7) * 0.8)));
    const fragFx = fragmentEventsFrame(climbing ? [] : sim.fragment_events, currentTimeMin, verticalScale, fxZoom);
    const onGlobe = <T,>(items: T[], pos: (d: T) => [number, number, number]): T[] =>
      globeVisible
        ? items.filter((d) => {
            const p = pos(d);
            return globeVisible(p[0], p[1], p[2]);
          })
        : items;
    // 8a. The debris footprint: every surviving fragment's touchdown as a glow on the surface,
    // building up from red to yellow-white where pieces land close together (utils/footprintFx.ts)
    const footprint = sim.debris_footprint && !climbing ? footprintFrame(sim.debris_footprint, currentTimeMin) : null;
    // 8b. The surface hazard area round it: where 99% of the pieces come down, for ships and
    // anyone below, in force from the first touchdown until 99% are down (utils/hazardArea.ts).
    // Its fill goes under the footprint's glow, its dashed outline and label over it.
    const hazard = !climbing ? hazardArea(sim.debris_footprint) : null;
    const hazardState = !hazard
      ? null
      : currentTimeMin < hazard.fromMin
      ? "before"
      : currentTimeMin < hazard.toMin
      ? "active"
      : "clear";
    const hazardRgb: [number, number, number] = hazardState === "clear" ? [52, 211, 153] : [250, 204, 21];
    const hazardAlpha = hazardState === "active" ? 1 : hazardState === "before" ? 0.55 : 0.4;
    if (hazard) {
      layers.push(
        new PolygonLayer<{ ring: [number, number][] }>({
          id: "surface-hazard-fill",
          data: [{ ring: hazard.ring }],
          pickable: false,
          stroked: false,
          filled: true,
          getPolygon: (d) => d.ring,
          getFillColor: [...hazardRgb, Math.round((hazardState === "active" ? 22 : 10) * hazardAlpha)] as [
            number,
            number,
            number,
            number
          ],
          updateTriggers: { getFillColor: [hazardState] },
          parameters: OVERLAY_PARAMS,
        })
      );
    }
    if (footprint && footprint.landed > 0) {
      layers.push(
        new IconLayer<FxSprite>({
          id: "debris-footprint",
          data: onGlobe(footprint.glow, (d) => d.position),
          pickable: false,
          billboard: false,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "meters",
          getPosition: (d) => d.position,
          getIcon: (d) => d.icon,
          getSize: (d) => d.sizePx,
          getColor: (d) => d.color,
          parameters: ADDITIVE_PARAMS,
        })
      );
      // Each piece's touchdown in its size's colour: heavy ones furthest down the track, light ones short
      // of them and blown sideways.
      // A piece that has just landed shows larger for a moment.
      if (sim.debris_footprint) {
        layers.push(
          new ScatterplotLayer<Touchdown>({
            id: "debris-touchdowns",
            data: onGlobe(touchdowns(sim.debris_footprint, currentTimeMin), (d) => d.position),
            pickable: false,
            radiusUnits: "pixels",
            stroked: true,
            lineWidthUnits: "pixels",
            getLineWidth: 0.8,
            getLineColor: [17, 18, 21, 200],
            getPosition: (d) => d.position,
            getRadius: (d) => [3.2, 2.6, 2.1, 1.7][d.cls] * (1 + 0.9 * Math.max(0, 1 - d.ageMin / 1.5)),
            getFillColor: (d) => [...SIZE_RGB[d.cls], 230] as [number, number, number, number],
            updateTriggers: { getRadius: [currentTimeMin] },
            parameters: OVERLAY_PARAMS,
          })
        );
      }
      if (!spotlight && (!globeVisible || globeVisible(footprint.center[0], footprint.center[1], 0))) {
        layers.push(
          new TextLayer<{ position: [number, number, number]; text: string }>({
            id: "debris-footprint-label",
            ...labelCollision(LABEL_PRIORITY.footprint),
            data: [
              {
                position: footprint.center,
                text: `DEBRIS DOWN ${Math.round(footprint.share * 100)}%`,
              },
            ],
            pickable: false,
            getPosition: (d) => d.position,
            getText: (d) => d.text,
            getSize: 10.5,
            getColor: [253, 186, 116, 235],
            getTextAnchor: "middle",
            getAlignmentBaseline: "center",
            getPixelOffset: [0, 26],
            fontFamily: "JetBrains Mono, monospace",
            fontWeight: 600,
            background: true,
            getBackgroundColor: [17, 18, 21, 190],
            backgroundPadding: [5, 3],
            parameters: OVERLAY_PARAMS,
          })
        );
      }
    }
    if (hazard) {
      const perimeterKm = hazard.ring.reduce((sum, p, i) => {
        const q = hazard.ring[(i + 1) % hazard.ring.length];
        return sum + Math.hypot((q[0] - p[0]) * 111.2 * Math.cos((p[1] * Math.PI) / 180), (q[1] - p[1]) * 111.2);
      }, 0);
      const dash = Math.max(6, perimeterKm / 70);
      layers.push(
        new PathLayer<[number, number][]>({
          id: "surface-hazard-outline",
          data: dashRing(hazard.ring, dash, dash * 0.6),
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [...hazardRgb, Math.round(230 * hazardAlpha)] as [number, number, number, number],
          getWidth: hazardState === "active" ? 2 : 1.4,
          updateTriggers: { getColor: [hazardState], getWidth: [hazardState] },
          parameters: OVERLAY_PARAMS,
        })
      );
      if (!spotlight && (!globeVisible || globeVisible(hazard.bottom[0], hazard.bottom[1], 0))) {
        const km2 = (Math.round(hazard.areaKm2 / 100) * 100).toLocaleString("en-US");
        const from = `T+${Math.floor(hazard.fromMin)}`;
        const to = `T+${Math.ceil(hazard.toMin)}`;
        // deck.gl's default font atlas is ASCII only
        const text =
          hazardState === "clear"
            ? `SURFACE HAZARD AREA\nCLEAR FROM ${to}`
            : `SURFACE HAZARD AREA\n${km2} KM2  ${from} TO ${to}`;
        layers.push(
          new TextLayer<{ position: [number, number, number]; text: string }>({
            id: "surface-hazard-label",
            ...labelCollision(LABEL_PRIORITY.hazardArea),
            data: [{ position: [hazard.bottom[0], hazard.bottom[1], 0], text }],
            pickable: false,
            getPosition: (d) => d.position,
            getText: (d) => d.text,
            getSize: 10,
            getColor: [
              ...(hazardState === "clear" ? [167, 243, 208] : [254, 240, 138]),
              Math.round(255 * Math.max(0.6, hazardAlpha)),
            ] as [number, number, number, number],
            getTextAnchor: "middle",
            getAlignmentBaseline: "top",
            getPixelOffset: [0, 8],
            lineHeight: 1.25,
            fontFamily: "JetBrains Mono, monospace",
            fontWeight: 600,
            background: true,
            getBackgroundColor: [17, 18, 21, 190],
            getBorderColor: [...hazardRgb, 150] as [number, number, number, number],
            getBorderWidth: 1,
            backgroundPadding: [5, 3],
            updateTriggers: { getColor: [hazardState] },
            parameters: OVERLAY_PARAMS,
          })
        );
      }
    }
    const splashFlash = onGlobe(fragFx.splashFlash, (d) => d.position);
    const splashRings = onGlobe(fragFx.splashRings, (d) => d.position);
    if (splashFlash.length > 0) {
      layers.push(
        new IconLayer<FxSprite>({
          id: "fragment-splash-flash",
          data: splashFlash,
          pickable: false,
          billboard: false,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "meters",
          getPosition: (d) => d.position,
          getIcon: (d) => d.icon,
          getSize: (d) => d.sizePx,
          getColor: (d) => d.color,
          parameters: ADDITIVE_PARAMS,
        })
      );
    }
    if (splashRings.length > 0) {
      layers.push(
        new ScatterplotLayer<FxRing>({
          id: "fragment-splash-rings",
          data: splashRings,
          pickable: false,
          filled: false,
          stroked: true,
          getPosition: (d) => d.position,
          getRadius: (d) => d.radiusM,
          radiusMinPixels: 2,
          getLineColor: (d) => d.color,
          getLineWidth: (d) => d.widthPx,
          lineWidthUnits: "pixels",
          parameters: ADDITIVE_PARAMS,
        })
      );
    }

    // 9. The breakup: flash, fireball, shock fronts, sparks and smoke at the breakup point,
    // at the same exaggerated height as the fragments it releases (utils/explosionFx.ts)
    const tip =
      sim.rocket_trajectory && sim.rocket_trajectory.length > 0
        ? sim.rocket_trajectory[sim.rocket_trajectory.length - 1]
        : [
            sim.scenario.breakup_lon,
            sim.scenario.breakup_lat,
            sim.scenario.default_breakup_alt_km * 1000,
          ];
    const fx = breakupFx(sim);
    const blastLon = fx ? fx.lon : tip[0];
    const blastLat = fx ? fx.lat : tip[1];
    const blastAltM = fx ? fx.altM : tip[2];
    const tipPos: [number, number, number] = [blastLon, blastLat, blastAltM * verticalScale];
    const tau = fx ? currentTimeMin - fx.tMin : -1;
    if (!globeVisible || globeVisible(tipPos[0], tipPos[1], tipPos[2])) {
      if (fx && tau >= 0 && !climbing) {
        const ex = explosionFrame(fx, tau, verticalScale, fxZoom, sim.scenario.heading_deg, prefersReducedMotion());
        if (ex.groundFlash.length > 0) {
          layers.push(
            new IconLayer<FxSprite>({
              id: "breakup-fx-ground-flash",
              data: ex.groundFlash,
              pickable: false,
              billboard: false,
              iconAtlas: FX_ATLAS_URL,
              iconMapping: FX_ICON_MAPPING,
              sizeUnits: "meters",
              getPosition: (d) => d.position,
              getIcon: (d) => d.icon,
              getSize: (d) => d.sizePx,
              getColor: (d) => d.color,
              parameters: ADDITIVE_PARAMS,
            })
          );
        }
        if (ex.smoke.length > 0) {
          layers.push(
            new IconLayer<FxSprite>({
              id: "breakup-fx-smoke",
              data: ex.smoke,
              pickable: false,
              billboard: true,
              iconAtlas: FX_ATLAS_URL,
              iconMapping: FX_ICON_MAPPING,
              sizeUnits: "pixels",
              getPosition: (d) => d.position,
              getIcon: (d) => d.icon,
              getSize: (d) => d.sizePx,
              getAngle: (d) => d.angle ?? 0,
              getPixelOffset: (d) => d.offsetPx ?? [0, 0],
              getColor: (d) => d.color,
              parameters: OVERLAY_PARAMS,
            })
          );
        }
        if (ex.shockRings.length > 0) {
          layers.push(
            new ScatterplotLayer<FxRing>({
              id: "breakup-fx-shock-rings",
              data: ex.shockRings,
              pickable: false,
              filled: false,
              stroked: true,
              getPosition: (d) => d.position,
              getRadius: (d) => d.radiusM,
              getLineColor: (d) => d.color,
              getLineWidth: (d) => d.widthPx,
              lineWidthUnits: "pixels",
              parameters: ADDITIVE_PARAMS,
            })
          );
        }
        if (ex.sparks.length > 0) {
          layers.push(
            new PathLayer<FxSpark>({
              id: "breakup-fx-spark-trails",
              data: ex.sparks,
              pickable: false,
              widthUnits: "pixels",
              getPath: (d) => d.trail,
              getColor: (d) => [d.color[0], d.color[1], d.color[2], d.color[3] * 0.55],
              getWidth: (d) => d.radiusPx * 0.9,
              parameters: ADDITIVE_PARAMS,
            }),
            new ScatterplotLayer<FxSpark>({
              id: "breakup-fx-sparks",
              data: ex.sparks,
              pickable: false,
              radiusUnits: "pixels",
              getPosition: (d) => d.head,
              getRadius: (d) => d.radiusPx,
              getFillColor: (d) => d.color,
              parameters: ADDITIVE_PARAMS,
            })
          );
        }
        if (ex.glow.length > 0) {
          layers.push(
            new IconLayer<FxSprite>({
              id: "breakup-fx-glow",
              data: ex.glow,
              pickable: false,
              billboard: true,
              iconAtlas: FX_ATLAS_URL,
              iconMapping: FX_ICON_MAPPING,
              sizeUnits: "pixels",
              getPosition: (d) => d.position,
              getIcon: (d) => d.icon,
              getSize: (d) => d.sizePx,
              getColor: (d) => d.color,
              parameters: ADDITIVE_PARAMS,
            })
          );
        }
      }
      // After the blast, an ember marks where it broke up (or the nominal point, in a window)
      const afterglow = fx ? Math.min(1, Math.max(0, (tau - 0.6) / 1.5)) : 1;
      if (afterglow > 0) {
        const pulse = 0.85 + 0.15 * Math.sin(currentTimeMin * 3);
        layers.push(
          new ScatterplotLayer({
            id: "breakup-glow",
            data: [{ pos: tipPos }],
            pickable: false,
            radiusUnits: "pixels",
            getPosition: (d: { pos: [number, number, number] }) => d.pos,
            getRadius: 11 * pulse,
            getFillColor: [249, 115, 22, 70 * afterglow],
            parameters: ADDITIVE_PARAMS,
          }),
          new ScatterplotLayer({
            id: "breakup-beacon",
            data: [{ pos: tipPos }],
            pickable: false,
            radiusUnits: "pixels",
            getPosition: (d: { pos: [number, number, number] }) => d.pos,
            getRadius: 4.5,
            getFillColor: [255, 251, 235, 250 * afterglow],
            getLineColor: [244, 63, 94, 240 * afterglow],
            stroked: true,
            lineWidthMinPixels: 1.6,
          })
        );
      }
    }

    // 9a. The falling fragments, drawn over the explosion so they show leaving its smoke
    const interpolatedMeteors = interpolateDebrisParticles(
      climbing ? [] : sim.debris_frames,
      currentTimeMin,
      sim.scenario.heading_deg
    );
    const visibleMeteors = globeVisible
      ? interpolatedMeteors.filter((m) =>
          globeVisible(m.lon, m.lat, m.altM * verticalScale)
        )
      : interpolatedMeteors;

    // Each piece's own trail, in its size's colour: drag and wind sorting the cloud (utils/debrisSizeFx.ts)
    const trails = climbing ? [] : debrisTrails(sim.debris_frames, currentTimeMin, verticalScale);
    const visibleTrails = globeVisible
      ? trails.filter((tr) => {
          const h = tr.path[tr.path.length - 1];
          return globeVisible(h[0], h[1], h[2]);
        })
      : trails;
    if (visibleTrails.length > 0) {
      layers.push(
        new PathLayer<Trail>({
          id: "debris-size-trails",
          data: visibleTrails,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: (d) => d.colors,
          getWidth: (d) => (d.engine ? 2.8 : [2.2, 1.7, 1.25, 1.0][d.cls] ?? 1.0),
          capRounded: true,
          jointRounded: true,
          parameters: { depthWriteEnabled: false },
          updateTriggers: {
            getPath: [currentTimeMin, verticalScale],
            getColor: [currentTimeMin],
          },
        })
      );
    }

    if (visibleMeteors.length > 0) {
      const sparks = buildSheddingSparks(
        visibleMeteors.filter((m) => m.heat > 0.35),
        verticalScale,
        currentTimeMin
      );
      // Cold pieces have no glowing wake left, only a short smudge
      const wakeLen = (m: MeteorFragment) => 0.18 + 0.82 * m.heat;
      const withAlpha = (c: [number, number, number], a: number): [number, number, number, number] => [
        c[0],
        c[1],
        c[2],
        a,
      ];
      const hotCore = (m: MeteorFragment) => {
        const t = Math.max(0, Math.min(1, (m.heat - 0.35) / 0.45));
        return t * t * (3 - 2 * t);
      };

      layers.push(
        new PathLayer<MeteorFragment>({
          id: "meteor-wake-outer",
          data: visibleMeteors,
          pickable: false,
          widthUnits: "pixels",
          getPath: (m) => buildCurvedMeteorWake(m, verticalScale, wakeLen(m)),
          getColor: (m) => withAlpha(debrisColor(m.heat * 0.85), 22 + 46 * m.heat),
          getWidth: (m) =>
            (m.massClass === 0 ? 5.5 : m.massClass === 1 ? 3.8 : 2.4) * (0.5 + 0.5 * m.heat),
          updateTriggers: {
            getPath: [currentTimeMin, verticalScale],
            getColor: [currentTimeMin],
            getWidth: [currentTimeMin],
          },
        }),
        new PathLayer<MeteorFragment>({
          id: "meteor-wake-fire",
          data: visibleMeteors,
          pickable: false,
          widthUnits: "pixels",
          getPath: (m) => buildCurvedMeteorWake(m, verticalScale, wakeLen(m) * 0.62),
          getColor: (m) => withAlpha(debrisColor(m.heat), 50 + 150 * m.heat),
          getWidth: (m) =>
            (m.massClass === 0 ? 2.8 : m.massClass === 1 ? 2.0 : 1.4) * (0.6 + 0.4 * m.heat),
          updateTriggers: {
            getPath: [currentTimeMin, verticalScale],
            getColor: [currentTimeMin],
            getWidth: [currentTimeMin],
          },
        }),
        new PathLayer<MeteorFragment>({
          id: "meteor-wake-core",
          data: visibleMeteors,
          pickable: false,
          widthUnits: "pixels",
          getPath: (m) => buildCurvedMeteorWake(m, verticalScale, 0.28),
          getColor: (m) => [255, 253, 242, 245 * hotCore(m)],
          getWidth: (m) =>
            m.massClass === 0 ? 1.5 : m.massClass === 1 ? 1.1 : 0.9,
          updateTriggers: {
            getPath: [currentTimeMin, verticalScale],
            getColor: [currentTimeMin],
          },
        })
      );

      if (sparks.length > 0) {
        layers.push(
          new ScatterplotLayer<[number, number, number]>({
            id: "meteor-shedding-sparks",
            data: sparks,
            pickable: false,
            radiusUnits: "pixels",
            getPosition: (s) => s,
            getRadius: 1.8,
            getFillColor: [254, 240, 138, 225],
          })
        );
      }

      layers.push(
        new IconLayer<MeteorFragment>({
          id: "meteor-bolide-heads",
          data: visibleMeteors,
          pickable: false,
          billboard: true,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "pixels",
          getPosition: (m) => [m.lon, m.lat, m.altM * verticalScale],
          getIcon: () => "glow",
          getSize: (m) => {
            const base = [30, 22, 16, 13][m.massClass] ?? 13;
            const flicker = m.heat > 0.35 ? m.flicker : 1;
            return base * flicker * Math.max(0.85, Math.min(1.15, m.altFactor)) * (0.45 + 0.75 * m.heat);
          },
          getColor: (m) => withAlpha(debrisColor(m.heat), 90 + 160 * m.heat),
          parameters: ADDITIVE_PARAMS,
          updateTriggers: {
            getPosition: [currentTimeMin, verticalScale],
            getSize: [currentTimeMin],
            getColor: [currentTimeMin],
          },
        }),
        // The piece itself: a white-hot point that cools to its size's colour (an intact engine
        // to white, ringed)
        new ScatterplotLayer<MeteorFragment>({
          id: "meteor-debris-cores",
          data: visibleMeteors,
          pickable: false,
          radiusUnits: "pixels",
          getPosition: (m) => [m.lon, m.lat, m.altM * verticalScale],
          getRadius: (m) => ((m.massKg ?? 0) >= ENGINE_MIN_KG ? 4.2 : [3.0, 2.5, 2.0, 1.7][m.massClass] ?? 1.7),
          getFillColor: (m) =>
            (m.massKg ?? 0) >= ENGINE_MIN_KG
              ? [255, 255, 255, 255]
              : withAlpha(cooledColor(Math.min(1, m.heat * 1.25), m.massClass), 255),
          stroked: true,
          lineWidthUnits: "pixels",
          getLineWidth: (m) => ((m.massKg ?? 0) >= ENGINE_MIN_KG ? 1.6 : 0.8),
          getLineColor: (m) => ((m.massKg ?? 0) >= ENGINE_MIN_KG ? [194, 65, 12, 255] : [24, 22, 20, 200 * (1 - m.heat)]),
          updateTriggers: {
            getPosition: [currentTimeMin, verticalScale],
            getFillColor: [currentTimeMin],
            getLineColor: [currentTimeMin],
          },
        })
      );
    }

    // 9a'. The intact engines, named once, at the one furthest from the breakup
    const engines = visibleMeteors.filter((m) => (m.massKg ?? 0) >= ENGINE_MIN_KG);
    if (engines.length > 0 && !spotlight) {
      const cosB = Math.cos((sim.scenario.breakup_lat * Math.PI) / 180);
      const lead = engines.reduce((a, m) =>
        Math.hypot((m.lon - sim.scenario.breakup_lon) * cosB, m.lat - sim.scenario.breakup_lat) >
        Math.hypot((a.lon - sim.scenario.breakup_lon) * cosB, a.lat - sim.scenario.breakup_lat)
          ? m
          : a
      );
      const kg = Math.round(lead.massKg ?? 0).toLocaleString("en-US");
      layers.push(
        new TextLayer<{ position: [number, number, number]; text: string }>({
          id: "debris-engine-label",
          ...labelCollision(LABEL_PRIORITY.engines),
          // ASCII only (deck.gl's default font atlas)
          data: [
            {
              position: [lead.lon, lead.lat, lead.altM * verticalScale],
              text: engines.length > 1 ? `${engines.length} INTACT ENGINES, ${kg} KG EACH` : `INTACT ENGINE, ${kg} KG`,
            },
          ],
          pickable: false,
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 10,
          getColor: [255, 247, 237, 240],
          // Below the engines: the closure stack's band labels sit to their right
          getTextAnchor: "middle",
          getAlignmentBaseline: "top",
          getPixelOffset: [0, 9],
          fontFamily: "JetBrains Mono, monospace",
          fontWeight: 600,
          background: true,
          getBackgroundColor: [17, 18, 21, 200],
          getBorderColor: [194, 65, 12, 200],
          getBorderWidth: 1,
          backgroundPadding: [4, 2],
          parameters: OVERLAY_PARAMS,
          updateTriggers: { getPosition: [currentTimeMin, verticalScale] },
        })
      );
    }

    // 9b. Fragments that burn up: glowing streaks ending in a flare and a puff of ash
    // (and the bright spot of each splash)
    const burnAsh = onGlobe(fragFx.ash, (d) => d.position);
    const burnTrails = onGlobe(fragFx.trails, (d) => d.path[0]);
    const burnSparks = onGlobe(fragFx.sparks, (d) => d.head);
    const fragGlow = onGlobe(fragFx.glow, (d) => d.position);
    if (burnAsh.length > 0) {
      layers.push(
        new IconLayer<FxSprite>({
          id: "fragment-burn-ash",
          data: burnAsh,
          pickable: false,
          billboard: true,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "pixels",
          getPosition: (d) => d.position,
          getIcon: (d) => d.icon,
          getSize: (d) => d.sizePx,
          getAngle: (d) => d.angle ?? 0,
          getColor: (d) => d.color,
          parameters: OVERLAY_PARAMS,
        })
      );
    }
    if (burnTrails.length > 0) {
      layers.push(
        new PathLayer<FxSegment>({
          id: "fragment-burn-trails",
          data: burnTrails,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: (d) => d.color,
          getWidth: (d) => d.widthPx,
          parameters: ADDITIVE_PARAMS,
        })
      );
    }
    if (burnSparks.length > 0) {
      layers.push(
        new PathLayer<FxSpark>({
          id: "fragment-burn-spark-trails",
          data: burnSparks,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.trail,
          getColor: (d) => [d.color[0], d.color[1], d.color[2], d.color[3] * 0.55],
          getWidth: (d) => d.radiusPx * 0.9,
          parameters: ADDITIVE_PARAMS,
        }),
        new ScatterplotLayer<FxSpark>({
          id: "fragment-burn-sparks",
          data: burnSparks,
          pickable: false,
          radiusUnits: "pixels",
          getPosition: (d) => d.head,
          getRadius: (d) => d.radiusPx,
          getFillColor: (d) => d.color,
          parameters: ADDITIVE_PARAMS,
        })
      );
    }
    if (fragGlow.length > 0) {
      layers.push(
        new IconLayer<FxSprite>({
          id: "fragment-fx-glow",
          data: fragGlow,
          pickable: false,
          billboard: true,
          iconAtlas: FX_ATLAS_URL,
          iconMapping: FX_ICON_MAPPING,
          sizeUnits: "pixels",
          getPosition: (d) => d.position,
          getIcon: (d) => d.icon,
          getSize: (d) => d.sizePx,
          getColor: (d) => d.color,
          parameters: ADDITIVE_PARAMS,
        })
      );
    }

    // 9b. Side-on view: flight-level reference lines, so the band heights can be read off
    if (cameraPitch >= 68 && !isGlobeMode && sim.hazard_slices.length > 0) {
      const lat0 = sim.scenario.breakup_lat;
      const lon0 = sim.scenario.breakup_lon;
      const kmPerDegLat = 111.195;
      const kmPerDegLon = kmPerDegLat * Math.cos((lat0 * Math.PI) / 180);
      const hRad = (sim.scenario.heading_deg * Math.PI) / 180;
      const ux = Math.sin(hRad);
      const uy = Math.cos(hRad);
      // Along the track (the camera looks across it), over every stretch this run closes
      let dMin = Infinity;
      let dMax = -Infinity;
      for (const sl of sim.hazard_slices) {
        for (const [lo, la] of sl.polygon_lonlat) {
          const d = (lo - lon0) * kmPerDegLon * ux + (la - lat0) * kmPerDegLat * uy;
          if (d < dMin) dMin = d;
          if (d > dMax) dMax = d;
        }
      }
      const padKm = Math.max(40, (dMax - dMin) * 0.12);
      const at = (d: number): [number, number] => [
        lon0 + (d * ux) / kmPerDegLon,
        lat0 + (d * uy) / kmPerDegLat,
      ];
      // The band ladder (its labels run downrange on screen here) sits 0.55 deg east of the
      // closures: run the lines past its labels so the FL labels at their ends stay clear of it
      let maxLon = -Infinity;
      for (const sl of sim.hazard_slices) for (const [lo] of sl.polygon_lonlat) if (lo > maxLon) maxLon = lo;
      const kmPerPx = (78.271517 * Math.cos((lat0 * Math.PI) / 180)) / Math.pow(2, mapZoom);
      const ladderEndKm = (maxLon + 0.55 - lon0) * kmPerDegLon * ux + 150 * kmPerPx;
      const [aLon, aLat] = at(dMin - padKm);
      const [bLon, bLat] = at(Math.max(dMax + padKm, ladderEndKm));
      const levels = [180, 280, 360, 450].map((fl) => ({ fl, z: fl * 100 * 0.3048 * verticalScale }));
      layers.push(
        new PathLayer<{ path: [number, number, number][] }>({
          id: "fl-reference-lines",
          data: levels.map(({ z }) => ({ path: [[aLon, aLat, z], [bLon, bLat, z]] })),
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d.path,
          getColor: [203, 213, 225, 70],
          getWidth: 1,
        }),
        new TextLayer<{ position: [number, number, number]; text: string }>({
          id: "fl-reference-labels",
          // At the downrange end: the wind-by-height labels already sit at the up-range end
          data: levels.map(({ fl, z }) => ({ position: [bLon, bLat, z], text: `FL${fl}` })),
          pickable: false,
          billboard: true,
          sizeUnits: "pixels",
          getPosition: (d) => d.position,
          getText: (d) => d.text,
          getSize: 11,
          getColor: [226, 232, 240, 230],
          getTextAnchor: "start",
          getAlignmentBaseline: "center",
          getPixelOffset: [6, 0],
          fontFamily: "JetBrains Mono, monospace",
          fontWeight: 600,
        })
      );
    }

    // 10. Breakup Callout + Aligned Vertical Altitude Ladder (Zero Overlap)
    const skyLabels: {
      position: [number, number, number];
      text: string;
      borderColor: [number, number, number, number];
      textColor: [number, number, number, number];
      pixelOffset: [number, number];
      anchor: "start" | "middle";
    }[] = [];
    const labelAlpha = climbing ? 0 : fx && tau >= 0 ? fxLabelAlpha(tau) : 1;
    if (labelAlpha > 0.02) {
      skyLabels.push({
        position: tipPos,
        text: `BREAKUP · ${Math.round(blastAltM / 1000)} KM`,
        borderColor: [244, 63, 94, 160 * labelAlpha],
        textColor: [253, 164, 175, 255 * labelAlpha],
        pixelOffset: [0, -18],
        anchor: "middle",
      });
    }

    const ladderLeaders: [number, number, number][][] = [];
    if (viewMode !== "static" && !isGlobeMode) {
      // One label per band: of a band's pieces, the one reaching furthest east (nearest the ladder)
      const eastmost = (sl: HazardSlice) => Math.max(...sl.polygon_lonlat.map(([lo]) => lo));
      const activeForLabels = Array.from(
        slicesByBand(sim.hazard_slices.filter((sl) => sl.time_min === frameTimeDiscrete)).values()
      )
        .map((pieces) => pieces.reduce((best, sl) => (eastmost(sl) > eastmost(best) ? sl : best)))
        .sort((a, b) => b.upper_m - a.upper_m);

      if (activeForLabels.length > 0) {
        const reopenByBand = new Map(
          sim.band_reopen_schedule.map((b) => [b.band_id, b.reopen_min])
        );
        let maxLon = -Infinity;
        let latSum = 0;
        let latCount = 0;
        for (const sl of activeForLabels) {
          for (const [lo, la] of sl.polygon_lonlat) {
            if (lo > maxLon) maxLon = lo;
            latSum += la;
            latCount++;
          }
        }
        const ladderLon = maxLon + 0.55;
        const ladderLat = latCount > 0 ? latSum / latCount : sim.scenario.breakup_lat;
        const edges: [number, number, number][] = [];

        for (const sl of activeForLabels) {
          let edgeLon = -Infinity;
          let edgeLat = ladderLat;
          for (const [lo, la] of sl.polygon_lonlat) {
            if (lo > edgeLon) {
              edgeLon = lo;
              edgeLat = la;
            }
          }
          const midZ = ((sl.lower_m + sl.upper_m) * 0.5) * verticalScale;
          edges.push([edgeLon, edgeLat, midZ]);

          const style = getSliceVisualStyle(sl);
          const reopenMin = reopenByBand.get(sl.band_id) ?? 60;
          skyLabels.push({
            position: [ladderLon, ladderLat, midZ],
            text: `${sl.band_label} · T+${reopenMin}m`,
            borderColor: [style.ceilingLine[0], style.ceilingLine[1], style.ceilingLine[2], 125],
            textColor: [228, 228, 231, 245],
            pixelOffset: [8, 0],
            anchor: "start",
          });
        }

        // Zoomed out, the bands' heights crowd together on screen: spread the ladder's labels
        // to a label's height apart, round their middle, so all of them stay readable
        const ladder = skyLabels.slice(skyLabels.length - activeForLabels.length);
        const vp = overlayViewport(overlayRef.current);
        spreadStack(ladder, vp, 15);
        // ...as heights where the camera's pitch shows them, so each leader runs from its band's
        // edge to where its label actually is
        liftStack(ladder, vp);

        // Each leader ends at its label, and the spine runs through the labels top to bottom
        // (lifted, they stand one above the other; moved across the ground, they don't)
        ladder.forEach((l, i) => ladderLeaders.push([edges[i], [...l.position] as [number, number, number]]));
        if (ladder.length >= 2) {
          ladderLeaders.push(ladder.map((l) => [...l.position] as [number, number, number]));
        }
      }
    }

    if (ladderLeaders.length > 0) {
      layers.push(
        new PathLayer<[number, number, number][]>({
          id: "altitude-ladder-leaders",
          data: ladderLeaders,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [244, 244, 245, 95],
          getWidth: 1.0,
        })
      );
    }

    const visibleSkyLabels = globeVisible
      ? skyLabels.filter((l) => globeVisible(l.position[0], l.position[1], l.position[2]))
      : skyLabels;

    layers.push(
      new TextLayer<{
        position: [number, number, number];
        text: string;
        borderColor: [number, number, number, number];
        textColor: [number, number, number, number];
        pixelOffset: [number, number];
        anchor: "start" | "middle";
      }>({
        id: "sky-callout-labels",
        ...labelCollision<{ text: string }>((d) => (d.text.startsWith("BREAKUP") ? LABEL_PRIORITY.breakup : LABEL_PRIORITY.bandLadder), 0),
        data: visibleSkyLabels,
        pickable: false,
        billboard: true,
        sizeUnits: "pixels",
        getPosition: (d) => d.position,
        getPixelOffset: (d) => d.pixelOffset,
        getTextAnchor: (d) => d.anchor,
        getText: (d) => d.text,
        getSize: 10,
        getColor: (d) => d.textColor,
        fontFamily: "JetBrains Mono, monospace",
        fontWeight: 600,
        background: true,
        // Fades with its text (the breakup label waits for the fireball to fade)
        getBackgroundColor: (d) => [10, 10, 12, Math.min(225, d.textColor[3] * 0.92)],
        backgroundPadding: [5, 2],
        getBorderColor: (d) => d.borderColor,
        getBorderWidth: 1,
      })
    );

    // 11. Space / LEO Orbital Domain Layers (active in Globe zoom or <= 4.1)
    if (showSpaceLayer && (isGlobeMode || mapZoom <= 4.1)) {
      const activeCatalog = spaceCatalog.length > 0 ? spaceCatalog : SPACE_CATALOG;
      const propagatedAll = activeCatalog.map((obj) =>
        propagateSpaceObject(obj, currentTimeMin)
      );
      const visibleSpaceObjects = globeVisible
        ? propagatedAll.filter((s) => globeVisible(s.lon, s.lat, s.altMetersVisual))
        : propagatedAll;

      // In the Earth's shadow: dimmed, as an observer would see it (true altitude, not the drawn one)
      const shadowed = new Set(
        propagatedAll
          .filter((s) => inEarthShadow(s.lon, s.lat, s.obj.altKm, sunVec))
          .map((s) => s.obj.id)
      );
      const trueAltKm = (pt: [number, number, number]) => pt[2] / (1000 * ORBIT_VISUAL_EXAGGERATION);
      const SHADOW_TINT: [number, number, number, number] = [74, 84, 118, 255];
      const LIT_TINT: [number, number, number, number] = [255, 255, 255, 255];
      const meshColor = (d: PropagatedSpaceObject) => (shadowed.has(d.obj.id) ? SHADOW_TINT : LIT_TINT);

      const orbitRingSegments: (OrbitRingPath & { lit: boolean })[] = [];
      for (const obj of activeCatalog) {
        if (!obj.showOrbitRing) continue;
        for (const seg of buildOrbitRingSegments(obj, currentTimeMin, globeVisible)) {
          splitPathBySunlight(seg.path, sunVec, trueAltKm).forEach((run, i) =>
            orbitRingSegments.push({ ...seg, id: `${seg.id}-${i}`, path: run.path, lit: run.lit })
          );
        }
      }

      if (orbitRingSegments.length > 0) {
        layers.push(
          new PathLayer<OrbitRingPath & { lit: boolean }>({
            id: "space-orbit-rings",
            data: orbitRingSegments,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getWidth: (d) =>
              d.kind === "station" ? 1.6 : d.kind === "debris" ? 1.0 : 0.9,
            // Through the Earth's shadow the ring fades to a third
            getColor: (d) => {
              const k = d.lit ? 1 : 0.32;
              if (d.kind === "station") return [34, 211, 238, 125 * k];
              if (d.kind === "debris") return [251, 113, 133, 75 * k];
              return [96, 165, 250, 65 * k];
            },
          })
        );
      }

      const spaceTrails: (SpaceTrailSegment & { lit: boolean })[] = [];
      for (const obj of activeCatalog) {
        const trailDeg = obj.kind === "station" || obj.kind === "satellite" ? 14 : 9;
        for (const seg of buildSpaceMotionTrail(obj, currentTimeMin, trailDeg, globeVisible)) {
          splitPathBySunlight(seg.path, sunVec, trueAltKm).forEach((run, i) =>
            spaceTrails.push({ ...seg, id: `${seg.id}-${i}`, path: run.path, lit: run.lit })
          );
        }
      }
      if (spaceTrails.length > 0) {
        layers.push(
          new PathLayer<SpaceTrailSegment & { lit: boolean }>({
            id: "space-motion-trails",
            data: spaceTrails,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getWidth: (d) =>
              d.kind === "station" ? 2.4 : d.kind === "satellite" ? 1.8 : 1.2,
            getColor: (d) => {
              const k = d.lit ? 1 : 0.32;
              if (d.kind === "station") return [34, 211, 238, 215 * k];
              if (d.kind === "debris") return [251, 113, 133, 185 * k];
              return [125, 211, 252, 165 * k];
            },
          })
        );
      }

      const nadirAssets = visibleSpaceObjects.filter(
        (s) => s.obj.kind === "station" || s.obj.kind === "satellite"
      );
      if (nadirAssets.length > 0) {
        const swathCircles: [number, number, number][][] = [];
        const swathBeams: { path: [number, number, number][]; color: [number, number, number, number] }[] = [];
        for (const s of nadirAssets) {
          const rDeg = s.obj.kind === "station" ? 2.4 : 3.0;
          const circle = buildGroundSwathCircle(s.lon, s.lat, rDeg, 28);
          const spansDateline = circle.some((pt) => Math.abs(pt[0] - s.lon) > 120);
          if (!spansDateline) {
            swathCircles.push(circle);
            for (const cornerIdx of [0, 7, 14, 21]) {
              swathBeams.push({
                path: [
                  [s.lon, s.lat, s.altMetersVisual],
                  circle[cornerIdx],
                ],
                color: [34, 211, 238, 75],
              });
            }
          }
          swathBeams.push({
            path: [
              [s.lon, s.lat, s.altMetersVisual],
              [s.lon, s.lat, 0],
            ],
            color: [34, 211, 238, 130],
          });
        }

        if (swathCircles.length > 0) {
          layers.push(
            new PolygonLayer<[number, number, number][]>({
              id: "space-ground-swath-fills",
              data: swathCircles,
              extruded: false,
              filled: true,
              stroked: false,
              pickable: false,
              getPolygon: (d) => d,
              getFillColor: [34, 211, 238, 18],
            }),
            new PathLayer<[number, number, number][]>({
              id: "space-ground-footprints",
              data: swathCircles,
              pickable: false,
              widthUnits: "pixels",
              getPath: (d) => d,
              getColor: [34, 211, 238, 155],
              getWidth: 1.3,
            })
          );
        }

        layers.push(
          new PathLayer<{
            path: [number, number, number][];
            color: [number, number, number, number];
          }>({
            id: "space-nadir-beams",
            data: swathBeams,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => d.color,
            getWidth: 1.0,
          })
        );
      }

      const reentryArc = buildLaunchToOrbitArc(
        sim.scenario.breakup_lat,
        sim.scenario.breakup_lon,
        sim.scenario.heading_deg
      );
      const visibleReentryArc = globeVisible
        ? reentryArc.filter((pt) => globeVisible(pt[0], pt[1], pt[2]))
        : reentryArc;
      if (visibleReentryArc.length >= 2) {
        layers.push(
          new PathLayer<[number, number, number][]>({
            id: "space-reentry-corridor",
            data: [visibleReentryArc],
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d,
            getColor: [244, 114, 182, 225],
            getWidth: 2.8,
          })
        );
      }

      const stations = visibleSpaceObjects.filter((s) => s.obj.kind === "station");
      const satellites = visibleSpaceObjects.filter((s) => s.obj.kind === "satellite");
      const constellation = visibleSpaceObjects.filter((s) => s.obj.kind === "constellation");
      const debris = visibleSpaceObjects.filter((s) => s.obj.kind === "debris");

      const zoomFactor = Math.pow(2, 1.55 - mapZoom);
      const stationScale = Math.max(30000, Math.min(440000, 240000 * zoomFactor));
      const satelliteScale = Math.max(22000, Math.min(310000, 165000 * zoomFactor));
      const constellationScale = Math.max(10000, Math.min(150000, 78000 * zoomFactor));
      const debrisScale = Math.max(10000, Math.min(145000, 74000 * zoomFactor));

      const handleSpaceHover = (info: {
        x: number;
        y: number;
        object?: PropagatedSpaceObject;
      }) => {
        if (info.object) {
          const s = info.object;
          setHoverInfo({
            x: info.x,
            y: info.y,
            title: `${s.obj.name} · ${s.obj.operator}`,
            lines: [
              `Altitude ${Math.round(s.obj.altKm)} km · inclination ${s.obj.inclinationDeg.toFixed(1)}°`,
              `${s.speedKmS.toFixed(2)} km/s · period ${s.obj.periodMin.toFixed(1)} min`,
              shadowed.has(s.obj.id) ? "In the Earth's shadow now" : "In sunlight now",
              s.obj.riskNote,
            ],
          });
        } else {
          setHoverInfo(null);
        }
      };

      if (stations.length > 0) {
        layers.push(
          new SimpleMeshLayer<PropagatedSpaceObject>({
            id: "space-mesh-stations",
            data: stations,
            mesh: STATION_MESH,
            pickable: true,
            sizeScale: stationScale,
            getPosition: (d) => [d.lon, d.lat, d.altMetersVisual],
            getOrientation: (d) => [0, -d.headingDeg, 0],
            getColor: meshColor,
            onHover: handleSpaceHover,
            updateTriggers: {
              getPosition: [currentTimeMin],
              getOrientation: [currentTimeMin],
              getColor: [currentTimeMin, sunMinute],
            },
          })
        );
      }

      if (satellites.length > 0) {
        layers.push(
          new SimpleMeshLayer<PropagatedSpaceObject>({
            id: "space-mesh-satellites",
            data: satellites,
            mesh: SATELLITE_MESH,
            pickable: true,
            sizeScale: satelliteScale,
            getPosition: (d) => [d.lon, d.lat, d.altMetersVisual],
            getOrientation: (d) => [0, -d.headingDeg, 0],
            getColor: meshColor,
            onHover: handleSpaceHover,
            updateTriggers: {
              getPosition: [currentTimeMin],
              getOrientation: [currentTimeMin],
              getColor: [currentTimeMin, sunMinute],
            },
          })
        );
      }

      if (constellation.length > 0) {
        layers.push(
          new SimpleMeshLayer<PropagatedSpaceObject>({
            id: "space-mesh-constellation",
            data: constellation,
            mesh: CONSTELLATION_MESH,
            pickable: true,
            sizeScale: constellationScale,
            getPosition: (d) => [d.lon, d.lat, d.altMetersVisual],
            getOrientation: (d) => [0, -d.headingDeg, 0],
            getColor: meshColor,
            onHover: handleSpaceHover,
            updateTriggers: {
              getPosition: [currentTimeMin],
              getOrientation: [currentTimeMin],
              getColor: [currentTimeMin, sunMinute],
            },
          })
        );
      }

      if (debris.length > 0) {
        layers.push(
          new ScatterplotLayer<PropagatedSpaceObject>({
            id: "space-debris-reticles",
            data: debris,
            pickable: false,
            radiusUnits: "pixels",
            filled: false,
            stroked: true,
            lineWidthMinPixels: 1.0,
            getPosition: (d) => [d.lon, d.lat, d.altMetersVisual],
            getRadius: 7.5,
            getLineColor: (d) => [251, 113, 133, shadowed.has(d.obj.id) ? 55 : 150],
            updateTriggers: {
              getPosition: [currentTimeMin],
              getLineColor: [currentTimeMin, sunMinute],
            },
          }),
          new SimpleMeshLayer<PropagatedSpaceObject>({
            id: "space-mesh-debris",
            data: debris,
            mesh: DEBRIS_MESH,
            pickable: true,
            sizeScale: debrisScale,
            getPosition: (d) => [d.lon, d.lat, d.altMetersVisual],
            getOrientation: (d) => [
              (currentTimeMin * 45 + d.obj.phase0Deg) % 360,
              -d.headingDeg,
              (currentTimeMin * 65 + d.obj.raanDeg) % 360,
            ],
            getColor: meshColor,
            onHover: handleSpaceHover,
            updateTriggers: {
              getPosition: [currentTimeMin],
              getOrientation: [currentTimeMin],
              getColor: [currentTimeMin, sunMinute],
            },
          })
        );
      }

      const stationLabels = visibleSpaceObjects.filter(
        (s) =>
          s.obj.kind === "station" ||
          s.obj.id === "HST" ||
          s.obj.id === "S2A" ||
          s.obj.id === "DEB-1-1"
      );
      if (stationLabels.length > 0) {
        layers.push(
          new TextLayer<PropagatedSpaceObject>({
            id: "space-station-labels",
            data: stationLabels,
            pickable: false,
            billboard: true,
            sizeUnits: "pixels",
            getPosition: (d) => [d.lon, d.lat, d.altMetersVisual],
            getPixelOffset: [0, -26],
            getText: (d) =>
              d.obj.id === "DEB-1-1"
                ? "Debris shell"
                : `${d.obj.id} · ${Math.round(d.obj.altKm)}km`,
            getSize: 9.5,
            getColor: (d) =>
              d.obj.kind === "debris"
                ? [253, 164, 175, 240]
                : [165, 243, 252, 245],
            fontFamily: "JetBrains Mono, monospace",
            fontWeight: 700,
            background: true,
            getBackgroundColor: [4, 9, 22, 200],
            backgroundPadding: [4, 2],
            getBorderColor: (d) =>
              d.obj.kind === "debris"
                ? [244, 63, 94, 150]
                : [34, 211, 238, 150],
            getBorderWidth: 1,
          })
        );
      }
    }

    // 12. Breakup in orbit: the fragments still up, drawn on the globe (and the zoomed-out map)
    // at the same visual altitude scale as the space layer, with the parent's orbit through them.
    if (breakupCloud && (isGlobeMode || mapZoom <= 4.1)) {
      const toVis = (altKm: number) => altKm * 1000 * ORBIT_VISUAL_EXAGGERATION;
      const ringSegs: [number, number, number][][] = [];
      let cur: [number, number, number][] = [];
      let prevLon: number | null = null;
      for (const [lon, lat, alt] of breakupCloud.ring) {
        const z = toVis(alt);
        const visible = !globeVisible || globeVisible(lon, lat, z);
        if (!visible || (prevLon !== null && Math.abs(lon - prevLon) > 180)) {
          if (cur.length > 1) ringSegs.push(cur);
          cur = [];
        }
        prevLon = lon;
        if (visible) cur.push([lon, lat, z]);
      }
      if (cur.length > 1) ringSegs.push(cur);

      const dots = breakupCloud.points
        .map((pt) => ({ ...pt, z: toVis(pt.altKm) }))
        .filter((pt) => !globeVisible || globeVisible(pt.lon, pt.lat, pt.z));
      const [bLon, bLat] = breakupCloud.breakupLonLat;
      const bZ = toVis(breakupCloud.altKm);
      const markerVisible = !globeVisible || globeVisible(bLon, bLat, bZ);

      layers.push(
        new PathLayer<[number, number, number][]>({
          id: "breakup-parent-orbit",
          data: ringSegs,
          pickable: false,
          widthUnits: "pixels",
          getPath: (d) => d,
          getColor: [251, 146, 60, 90],
          getWidth: 1.2,
        }),
        new ScatterplotLayer<CloudPoint & { z: number }>({
          id: "breakup-fragments",
          data: dots,
          pickable: false,
          radiusUnits: "pixels",
          getPosition: (d) => [d.lon, d.lat, d.z],
          // 10 cm to 2.5 m: 1.6 to 3.3 px
          getRadius: (d) => 1.6 + 1.2 * Math.log10(Math.max(1, d.sizeCm / 10)),
          getFillColor: [251, 146, 60, 225],
          updateTriggers: { getPosition: [breakupCloud] },
          parameters: { depthCompare: "always" as const },
        })
      );
      if (markerVisible) {
        layers.push(
          new ScatterplotLayer<{ position: [number, number, number] }>({
            id: "breakup-point",
            data: [{ position: [bLon, bLat, bZ] }],
            pickable: false,
            radiusUnits: "pixels",
            getPosition: (d) => d.position,
            getRadius: 6,
            filled: false,
            stroked: true,
            lineWidthUnits: "pixels",
            getLineWidth: 1.5,
            getLineColor: [236, 236, 238, 220],
            parameters: { depthCompare: "always" as const },
          }),
          new TextLayer<{ position: [number, number, number]; text: string }>({
            id: "breakup-point-label",
            ...labelCollision(LABEL_PRIORITY.breakup),
            data: [{ position: [bLon, bLat, bZ], text: "Breakup in orbit" }],
            pickable: false,
            getPosition: (d) => d.position,
            getText: (d) => d.text,
            getSize: 11,
            getColor: [236, 236, 238, 235],
            getTextAnchor: "start",
            getPixelOffset: [10, -10],
            fontFamily: "Inter, system-ui, sans-serif",
            background: true,
            getBackgroundColor: [17, 18, 21, 215],
            backgroundPadding: [4, 2],
            parameters: { depthCompare: "always" as const },
          })
        );
      }
    }

    // 13. Close approaches: where each happens (at the primary's altitude), coloured by its
    // chance of collision; the selected one with both objects' tracks around closest approach.
    if (conjunctions && conjunctions.length > 0 && (isGlobeMode || mapZoom <= 4.1)) {
      const toVis = (altKm: number) => altKm * 1000 * ORBIT_VISUAL_EXAGGERATION;
      const hex = (h: string, a: number): [number, number, number, number] => [
        parseInt(h.slice(1, 3), 16),
        parseInt(h.slice(3, 5), 16),
        parseInt(h.slice(5, 7), 16),
        a,
      ];
      const visible = (lon: number, lat: number, z: number) => !globeVisible || globeVisible(lon, lat, z);
      const markers = conjunctions
        .map((c) => ({ c, position: [c.lon, c.lat, toVis(c.alt_km)] as [number, number, number] }))
        .filter((m) => visible(m.position[0], m.position[1], m.position[2]))
        // Most likely on top
        .reverse();
      layers.push(
        new ScatterplotLayer<(typeof markers)[number]>({
          id: "conjunction-markers",
          data: markers,
          pickable: true,
          radiusUnits: "pixels",
          getPosition: (d) => d.position,
          getRadius: (d) => (d.c.id === selectedConjunction ? 8 : d.c.status === "act" ? 6 : 4.5),
          filled: true,
          getFillColor: (d) => hex(STATUS_COLOR[d.c.status], d.c.id === selectedConjunction ? 90 : 40),
          stroked: true,
          lineWidthUnits: "pixels",
          getLineWidth: (d) => (d.c.id === selectedConjunction ? 2.5 : 1.8),
          getLineColor: (d) => hex(STATUS_COLOR[d.c.status], 240),
          updateTriggers: { getRadius: [selectedConjunction], getFillColor: [selectedConjunction], getLineWidth: [selectedConjunction] },
          parameters: { depthCompare: "always" as const },
          onClick: (info) => {
            const d = info.object as (typeof markers)[number] | undefined;
            if (d && onSelectConjunction) onSelectConjunction(d.c.id === selectedConjunction ? null : d.c.id);
          },
          onHover: (info) => {
            const d = info.object as (typeof markers)[number] | undefined;
            if (!d) {
              setHoverInfo(null);
              return;
            }
            const c = d.c;
            const dist = c.miss_km < 1 ? `${Math.round(c.miss_km * 1000)} m` : `${c.miss_km.toFixed(1)} km`;
            const when =
              c.hours_to_tca < 1 ? `in ${Math.max(1, Math.round(c.hours_to_tca * 60))} min` : `in ${c.hours_to_tca.toFixed(1)} h`;
            setHoverInfo({
              x: info.x,
              y: info.y,
              title: `${c.primary.name} × ${c.secondary.name}`,
              lines: [
                `Closest ${fmtUtc(c.tca_utc)} (${when}), ${Math.round(c.alt_km)} km up`,
                `${dist} apart at ${c.rel_speed_kms.toFixed(1)} km/s`,
                `Chance of collision ${fmtOdds(c.pc)} (${CONJUNCTION_STATUS_TEXT[c.status]})`,
                c.id === selectedConjunction ? "Click to deselect" : "Click for the tracks and an avoidance burn",
              ],
            });
          },
        })
      );
      const sel = conjunctions.find((c) => c.id === selectedConjunction);
      if (sel) {
        const segments = (pts: [number, number, number][]) => {
          const segs: [number, number, number][][] = [];
          let cur: [number, number, number][] = [];
          let prevLon: number | null = null;
          for (const [lon, lat, alt] of pts) {
            const z = toVis(alt);
            const ok = visible(lon, lat, z);
            if (!ok || (prevLon !== null && Math.abs(lon - prevLon) > 180)) {
              if (cur.length > 1) segs.push(cur);
              cur = [];
            }
            prevLon = lon;
            if (ok) cur.push([lon, lat, z]);
          }
          if (cur.length > 1) segs.push(cur);
          return segs;
        };
        const tracks = [
          ...segments(sel.track_secondary).map((path) => ({ path, color: hex(SECONDARY_COLOR, 220) })),
          ...segments(sel.track_primary).map((path) => ({ path, color: hex(PRIMARY_COLOR, 230) })),
        ];
        const at: [number, number, number] = [sel.lon, sel.lat, toVis(sel.alt_km)];
        layers.push(
          new PathLayer<(typeof tracks)[number]>({
            id: "conjunction-tracks",
            data: tracks,
            pickable: false,
            widthUnits: "pixels",
            getPath: (d) => d.path,
            getColor: (d) => d.color,
            getWidth: 2,
            parameters: { depthCompare: "always" as const },
          })
        );
        if (visible(at[0], at[1], at[2])) {
          const dist = sel.miss_km < 1 ? `${Math.round(sel.miss_km * 1000)} m` : `${sel.miss_km.toFixed(1)} km`;
          layers.push(
            new TextLayer<{ position: [number, number, number]; text: string }>({
              id: "conjunction-label",
              data: [
                {
                  position: at,
                  text: `${sel.primary.name} x ${sel.secondary.name}: ${dist} apart, ${fmtOdds(sel.pc)}`,
                },
              ],
              pickable: false,
              getPosition: (d) => d.position,
              getText: (d) => d.text,
              getSize: 11,
              getColor: [236, 236, 238, 235],
              getTextAnchor: "start",
              getPixelOffset: [12, -14],
              fontFamily: "Inter, system-ui, sans-serif",
              background: true,
              getBackgroundColor: [17, 18, 21, 215],
              getBorderColor: hex(STATUS_COLOR[sel.status], 150),
              getBorderWidth: 1,
              backgroundPadding: [5, 3],
              parameters: { depthCompare: "always" as const },
            })
          );
        }
      }
    }

    if (faaLabel) layers.push(faaLabel);
    // While the rocket climbs to the breakup nothing has happened yet: hide the plan (closures,
    // reroutes and their labels, near-misses, footprints) until T+0. Overlapping labels then give
    // way to the more important one (utils/labelCollision.ts), projected with the overlay's own
    // viewport (it follows the terrain), from its last frame
    const shown = spaceMode
      ? layers.filter((l) => isSpaceLayerId((l as { id: string }).id))
      : labelsOnTop(
          declutterLabels(
            climbing ? layers.filter((l) => !isPlanLayerId((l as { id: string }).id)) : layers,
            overlayViewport(overlayRef.current)
          )
        );
    overlayRef.current.setProps({ layers: shown as never[] });
  }, [
    sim,
    frameTimeDiscrete,
    currentTimeMin,
    viewMode,
    selectedCallsign,
    onSelectCallsign,
    windSpeedMultiplier,
    windDirOffsetDeg,
    globalPlanes,
    showGlobalPlanes,
    dropPinMode,
    verticalScale,
    cameraPitch,
    cameraBearing,
    mapZoom,
    isGlobeMode,
    mapCenter,
    showSpaceLayer,
    spaceCatalog,
    heldBandIds,
    spaceMode,
    sunVec,
    sunMinute,
    spotlight,
    watchTrack,
    breakupCloud,
    conjunctions,
    selectedConjunction,
    onSelectConjunction,
    nearMisses,
    nearMissFocus,
    onFocusNearMiss,
    ascentSec,
    sensors,
    spaceTime,
    spaceTimeBand,
  ]);

  // Keep the hover box above the playback bar: lift it by however far its measured bottom runs over
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = tooltipRef.current;
    if (!el || !hoverInfo) return;
    const limit = window.innerHeight - 76;
    const over = el.getBoundingClientRect().bottom - limit;
    if (over > 0) el.style.top = `${Math.max(12, parseFloat(el.style.top) - over)}px`;
  }, [hoverInfo]);

  return (
    <div
      className={`map-container ${isGlobeMode ? "is-globe" : ""}`}
      style={{
        cursor: dropPinMode ? "crosshair" : orbitDragMode ? "move" : "grab",
      }}
    >
      <div ref={containerRef} style={{ width: "100%", height: "100%" }} />
      {hoverInfo && (
        <div
          className="deck-tooltip"
          style={{
            // Flip to the cursor's left near the right edge, and keep the whole box on screen
            ...(hoverInfo.x + 14 + 276 > window.innerWidth
              ? { right: Math.max(8, window.innerWidth - hoverInfo.x + 14) }
              : { left: hoverInfo.x + 14 }),
            // Its real height is measured once it is drawn (below): lines wrap
            top: Math.max(12, hoverInfo.y - 12),
          }}
          ref={tooltipRef}
        >
          <div style={{ fontWeight: 600, marginBottom: 4, color: "#f4f4f5" }}>
            {hoverInfo.title}
          </div>
          {hoverInfo.lines.map((line, i) => (
            <div key={i} style={{ color: "#a1a1aa", lineHeight: 1.38 }}>
              {line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
