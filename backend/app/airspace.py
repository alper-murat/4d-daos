from __future__ import annotations

import json
import math
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np
from shapely.geometry import MultiPoint, Polygon
from shapely.ops import unary_union

from .models import BandReopenInfo, HazardSlice
from .physics import FRAME_INTERVAL_S, PhysicsRunResult, local_km_to_lonlat
from .risk import slice_pc_per_minute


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
VERTICAL_WINDOW_PAD_M = 650.0
# A (slot, band) needs at least this many fragment positions to get a hazard volume
MIN_SLOT_POINTS = 3
# Monte Carlo margins per band, calibrated against independent runs
# (scripts/calibrate_mc_margin.py)
MC_MARGIN_PATH = Path(__file__).resolve().parent.parent / "data" / "mc_margin.json"


@lru_cache(maxsize=1)
def _mc_margin_table() -> dict:
    try:
        return json.loads(MC_MARGIN_PATH.read_text())
    except (OSError, ValueError):
        return {}


def mc_margins(event_type: str) -> tuple[list[float], float | None]:
    """(margin per band in km at 1.0x uncertainty, held-out coverage %) for the Monte Carlo
    engine. Falls back to BASE_MARGIN_KM, uncalibrated, if the calibration file is missing."""
    entry = _mc_margin_table().get(event_type)
    if not entry:
        return [BASE_MARGIN_KM] * len(FL_BANDS), None
    return [float(q) for q in entry["q_by_band"]], float(entry["test_coverage_pct"])


@dataclass
class SlotBandPoints:
    """Where one band's hazardous debris is during one 2-minute slot."""

    time_min: int
    band_index: int
    points_km: np.ndarray  # (n, 2) local East/North km, every sample in the slot
    peak_count: int  # most fragments in the band at any one instant of the slot


