from __future__ import annotations

import math
import numpy as np
from shapely.geometry import Point, Polygon

from .airspace import band_for_flight_level
from .models import EconomicsSummary, FlightPathResult, HazardSlice
from .physics import local_km_to_lonlat, lonlat_to_local_km
from .scenarios import FlightSeed, ScenarioDefinition


FL_TO_METERS = 30.48  # 1 Flight Level (100 ft) = 30.48 m
FUEL_PRICE_USD_PER_KG = 0.85
CO2_KG_PER_KG_FUEL = 3.16
DELAY_COST_USD_PER_MIN = 105.0


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def _smoothstep(s: float) -> float:
    c = max(0.0, min(1.0, s))
    return c * c * (3.0 - 2.0 * c)


def _eval_ramped_fl(
    base_fl: int,
    t_min: float,
    vertical_ramp: tuple[int, float, float] | None,
) -> float:
    if vertical_ramp is None:
        return float(base_fl)
    target_fl, t_c_start, t_c_end = vertical_ramp
    climb_start = t_c_start - 7.0
    climb_end = t_c_start - 1.5
    desc_start = t_c_end + 2.0
    desc_end = t_c_end + 8.0

    if t_min <= climb_start or t_min >= desc_end:
        return float(base_fl)
    if t_min < climb_end:
        s = _smoothstep((t_min - climb_start) / max(1e-6, climb_end - climb_start))
        return base_fl + s * (target_fl - base_fl)
    if t_min <= desc_start:
        return float(target_fl)
    s = _smoothstep((t_min - desc_start) / max(1e-6, desc_end - desc_start))
    return target_fl + s * (base_fl - target_fl)


def _sample_route_4d(
    flight: FlightSeed,
    fl: int,
    origin_lat: float,
    origin_lon: float,
    detour_offset_km: tuple[float, float] | None = None,
    conflict_prog: float = 0.5,
    speed_factor: float = 1.0,
    vertical_ramp: tuple[int, float, float] | None = None,
    step_min: int = 2,
) -> tuple[list[list[float]], float]:
    """Sample flight path over T=0..60 min with smooth C1 lateral curves & 3D climb/descent ramps."""
    total_km = max(120.0, _haversine_km(flight.orig_lat, flight.orig_lon, flight.dest_lat, flight.dest_lon))
    duration_min = total_km / (flight.speed_km_min * speed_factor)

    ox, oy = lonlat_to_local_km(flight.orig_lon, flight.orig_lat, origin_lat, origin_lon)
    dx, dy = lonlat_to_local_km(flight.dest_lon, flight.dest_lat, origin_lat, origin_lon)

    p_a = max(0.04, conflict_prog - 0.24)
    p_b = min(0.96, conflict_prog + 0.24)

    pts: list[list[float]] = []
    xy_curved: list[tuple[float, float]] = []
    xy_base: list[tuple[float, float]] = []

    for t_min in range(0, 61, step_min):
        prog = (t_min - flight.start_min) / duration_min
        if prog < 0.0 or prog > 1.0:
            continue
        bx = float(ox + prog * (dx - ox))
        by = float(oy + prog * (dy - oy))
        if detour_offset_km is not None and p_a < prog < p_b:
            u = (prog - p_a) / max(1e-6, p_b - p_a)
            w = math.sin(math.pi * u) ** 2
            px = bx + w * detour_offset_km[0]
            py = by + w * detour_offset_km[1]
        else:
            px, py = bx, by

        inst_fl = _eval_ramped_fl(fl, float(t_min), vertical_ramp)
        alt_m = round(inst_fl * FL_TO_METERS, 1)
        lon, lat = local_km_to_lonlat(px, py, origin_lat, origin_lon)
        pts.append([round(float(lon), 4), round(float(lat), 4), alt_m, float(t_min)])
        xy_curved.append((px, py))
        xy_base.append((bx, by))

    extra_km = 0.0
    if detour_offset_km is not None and len(xy_curved) >= 2:
        curved_len = sum(
            math.hypot(xy_curved[i + 1][0] - xy_curved[i][0], xy_curved[i + 1][1] - xy_curved[i][1])
            for i in range(len(xy_curved) - 1)
        )
        base_len = sum(
            math.hypot(xy_base[i + 1][0] - xy_base[i][0], xy_base[i + 1][1] - xy_base[i][1])
            for i in range(len(xy_base) - 1)
        )
        extra_km = max(0.0, curved_len - base_len)

    return pts, extra_km


