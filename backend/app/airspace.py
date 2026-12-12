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
from .physics import FRAME_INTERVAL_S, PhysicsRunResult, local_km_to_lonlat, lonlat_to_local_km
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
MIN_SLOT_AREA_KM2 = 10.0
# Monte Carlo margins per band, calibrated against independent runs
# (scripts/calibrate_mc_margin.py)
MC_MARGIN_PATH = Path(__file__).resolve().parent.parent / "data" / "mc_margin.json"


@lru_cache(maxsize=1)
def _mc_margin_table() -> dict:
    try:
        return json.loads(MC_MARGIN_PATH.read_text())
    except (OSError, ValueError):
        return {}


# A launch breakup this fast (Starship's upper stage near the end of its burn, ~6 km/s) heats
# like a reentry and scatters its debris hundreds of km downrange. Its few surviving fragments
# are too sparse for the launch margins' coverage to apply: some 2-minute slots of a fresh run
# hold a stray fragment or two where the plan's run has none, and no margin covers a volume
# that isn't there. So it keeps the launch margins and reports coverage measured on its own.
SUBORBITAL_SPEED_MS = 3000.0


def margin_regime(summary) -> str:
    """Which calibration a scenario's plan uses: launch_anomaly, launch_suborbital or reentry."""
    if summary.event_type != "launch_anomaly":
        return summary.event_type
    return "launch_suborbital" if summary.initial_speed_ms >= SUBORBITAL_SPEED_MS else "launch_anomaly"


def mc_margins(event_type: str, scenario_id: str | None = None) -> tuple[list[float], float | None]:
    """(margin per band in km at 1.0x uncertainty, held-out coverage %) for the Monte Carlo
    engine, by margin_regime(). A suborbital breakup gets the launch margins and the share of
    slots they covered on independent runs of that scenario (None if it wasn't measured).
    Falls back to BASE_MARGIN_KM, uncalibrated, if the calibration file is missing."""
    if event_type == "launch_suborbital":
        margins, _ = mc_margins("launch_anomaly")
        measured = _mc_margin_table().get("suborbital_replays", {}).get(scenario_id or "")
        return margins, (float(measured["slot_coverage_pct"]) if measured else None)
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
    sample_ids: np.ndarray  # (n,) which instant of the slot each point was sampled at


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
            ids: list[np.ndarray] = []
            peak = 0
            for i, (x_km, y_km, alt_m) in enumerate(samples):
                m = (alt_m >= lo) & (alt_m <= hi)
                n = int(np.count_nonzero(m))
                if n:
                    chunks.append(np.column_stack([x_km[m], y_km[m]]))
                    ids.append(np.full(n, i, dtype=np.int32))
                    peak = max(peak, n)
            if not chunks:
                continue
            pts = np.vstack(chunks)
            if len(pts) >= MIN_SLOT_POINTS:
                out[(frame.time_min, b_idx)] = SlotBandPoints(
                    frame.time_min, b_idx, pts, peak, np.concatenate(ids)
                )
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


# Reentries: the footprint is cut into stretches of ground track this long
TRACK_SEGMENT_KM = 150.0
# A fragment this close to a stretch counts as over it (the static closure's buffer)
TRACK_SEGMENT_PAD_KM = STATIC_BUFFER_KM


