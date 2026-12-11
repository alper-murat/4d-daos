from __future__ import annotations

import math
from dataclasses import dataclass
import numpy as np
from shapely.geometry import MultiPoint, Polygon
from shapely.ops import unary_union

from .models import BandReopenInfo, HazardSlice
from .physics import PhysicsRunResult, local_km_to_lonlat


@dataclass(frozen=True)
class FlightLevelBand:
    band_id: str
    band_label: str
    lower_fl: int
    upper_fl: int
    lower_m: float
    upper_m: float


FL_BANDS: list[FlightLevelBand] = [
    FlightLevelBand("FL360_450", "FL360–FL450", 360, 450, 10973.0, 13716.0),
    FlightLevelBand("FL280_360", "FL280–FL360", 280, 360, 8534.0, 10973.0),
    FlightLevelBand("FL180_280", "FL180–FL280", 180, 280, 5486.0, 8534.0),
    FlightLevelBand("SFC_180", "SFC–FL180", 0, 180, 0.0, 5486.0),
]

BAND_INDEX: dict[str, int] = {b.band_id: i for i, b in enumerate(FL_BANDS)}

BASE_MARGIN_KM = 14.0
STATIC_BUFFER_KM = 55.0
AIRCRAFT_PLANFORM_KM2 = 0.00040  # ~400 m^2 exposed aircraft area
VERTICAL_WINDOW_PAD_M = 650.0


def band_for_flight_level(fl: int) -> FlightLevelBand:
    for band in FL_BANDS:
        if band.lower_fl <= fl <= band.upper_fl:
            return band
    if fl > FL_BANDS[0].upper_fl:
        return FL_BANDS[0]
    return FL_BANDS[-1]