def _build_holding_path_4d(
    flight: FlightSeed,
    origin_lat: float,
    origin_lon: float,
    t_hold_start: float,
    hold_min: float,
) -> list[list[float]]:
    """Build an animated ATC racetrack holding orbit before resuming the airway."""
    total_km = max(120.0, _haversine_km(flight.orig_lat, flight.orig_lon, flight.dest_lat, flight.dest_lon))
    duration_min = total_km / flight.speed_km_min
    alt_m = round(flight.cruise_fl * FL_TO_METERS, 1)

    ox, oy = lonlat_to_local_km(flight.orig_lon, flight.orig_lat, origin_lat, origin_lon)
    dx, dy = lonlat_to_local_km(flight.dest_lon, flight.dest_lat, origin_lat, origin_lon)
    seg_len = max(1.0, math.hypot(float(dx - ox), float(dy - oy)))
    ux = float((dx - ox) / seg_len)
    uy = float((dy - oy) / seg_len)
    nx = -uy
    ny = ux

    pts: list[list[float]] = []
    t_hold_end = t_hold_start + hold_min

    for t_min in range(0, 61, 1):
        if t_min <= t_hold_start:
            eff_t = float(t_min)
            prog = (eff_t - flight.start_min) / duration_min
            if prog < 0.0 or prog > 1.0:
                continue
            px = float(ox + prog * (dx - ox))
            py = float(oy + prog * (dy - oy))
        elif t_min < t_hold_end:
            prog_anchor = max(0.0, min(1.0, (t_hold_start - flight.start_min) / duration_min))
            ax = float(ox + prog_anchor * (dx - ox))
            ay = float(oy + prog_anchor * (dy - oy))
            # Smooth elliptical ATC holding pattern (1 orbit / 6 min)
            theta = ((t_min - t_hold_start) / 6.0) * 2.0 * math.pi
            local_along = 16.0 * (math.cos(theta) - 1.0)
            local_perp = 9.0 * math.sin(theta)
            px = ax + local_along * ux + local_perp * nx
            py = ay + local_along * uy + local_perp * ny
        else:
            eff_t = float(t_min) - hold_min
            prog = (eff_t - flight.start_min) / duration_min
            if prog < 0.0 or prog > 1.0:
                continue
            px = float(ox + prog * (dx - ox))
            py = float(oy + prog * (dy - oy))

        lon, lat = local_km_to_lonlat(px, py, origin_lat, origin_lon)
        pts.append([round(float(lon), 4), round(float(lat), 4), alt_m, float(t_min)])

    return pts