def track_segment_closures(
    physics_result: PhysicsRunResult,
    static_polygon_lonlat: list[list[float]],
    heading_deg: float,
    static_margin_km: float,
    uncertainty_scale: float = 1.0,
    pad_slots: int = 1,
) -> list[HazardSlice]:
    """Close each stretch of a reentry's footprint, band by band, only while debris is over it.

    Per-slot volumes are not reproducible for a reentry: the breakup window spreads a few
    fragments along thousands of km of track, and where they are in a given 2-minute slot
    moves by hundreds of km from one Monte Carlo run to the next (a margin calibrated to
    cover that is ~750 km). The static footprint does hold them, and so do coarser cells of
    it: the footprint is cut across the track into TRACK_SEGMENT_KM stretches, and each
    (band, stretch) is closed from the first to the last slot any fragment is within
    TRACK_SEGMENT_PAD_KM of it, one slot earlier and later for the run-to-run spread in
    timing. Adjacent closed stretches form one volume; its density is the densest
    stretch's (peak fragments at one instant over the stretch's area), so merging never
    dilutes it.
    """
    if len(static_polygon_lonlat) < 3:
        return []
    origin_lat, origin_lon = physics_result.origin_lat, physics_result.origin_lon
    ring = np.asarray(static_polygon_lonlat, dtype=np.float64)
    sx, sy = lonlat_to_local_km(ring[:, 0], ring[:, 1], origin_lat, origin_lon)
    footprint = Polygon(np.column_stack([sx, sy])).buffer(0)
    h = math.radians(heading_deg)
    ux, uy = math.sin(h), math.cos(h)
    along = sx * ux + sy * uy
    a_min = float(along.min())
    n_seg = max(1, int(math.ceil((float(along.max()) - a_min) / TRACK_SEGMENT_KM)))
    pad_km = TRACK_SEGMENT_PAD_KM * uncertainty_scale

    def stretch(k0: int, k1: int) -> Polygon:
        a0 = a_min + k0 * TRACK_SEGMENT_KM
        a1 = a_min + (k1 + 1) * TRACK_SEGMENT_KM
        w = 1.0e4  # far wider than any footprint
        return footprint.intersection(
            Polygon(
                [
                    (a0 * ux + w * uy, a0 * uy - w * ux),
                    (a1 * ux + w * uy, a1 * uy - w * ux),
                    (a1 * ux - w * uy, a1 * uy + w * ux),
                    (a0 * ux - w * uy, a0 * uy + w * ux),
                ]
            )
        )

    seg_area = [max(MIN_SLOT_AREA_KM2, float(stretch(k, k).area)) for k in range(n_seg)]

    # (band, stretch) -> active slots and the peak fragments over it at one instant
    first: dict[tuple[int, int], int] = {}
    last: dict[tuple[int, int], int] = {}
    peak: dict[tuple[int, int], int] = {}
    for (t, b_idx), slot in swept_slot_points(physics_result).items():
        a = slot.points_km[:, 0] * ux + slot.points_km[:, 1] * uy
        k_lo = np.floor((a - pad_km - a_min) / TRACK_SEGMENT_KM).astype(np.int64)
        k_hi = np.floor((a + pad_km - a_min) / TRACK_SEGMENT_KM).astype(np.int64)
        for k in range(max(0, int(k_lo.min())), min(n_seg - 1, int(k_hi.max())) + 1):
            over = (k_lo <= k) & (k_hi >= k)
            if not np.any(over):
                continue
            key = (b_idx, k)
            first[key] = min(first.get(key, t), t)
            last[key] = max(last.get(key, t), t)
            at_once = int(np.bincount(slot.sample_ids[over]).max())
            peak[key] = max(peak.get(key, 0), at_once)

    out: list[HazardSlice] = []
    for b_idx, band in enumerate(FL_BANDS):
        keys = [key for key in first if key[0] == b_idx]
        for t in range(0, 61, 2):
            active = sorted(
                k
                for (_, k) in keys
                if first[(b_idx, k)] - 2 * pad_slots <= t <= last[(b_idx, k)] + 2 * pad_slots
            )
            groups: list[list[int]] = []
            for k in active:
                if groups and k == groups[-1][-1] + 1:
                    groups[-1].append(k)
                else:
                    groups.append([k])
            for g in groups:
                poly = stretch(g[0], g[-1])
                if poly.is_empty:
                    continue
                if poly.geom_type != "Polygon":
                    poly = max(poly.geoms, key=lambda p: p.area)
                area_km2 = float(poly.area)
                density = max(peak[(b_idx, k)] / seg_area[k] for k in g)
                count = max(1, int(math.ceil(density * area_km2)))
                inside_pc, edge_pc = slice_pc_per_minute(count, area_km2, band.lower_m, band.upper_m)
                out.append(
                    HazardSlice(
                        time_min=t,
                        band_id=band.band_id,
                        band_label=band.band_label,
                        lower_fl=band.lower_fl,
                        upper_fl=band.upper_fl,
                        lower_m=band.lower_m,
                        upper_m=band.upper_m,
                        polygon_lonlat=polygon_local_km_to_lonlat(
                            poly, origin_lat, origin_lon, max_vertices=36
                        ),
                        area_km2=round(area_km2, 1),
                        active_fragments=count,
                        peak_risk_pc=inside_pc,
                        boundary_risk_pc=edge_pc,
                        conformal_margin_km=round(static_margin_km, 2),
                    )
                )
    out.sort(key=lambda sl: (sl.time_min, BAND_INDEX[sl.band_id]))
    return out


def extend_band_holds(slices: list[HazardSlice], hold_extra_min: dict[str, int]) -> list[HazardSlice]:
    """Keep each held band's last volumes closed for its extra minutes (within the hour).

    A hold is an administrative extension: the debris has left, so the copies carry no
    fragments and Pc 0. Traffic is still routed round them (a route is unsafe once it enters
    a volume, whatever its Pc), so the plan's headline, delays and CO2 follow the hold."""
    if not hold_extra_min:
        return slices
    out = list(slices)
    for band in FL_BANDS:
        extra = int(hold_extra_min.get(band.band_id, 0))
        if extra <= 0:
            continue
        band_slices = [s for s in slices if s.band_id == band.band_id]
        if not band_slices:
            continue
        last_min = max(s.time_min for s in band_slices)
        last = [s for s in band_slices if s.time_min == last_min]
        reopen = min(60, last_min + 2 + extra)
        for t in range(last_min + 2, reopen, 2):
            out.extend(
                s.model_copy(
                    update={
                        "time_min": t,
                        "active_fragments": 0,
                        "peak_risk_pc": 0.0,
                        "boundary_risk_pc": 0.0,
                        "held": True,
                    }
                )
                for s in last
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