def swept_slot_points(physics_result: PhysicsRunResult) -> dict[tuple[int, int], SlotBandPoints]:
    """Debris positions per (slot start minute, band index), swept over the whole slot.

    A hazard slice at minute t is in force for [t, t + 2 min), so it has to contain the
    debris at every instant of that slot, not just at t. Fast debris (an orbital reentry
    still moves at hundreds of m/s in controlled airspace) otherwise leaves the volume
    well before the next one starts. With the run's fine snapshots, each slot takes every
    position from t to t + 2 min (the convex hull then covers the motion in between);
    without them it falls back to the instant t.
    """
    slot_s = float(FRAME_INTERVAL_S)
    snaps = physics_result.snapshots
    out: dict[tuple[int, int], SlotBandPoints] = {}

    for frame in physics_result.frames:
        t0 = frame.time_min * 60.0
        if snaps:
            samples = [
                (sn.x_km, sn.y_km, sn.alt_m)
                for sn in snaps
                if t0 - 1e-6 <= sn.time_s <= t0 + slot_s + 1e-6
            ]
        else:
            h = frame.hazardous
            samples = [(frame.x_km[h], frame.y_km[h], frame.alt_m[h])]

        for b_idx, band in enumerate(FL_BANDS):
            lo = max(1.0, band.lower_m - VERTICAL_WINDOW_PAD_M)
            hi = band.upper_m + VERTICAL_WINDOW_PAD_M
            chunks: list[np.ndarray] = []
            peak = 0
            for x_km, y_km, alt_m in samples:
                m = (alt_m >= lo) & (alt_m <= hi)
                n = int(np.count_nonzero(m))
                if n:
                    chunks.append(np.column_stack([x_km[m], y_km[m]]))
                    peak = max(peak, n)
            if not chunks:
                continue
            pts = np.vstack(chunks)
            if len(pts) >= MIN_SLOT_POINTS:
                out[(frame.time_min, b_idx)] = SlotBandPoints(frame.time_min, b_idx, pts, peak)
    return out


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
    margin_km_by_band: list[float] | None = None,
) -> tuple[list[HazardSlice], list[list[float]], float]:
    """Slice the debris into 4D (2-minute slot, FL band) polygons plus the static closure.

    Each polygon is the convex hull of where the band's debris is over its whole slot,
    plus the margin. Its fragment count is the most fragments in the band at any one
    instant of the slot, so the density spreads them over the area they sweep, which is
    the time-averaged density an aircraft crossing the polygon flies through.

    margin_km_by_band (at 1.0x uncertainty) defaults to BASE_MARGIN_KM in every band: the
    reference footprint the surrogate and the independent check are measured against.
    A plan passes the calibrated margins from mc_margins().
    """
    slices: list[HazardSlice] = []
    hull_vertices: list[np.ndarray] = []
    risk_mult = risk_threshold_margin_multiplier(risk_threshold_pc)
    base_by_band = margin_km_by_band or [BASE_MARGIN_KM] * len(FL_BANDS)

    for (time_min, b_idx), slot in sorted(swept_slot_points(physics_result).items()):
        band = FL_BANDS[b_idx]
        buffer_km = base_by_band[b_idx] * uncertainty_scale * risk_mult + extra_margin_km
        hull = MultiPoint(slot.points_km).convex_hull
        if hull.geom_type == "Polygon":
            hull_vertices.append(np.asarray(hull.exterior.coords))
        else:
            hull_vertices.append(np.asarray(hull.coords))

        geom = hull.buffer(buffer_km, quad_segs=6)
        area_km2 = float(geom.area)
        lonlat_ring = polygon_local_km_to_lonlat(
            geom, physics_result.origin_lat, physics_result.origin_lon
        )
        count = slot.peak_count
        inside_pc, edge_pc = slice_pc_per_minute(count, area_km2, band.lower_m, band.upper_m)

        slices.append(
            HazardSlice(
                time_min=time_min,
                band_id=band.band_id,
                band_label=band.band_label,
                lower_fl=band.lower_fl,
                upper_fl=band.upper_fl,
                lower_m=band.lower_m,
                upper_m=band.upper_m,
                polygon_lonlat=lonlat_ring,
                area_km2=round(area_km2, 1),
                active_fragments=count,
                peak_risk_pc=inside_pc,
                boundary_risk_pc=edge_pc,
                conformal_margin_km=round(buffer_km, 2),
            )
        )

    if hull_vertices:
        # The hull of every slot's hull is the hull of all the debris positions
        static_geom = MultiPoint(np.vstack(hull_vertices)).convex_hull.buffer(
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


def band_time_closures(
    slices: list[HazardSlice],
    static_polygon_lonlat: list[list[float]],
    static_area_km2: float,
    static_margin_km: float,
    pad_slots: int = 1,
) -> list[HazardSlice]:
    """Close each band over the whole static footprint while debris passes through it.

    For an uncontrolled reentry the per-slot volumes are not reproducible: the breakup
    window spreads a few fragments along thousands of km of track, and where they are in
    a given slot moves by hundreds of km from one Monte Carlo run to the next (a margin
    calibrated to cover that is ~750 km). The static footprint does hold them, so a
    reentry keeps the lateral extent of the static closure and only splits it by flight
    level and time: each band is closed from its first to its last active slot, one slot
    earlier and later to cover the run-to-run spread in timing. Each slot's fragment count
    is the band's peak, spread over the footprint.
    """
    if len(static_polygon_lonlat) < 3:
        return []
    out: list[HazardSlice] = []
    for band in FL_BANDS:
        band_slices = [sl for sl in slices if sl.band_id == band.band_id]
        if not band_slices:
            continue
        first = max(0, min(sl.time_min for sl in band_slices) - 2 * pad_slots)
        last = min(60, max(sl.time_min for sl in band_slices) + 2 * pad_slots)
        peak = max(sl.active_fragments for sl in band_slices)
        inside_pc, edge_pc = slice_pc_per_minute(peak, static_area_km2, band.lower_m, band.upper_m)
        for t in range(first, last + 1, 2):
            out.append(
                HazardSlice(
                    time_min=t,
                    band_id=band.band_id,
                    band_label=band.band_label,
                    lower_fl=band.lower_fl,
                    upper_fl=band.upper_fl,
                    lower_m=band.lower_m,
                    upper_m=band.upper_m,
                    polygon_lonlat=static_polygon_lonlat,
                    area_km2=static_area_km2,
                    active_fragments=peak,
                    peak_risk_pc=inside_pc,
                    boundary_risk_pc=edge_pc,
                    conformal_margin_km=round(static_margin_km, 2),
                )
            )
    out.sort(key=lambda sl: (sl.time_min, BAND_INDEX[sl.band_id]))
    return out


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