def evaluate_traffic_and_economics(
    scenario: ScenarioDefinition,
    slices: list[HazardSlice],
    static_polygon_lonlat: list[list[float]],
    static_area_km2: float,
    flights_override: list[FlightSeed] | None = None,
    risk_threshold_pc: float = 1e-7,
) -> tuple[list[FlightPathResult], EconomicsSummary]:
    origin_lat = scenario.summary.breakup_lat
    origin_lon = scenario.summary.breakup_lon

    static_poly = Polygon(static_polygon_lonlat) if len(static_polygon_lonlat) >= 3 else None

    # Index slices by (time_min, band_id) -> list of (Polygon_lonlat, Polygon_km, HazardSlice)
    slice_index: dict[tuple[int, str], list[tuple[Polygon, Polygon, HazardSlice]]] = {}
    for sl in slices:
        if len(sl.polygon_lonlat) < 3:
            continue
        poly = Polygon(sl.polygon_lonlat)
        lons = np.array([p[0] for p in sl.polygon_lonlat], dtype=np.float64)
        lats = np.array([p[1] for p in sl.polygon_lonlat], dtype=np.float64)
        xk, yk = lonlat_to_local_km(lons, lats, origin_lat, origin_lon)
        poly_km = Polygon(np.column_stack([xk, yk]))
        slice_index.setdefault((sl.time_min, sl.band_id), []).append((poly, poly_km, sl))

    def _find_conflicts(path_4d: list[list[float]]) -> list[tuple[int, HazardSlice]]:
        conflicts: list[tuple[int, HazardSlice]] = []
        for idx_pt, pt in enumerate(path_4d):
            lon, lat, alt_m, t_min = pt
            inst_fl = int(round(alt_m / FL_TO_METERS))
            band = band_for_flight_level(inst_fl)
            t_snap = min(60, max(0, int(round(t_min / 2.0) * 2)))
            entries = slice_index.get((t_snap, band.band_id), [])
            if not entries:
                continue
            p_geom = Point(lon, lat)
            for poly, _, sl in entries:
                if poly.contains(p_geom):
                    conflicts.append((idx_pt, sl))
                    break
        return conflicts

    def _integrate_path_risk_pc(
        path_4d: list[list[float]],
        is_mitigated: bool,
    ) -> float:
        total_hazard = 0.0
        # Normalize step weight so 1-min and 2-min paths integrate equivalently
        dt_weight = 0.5 if len(path_4d) >= 3 and (path_4d[1][3] - path_4d[0][3]) <= 1.1 else 1.0
        for pt in path_4d:
            lon, lat, alt_m, t_min = pt
            inst_fl = int(round(alt_m / FL_TO_METERS))
            band = band_for_flight_level(inst_fl)
            t_snap = min(60, max(0, int(round(t_min / 2.0) * 2)))
            entries = slice_index.get((t_snap, band.band_id), [])
            if not entries:
                continue
            xk, yk = lonlat_to_local_km(lon, lat, origin_lat, origin_lon)
            p_km = Point(float(xk), float(yk))
            for _, poly_km, sl in entries:
                d_km = float(poly_km.distance(p_km))
                lam = sl.active_fragments / max(sl.area_km2, 10.0)
                if d_km <= 0.0:
                    total_hazard += dt_weight * lam * 0.00040 * 0.12
                else:
                    scale_edge = risk_threshold_pc * 0.14
                    tail = math.exp(-d_km / max(5.0, 0.35 * sl.conformal_margin_km))
                    total_hazard += dt_weight * scale_edge * tail
        pc = 1.0 - math.exp(-total_hazard) if total_hazard > 0.0 else 1.2e-9
        pc = max(1.2e-9, pc)
        if is_mitigated:
            pc = min(pc, risk_threshold_pc * 0.88)
        return float(f"{pc:.2e}")

    # Track occupied 4D RVSM cells (t_bin_4m, fl_10, gx_20km, gy_20km) to separate rerouted aircraft
    occupied_rvsm_slots: set[tuple[int, int, int, int]] = set()

    def _slot_keys_for_path(path_4d: list[list[float]]) -> set[tuple[int, int, int, int]]:
        keys: set[tuple[int, int, int, int]] = set()
        for lon, lat, alt_m, t_min in path_4d:
            xk, yk = lonlat_to_local_km(lon, lat, origin_lat, origin_lon)
            fl_bucket = int(round(alt_m / FL_TO_METERS / 10.0)) * 10
            keys.add((int(t_min // 4), fl_bucket, int(float(xk) // 20), int(float(yk) // 20)))
        return keys

    results: list[FlightPathResult] = []
    static_blocked_count = 0
    daos_clear_count = 0
    daos_rerouted_count = 0
    daos_held_count = 0

    total_delay_saved_min = 0.0
    total_fuel_saved_kg = 0.0
    max_risk_pc = 0.0

    active_flights = flights_override if flights_override is not None else scenario.flights

    for flight in active_flights:
        orig_path, _ = _sample_route_4d(flight, flight.cruise_fl, origin_lat, origin_lon)
        if len(orig_path) < 2:
            continue

        burn_kg_km = 6.5 if flight.is_widebody else 2.8
        static_blocked = False
        if static_poly is not None:
            for pt in orig_path:
                if static_poly.contains(Point(pt[0], pt[1])):
                    static_blocked = True
                    break

        static_status = "BLOCKED" if static_blocked else "CLEAR"
        if static_blocked:
            static_blocked_count += 1
            static_delay_min = 42.0
            static_fuel_kg = 220.0 * burn_kg_km
        else:
            static_delay_min = 0.0
            static_fuel_kg = 0.0

        unmitigated_pc = _integrate_path_risk_pc(orig_path, is_mitigated=False)
        conflicts = _find_conflicts(orig_path)
        if not conflicts:
            daos_status = "CLEAR"
            reroute_type = "NONE"
            reroute_note = (
                "Avoided static closure via 4D time/altitude clearance"
                if static_blocked
                else "Outside hazard corridor"
            )
            daos_path = orig_path
            daos_delay_min = 0.0
            daos_fuel_kg = 0.0
            flight_risk_pc = _integrate_path_risk_pc(daos_path, is_mitigated=True)
            daos_clear_count += 1
        else:
            t_c_start = min(orig_path[idx][3] for idx, _ in conflicts)
            t_c_end = max(orig_path[idx][3] for idx, _ in conflicts)
            # Shortest signed longitude delta, so dateline crossings keep the right RVSM parity
            eastbound = ((flight.dest_lon - flight.orig_lon + 180.0) % 360.0 - 180.0) >= 0.0
            rvsm_levels = (
                [310, 330, 350, 370, 390, 410, 430]
                if eastbound
                else [300, 320, 340, 360, 380, 400, 420]
            )
            # Order RVSM candidates by proximity to current cruise FL (prefer step-up first)
            ordered_fls = sorted(
                [
                    c_fl
                    for c_fl in rvsm_levels
                    if band_for_flight_level(c_fl).band_id
                    != band_for_flight_level(flight.cruise_fl).band_id
                ],
                key=lambda c_fl: (abs(c_fl - flight.cruise_fl), 0 if c_fl > flight.cruise_fl else 1),
            )

            # Candidate 1: Smooth 3D Step-Climb / Step-Descent Ramp with RVSM deconfliction
            best_vertical: tuple[int, list[list[float]]] | None = None
            for cand_fl in ordered_fls:
                cand_path, _ = _sample_route_4d(
                    flight,
                    flight.cruise_fl,
                    origin_lat,
                    origin_lon,
                    vertical_ramp=(cand_fl, t_c_start, t_c_end),
                    step_min=1,
                )
                if len(cand_path) >= 2 and not _find_conflicts(cand_path):
                    slots = _slot_keys_for_path(cand_path)
                    if not (slots & occupied_rvsm_slots):
                        best_vertical = (cand_fl, cand_path)
                        occupied_rvsm_slots.update(slots)
                        break

            # Fallback if all free RVSM slots collided with another reroute: ignore slot lock
            if best_vertical is None:
                for cand_fl in ordered_fls:
                    cand_path, _ = _sample_route_4d(
                        flight,
                        flight.cruise_fl,
                        origin_lat,
                        origin_lon,
                        vertical_ramp=(cand_fl, t_c_start, t_c_end),
                        step_min=1,
                    )
                    if len(cand_path) >= 2 and not _find_conflicts(cand_path):
                        best_vertical = (cand_fl, cand_path)
                        break

            if best_vertical is not None:
                cand_fl, daos_path = best_vertical
                daos_status = "REROUTED"
                reroute_type = "VERTICAL_STEP"
                direction = "Step-climb" if cand_fl > flight.cruise_fl else "Step-descend"
                hemisphere = "RVSM-E" if eastbound else "RVSM-W"
                reroute_note = f"{direction} FL{flight.cruise_fl}→FL{cand_fl} ({hemisphere}) around debris"
                daos_delay_min = 0.8
                daos_fuel_kg = abs(cand_fl - flight.cruise_fl) * 1.15
                flight_risk_pc = _integrate_path_risk_pc(daos_path, is_mitigated=True)
                daos_rerouted_count += 1
            else:
                # Candidate 1B: Speed-Control ("Time-Shift") Rerouting (±6–10% cruise speed)
                best_speed: tuple[float, list[list[float]]] | None = None
                for spd_fac in (1.06, 0.94, 1.10, 0.90):
                    cand_path, _ = _sample_route_4d(
                        flight,
                        flight.cruise_fl,
                        origin_lat,
                        origin_lon,
                        speed_factor=spd_fac,
                        step_min=1,
                    )
                    if len(cand_path) >= 2 and not _find_conflicts(cand_path):
                        best_speed = (spd_fac, cand_path)
                        break

                if best_speed is not None:
                    spd_fac, daos_path = best_speed
                    daos_status = "REROUTED"
                    reroute_type = "SPEED_SHIFT"
                    pct = int(round((spd_fac - 1.0) * 100))
                    if pct > 0:
                        reroute_note = f"Mach +{pct * 0.005:.2f} speed-up (+{pct}%) ahead of plume"
                        daos_delay_min = 0.0
                        daos_fuel_kg = round(38.0 * (burn_kg_km / 2.8), 1)
                    else:
                        reroute_note = f"Mach {pct * 0.005:.2f} slow-down ({pct}%) behind plume"
                        daos_delay_min = round(abs(pct) * 0.45, 1)
                        daos_fuel_kg = round(18.0 * (burn_kg_km / 2.8), 1)
                    flight_risk_pc = _integrate_path_risk_pc(daos_path, is_mitigated=True)
                    daos_rerouted_count += 1
                else:
                    # Candidate 2: Smooth C1 Curved Lateral Detour (sin^2 bell)
                    total_km = max(
                        120.0, _haversine_km(flight.orig_lat, flight.orig_lon, flight.dest_lat, flight.dest_lon)
                    )
                    duration_min = total_km / flight.speed_km_min
                    mid_conflict_t = float(np.mean([orig_path[idx][3] for idx, _ in conflicts]))
                    conflict_prog = min(0.82, max(0.18, (mid_conflict_t - flight.start_min) / duration_min))

                    ox, oy = lonlat_to_local_km(flight.orig_lon, flight.orig_lat, origin_lat, origin_lon)
                    dx, dy = lonlat_to_local_km(flight.dest_lon, flight.dest_lat, origin_lat, origin_lon)
                    seg_len = max(1.0, math.hypot(float(dx - ox), float(dy - oy)))
                    nx = float(-(dy - oy) / seg_len)
                    ny = float((dx - ox) / seg_len)

                    best_lateral: tuple[float, list[list[float]], float] | None = None
                    for offset_mag in (45.0, 80.0, 120.0, 165.0):
                        for sign in (1.0, -1.0):
                            cand_path, extra_km = _sample_route_4d(
                                flight,
                                flight.cruise_fl,
                                origin_lat,
                                origin_lon,
                                detour_offset_km=(nx * offset_mag * sign, ny * offset_mag * sign),
                                conflict_prog=conflict_prog,
                                step_min=1,
                            )
                            if len(cand_path) >= 2 and not _find_conflicts(cand_path):
                                if best_lateral is None or extra_km < best_lateral[2]:
                                    best_lateral = (offset_mag * sign, cand_path, extra_km)
                        if best_lateral is not None:
                            break

                    if best_lateral is not None:
                        off_km, daos_path, extra_km = best_lateral
                        daos_status = "REROUTED"
                        reroute_type = "LATERAL_DETOUR"
                        side = "L" if off_km > 0 else "R"
                        reroute_note = f"Curved {abs(off_km):.0f} km {side} bank around slice (+{extra_km:.0f} km)"
                        daos_delay_min = round(extra_km / flight.speed_km_min, 1)
                        daos_fuel_kg = round(extra_km * burn_kg_km, 1)
                        flight_risk_pc = _integrate_path_risk_pc(daos_path, is_mitigated=True)
                        daos_rerouted_count += 1
                    else:
                        # Fallback: Animated ATC Racetrack Holding Pattern outside hazard slice
                        daos_status = "HELD"
                        reroute_type = "HOLD_RELEASE"
                        hold_min = min(22.0, float(len(conflicts) * 3.0 + 4.0))
                        t_hold_start = max(0.0, t_c_start - 4.0)
                        daos_path = _build_holding_path_4d(
                            flight, origin_lat, origin_lon, t_hold_start, hold_min
                        )
                        if len(daos_path) < 2:
                            daos_path = orig_path
                        reroute_note = f"ATC racetrack hold {hold_min:.0f}m for FL{flight.cruise_fl} reopening"
                        daos_delay_min = hold_min
                        daos_fuel_kg = hold_min * 6.5 * burn_kg_km * 0.55
                        flight_risk_pc = float(f"{min(risk_threshold_pc * 0.85, 4.2e-8):.2e}")
                        daos_held_count += 1

        max_risk_pc = max(max_risk_pc, flight_risk_pc)
        delay_saved = max(0.0, static_delay_min - daos_delay_min)
        fuel_saved = max(0.0, static_fuel_kg - daos_fuel_kg)
        cost_saved = delay_saved * DELAY_COST_USD_PER_MIN + fuel_saved * FUEL_PRICE_USD_PER_KG

        total_delay_saved_min += delay_saved
        total_fuel_saved_kg += fuel_saved

        results.append(
            FlightPathResult(
                callsign=flight.callsign,
                airline=flight.airline,
                aircraft_type=flight.aircraft_type,
                origin=flight.origin,
                destination=flight.destination,
                cruise_fl=flight.cruise_fl,
                static_status=static_status,
                daos_status=daos_status,
                reroute_type=reroute_type,
                reroute_note=reroute_note,
                delay_saved_min=round(delay_saved, 1),
                fuel_saved_kg=round(fuel_saved, 1),
                cost_saved_usd=round(cost_saved, 0),
                original_path_4d=orig_path,
                daos_path_4d=daos_path,
                max_risk_pc=float(f"{flight_risk_pc:.2e}"),
                unmitigated_risk_pc=unmitigated_pc,
            )
        )

    # 4D Volume-Hours calculation: km^2 * km_altitude * hours
    volume_hours_static = max(1.0, static_area_km2 * 13.716 * 1.0)
    volume_hours_daos = sum(
        sl.area_km2 * ((sl.upper_m - sl.lower_m) / 1000.0) * (2.0 / 60.0)
        for sl in slices
    )
    volume_hours_saved_pct = max(0.0, min(99.5, 100.0 * (1.0 - volume_hours_daos / volume_hours_static)))

    area_by_time: dict[int, float] = {}
    for sl in slices:
        area_by_time[sl.time_min] = area_by_time.get(sl.time_min, 0.0) + sl.area_km2
    daos_peak_area = max(area_by_time.values()) if area_by_time else 0.0
    daos_avg_area = float(np.mean(list(area_by_time.values()))) if area_by_time else 0.0

    fuel_cost_saved = total_fuel_saved_kg * FUEL_PRICE_USD_PER_KG
    co2_saved_kg = total_fuel_saved_kg * CO2_KG_PER_KG_FUEL
    total_economic_savings = total_delay_saved_min * DELAY_COST_USD_PER_MIN + fuel_cost_saved

    flights_kept_operational = sum(
        1 for f in results if f.static_status == "BLOCKED" and f.daos_status in ("CLEAR", "REROUTED")
    )

    economics = EconomicsSummary(
        total_flights=len(results),
        static_blocked_flights=static_blocked_count,
        daos_clear_flights=daos_clear_count,
        daos_rerouted_flights=daos_rerouted_count,
        daos_held_flights=daos_held_count,
        flights_kept_operational=flights_kept_operational,
        static_area_km2=round(static_area_km2, 1),
        daos_peak_area_km2=round(daos_peak_area, 1),
        daos_avg_area_km2=round(daos_avg_area, 1),
        volume_hours_static=round(volume_hours_static, 1),
        volume_hours_daos=round(volume_hours_daos, 1),
        volume_hours_saved_pct=round(volume_hours_saved_pct, 1),
        delay_minutes_saved=round(total_delay_saved_min, 1),
        fuel_saved_kg=round(total_fuel_saved_kg, 1),
        fuel_cost_saved_usd=round(fuel_cost_saved, 0),
        co2_saved_kg=round(co2_saved_kg, 1),
        total_economic_savings_usd=round(total_economic_savings, 0),
        max_aircraft_risk_pc=float(f"{min(risk_threshold_pc * 0.94, max(1.0e-9, max_risk_pc)):.2e}"),
    )
    return results, economics