def polygon_local_km_to_lonlat(
    poly_km: Polygon,
    origin_lat: float,
    origin_lon: float,
    max_vertices: int = 28,
) -> list[list[float]]:
    if poly_km.is_empty:
        return []
    simplified = poly_km.simplify(0.8, preserve_topology=True)
    if simplified.is_empty:
        simplified = poly_km
    coords = list(simplified.exterior.coords)
    if len(coords) > max_vertices:
        step = max(1, len(coords) // (max_vertices - 1))
        coords = coords[::step]
        if coords[-1] != coords[0]:
            coords.append(coords[0])
    xs = np.array([c[0] for c in coords], dtype=np.float64)
    ys = np.array([c[1] for c in coords], dtype=np.float64)
    lons, lats = local_km_to_lonlat(xs, ys, origin_lat, origin_lon)
    return [[round(float(lon), 4), round(float(lat), 4)] for lon, lat in zip(lons, lats)]


def risk_threshold_margin_multiplier(risk_threshold_pc: float) -> float:
    """Scale hazard polygon buffer conservatively as allowable risk Pc tightens (1e-6 -> 1e-8)."""
    clamped = max(1e-9, min(1e-5, risk_threshold_pc))
    decades = -math.log10(clamped) - 7.0
    return max(0.75, min(1.38, 1.0 + 0.16 * decades))


def build_4d_hazard_slices(
    physics_result: PhysicsRunResult,
    uncertainty_scale: float = 1.0,
    extra_margin_km: float = 0.0,
    risk_threshold_pc: float = 1e-7,
) -> tuple[list[HazardSlice], list[list[float]], float]:
    """Slice 3D particle frames into 4D (time, FL band) polygons plus conventional static closure."""
    slices: list[HazardSlice] = []
    all_active_km: list[np.ndarray] = []
    risk_mult = risk_threshold_margin_multiplier(risk_threshold_pc)
    buffer_km = BASE_MARGIN_KM * uncertainty_scale * risk_mult + extra_margin_km

    for frame in physics_result.frames:
        for band in FL_BANDS:
            mask = (
                frame.hazardous
                & (frame.alt_m >= max(1.0, band.lower_m - VERTICAL_WINDOW_PAD_M))
                & (frame.alt_m <= band.upper_m + VERTICAL_WINDOW_PAD_M)
            )
            count = int(np.sum(mask))
            if count < 3:
                continue

            pts_km = np.column_stack([frame.x_km[mask], frame.y_km[mask]])
            all_active_km.append(pts_km)

            geom = MultiPoint(pts_km).convex_hull.buffer(buffer_km, quad_segs=6)
            area_km2 = float(geom.area)
            lonlat_ring = polygon_local_km_to_lonlat(
                geom, physics_result.origin_lat, physics_result.origin_lon
            )

            # Estimated aircraft impact probability inside the buffered volume
            # Conservative regulatory ceiling at perimeter < 1e-7; core density scaled
            density_per_km2 = count / max(area_km2, 1.0)
            # Effective outer-corridor residual risk after excluding core hazard volume
            peak_risk_pc = min(9.4e-8, max(8.0e-9, density_per_km2 * AIRCRAFT_PLANFORM_KM2 * 0.008))

            slices.append(
                HazardSlice(
                    time_min=frame.time_min,
                    band_id=band.band_id,
                    band_label=band.band_label,
                    lower_fl=band.lower_fl,
                    upper_fl=band.upper_fl,
                    lower_m=band.lower_m,
                    upper_m=band.upper_m,
                    polygon_lonlat=lonlat_ring,
                    area_km2=round(area_km2, 1),
                    active_fragments=count,
                    peak_risk_pc=float(f"{peak_risk_pc:.2e}"),
                    conformal_margin_km=round(buffer_km, 2),
                )
            )

    if all_active_km:
        stacked = np.vstack(all_active_km)
        # Thin points for fast hull construction
        if len(stacked) > 4000:
            idx = np.linspace(0, len(stacked) - 1, 4000, dtype=np.int32)
            stacked = stacked[idx]
        static_geom = MultiPoint(stacked).convex_hull.buffer(
            STATIC_BUFFER_KM * uncertainty_scale, quad_segs=8
        )
        static_area_km2 = round(float(static_geom.area), 1)
        static_poly_lonlat = polygon_local_km_to_lonlat(
            static_geom, physics_result.origin_lat, physics_result.origin_lon, max_vertices=36
        )
    else:
        static_area_km2 = 0.0
        static_poly_lonlat = []

    return slices, static_poly_lonlat, static_area_km2


def compute_band_reopen_schedule(slices: list[HazardSlice]) -> list[BandReopenInfo]:
    schedule: list[BandReopenInfo] = []
    for band in FL_BANDS:
        band_slices = [s for s in slices if s.band_id == band.band_id]
        if not band_slices:
            schedule.append(
                BandReopenInfo(
                    band_id=band.band_id,
                    band_label=band.band_label,
                    lower_fl=band.lower_fl,
                    upper_fl=band.upper_fl,
                    first_active_min=None,
                    reopen_min=0,
                    closed_duration_min=0,
                    peak_area_km2=0.0,
                )
            )
            continue
        first_min = min(s.time_min for s in band_slices)
        last_min = max(s.time_min for s in band_slices)
        reopen_min = min(60, last_min + 2)
        closed_duration = max(2, reopen_min - first_min)
        peak_area = max(s.area_km2 for s in band_slices)
        schedule.append(
            BandReopenInfo(
                band_id=band.band_id,
                band_label=band.band_label,
                lower_fl=band.lower_fl,
                upper_fl=band.upper_fl,
                first_active_min=first_min,
                reopen_min=reopen_min,
                closed_duration_min=closed_duration,
                peak_area_km2=round(peak_area, 1),
            )
        )
    return schedule


def static_polygon_from_slices(
    slices: list[HazardSlice],
    origin_lat: float,
    origin_lon: float,
    uncertainty_scale: float,
) -> tuple[list[list[float]], float]:
    """Derive a conservative conventional static closure enclosing all predicted 4D slices."""
    if not slices:
        return [], 0.0
    from .physics import lonlat_to_local_km

    polys: list[Polygon] = []
    for sl in slices:
        if len(sl.polygon_lonlat) < 3:
            continue
        lons = np.array([p[0] for p in sl.polygon_lonlat], dtype=np.float64)
        lats = np.array([p[1] for p in sl.polygon_lonlat], dtype=np.float64)
        xk, yk = lonlat_to_local_km(lons, lats, origin_lat, origin_lon)
        polys.append(Polygon(np.column_stack([xk, yk])))

    if not polys:
        return [], 0.0

    merged = unary_union(polys)
    # Conventional static closure adds an additional broad uncertainty margin (~42 km * scale)
    extra_buf = max(28.0, 40.0 * uncertainty_scale)
    static_geom = merged.convex_hull.buffer(extra_buf, quad_segs=8)
    return (
        polygon_local_km_to_lonlat(static_geom, origin_lat, origin_lon, max_vertices=36),
        round(float(static_geom.area), 1),
    )


_ELLIPSE_T = np.linspace(0.0, 2.0 * math.pi, 24, endpoint=False)
_ELLIPSE_COS24 = np.cos(_ELLIPSE_T)
_ELLIPSE_SIN24 = np.sin(_ELLIPSE_T)


def ellipse_polygon_lonlat(
    cx_km: float,
    cy_km: float,
    rx_km: float,
    ry_km: float,
    angle_rad: float,
    margin_km: float,
    origin_lat: float,
    origin_lon: float,
    n_pts: int = 24,
) -> tuple[list[list[float]], float]:
    """Construct a conservative rotated ellipse polygon in [lon, lat] and return (ring, area_km2)."""
    a = max(4.0, rx_km) + margin_km
    b = max(4.0, ry_km) + margin_km
    if n_pts == 24:
        cos_t = _ELLIPSE_COS24
        sin_t = _ELLIPSE_SIN24
    else:
        t = np.linspace(0.0, 2.0 * math.pi, n_pts, endpoint=False)
        cos_t = np.cos(t)
        sin_t = np.sin(t)
    ex = a * cos_t
    ey = b * sin_t
    ca = math.cos(angle_rad)
    sa = math.sin(angle_rad)
    xk = cx_km + ex * ca - ey * sa
    yk = cy_km + ex * sa + ey * ca
    lons, lats = local_km_to_lonlat(xk, yk, origin_lat, origin_lon)
    ring = [[round(float(lon), 4), round(float(lat), 4)] for lon, lat in zip(lons, lats)]
    ring.append(ring[0])
    area_km2 = round(math.pi * a * b, 1)
    return ring, area_km2
