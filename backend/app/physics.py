from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
import numpy as np

from .models import DebrisParticleFrame, WindLayer
from .scenarios import ScenarioDefinition


EARTH_RADIUS_M = 6_371_000.0
GRAVITY_MS2 = 9.80665
AIRCRAFT_TYPICAL_SPEED_MS = 235.0
SIM_DURATION_S = 3600
FRAME_INTERVAL_S = 120  # 2-minute intervals -> 31 frames (0..60 min)
DT_S = 2.0

# US 1976 Standard Atmosphere reference breakpoints (altitude_m, density_kg_m3)
_ATMO_ALT_M = np.array(
    [0.0, 5000.0, 11000.0, 20000.0, 32000.0, 47000.0, 51000.0, 71000.0, 85000.0, 100000.0],
    dtype=np.float64,
)
_ATMO_LOG_RHO = np.log(
    np.array(
        [1.225, 0.7364, 0.3639, 0.0889, 0.0135, 0.00143, 0.00086, 0.000064, 0.0000082, 5.6e-7],
        dtype=np.float64,
    )
)


@dataclass
class SimulationFrameData:
    time_min: int
    lon: np.ndarray
    lat: np.ndarray
    x_km: np.ndarray
    y_km: np.ndarray
    alt_m: np.ndarray
    hazardous: np.ndarray
    mass_kg: np.ndarray
    mass_class: np.ndarray


@dataclass
class PhysicsRunResult:
    frames: list[SimulationFrameData]
    particle_frames: list[DebrisParticleFrame]
    origin_lat: float
    origin_lon: float


def atmospheric_density(alt_m: np.ndarray) -> np.ndarray:
    """Piecewise exponential atmospheric density rho(z) in kg/m^3."""
    clamped = np.clip(alt_m, 0.0, 100000.0)
    log_rho = np.interp(clamped, _ATMO_ALT_M, _ATMO_LOG_RHO)
    return np.exp(log_rho)


def _deterministic_seed(
    scenario_id: str,
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
    num_fragments: int,
) -> int:
    key = (
        f"{scenario_id}|{wind_speed_multiplier:.4f}|{wind_dir_offset_deg:.2f}|"
        f"{breakup_alt_km:.2f}|{uncertainty_scale:.3f}|{num_fragments}"
    )
    digest = hashlib.sha256(key.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "little") % (2**31 - 1)


def _interpolate_wind(
    alt_m: np.ndarray,
    wind_alts: np.ndarray,
    wind_u: np.ndarray,
    wind_v: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    clamped = np.clip(alt_m, wind_alts[0], wind_alts[-1])
    u = np.interp(clamped, wind_alts, wind_u)
    v = np.interp(clamped, wind_alts, wind_v)
    return u, v


def local_km_to_lonlat(
    x_km: np.ndarray | float,
    y_km: np.ndarray | float,
    origin_lat: float,
    origin_lon: float,
) -> tuple[np.ndarray | float, np.ndarray | float]:
    cos_lat = math.cos(math.radians(origin_lat))
    km_per_deg_lat = (math.pi / 180.0) * (EARTH_RADIUS_M / 1000.0)
    km_per_deg_lon = km_per_deg_lat * cos_lat
    lat = origin_lat + y_km / km_per_deg_lat
    lon = origin_lon + x_km / km_per_deg_lon
    return lon, lat


def lonlat_to_local_km(
    lon: np.ndarray | float,
    lat: np.ndarray | float,
    origin_lat: float,
    origin_lon: float,
) -> tuple[np.ndarray | float, np.ndarray | float]:
    cos_lat = math.cos(math.radians(origin_lat))
    km_per_deg_lat = (math.pi / 180.0) * (EARTH_RADIUS_M / 1000.0)
    km_per_deg_lon = km_per_deg_lat * cos_lat
    # Shortest signed longitude difference, so points across the antimeridian
    # (e.g. -179.5 seen from an origin at 179.5) land 1 deg east, not 359 deg west.
    # local_km_to_lonlat then returns longitudes continuous around the origin.
    d_lon = (lon - origin_lon + 180.0) % 360.0 - 180.0
    x_km = d_lon * km_per_deg_lon
    y_km = (lat - origin_lat) * km_per_deg_lat
    return x_km, y_km


def run_monte_carlo_dispersion(
    scenario: ScenarioDefinition,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float = 1.0,
    wind_dir_offset_deg: float = 0.0,
    breakup_alt_km: float | None = None,
    uncertainty_scale: float = 1.0,
    num_fragments: int = 2400,
    seed_override: int | None = None,
) -> PhysicsRunResult:
    """Vectorized 3-DOF ballistic + atmospheric wind-drift debris dispersion simulator."""
    summary = scenario.summary
    alt0_km = breakup_alt_km if breakup_alt_km is not None else summary.default_breakup_alt_km
    seed = (
        seed_override
        if seed_override is not None
        else _deterministic_seed(
            summary.scenario_id,
            wind_speed_multiplier,
            wind_dir_offset_deg,
            alt0_km,
            uncertainty_scale,
            num_fragments,
        )
    )
    rng = np.random.default_rng(seed)

    # Rotate & scale wind profile
    sorted_wind = sorted(wind_profile, key=lambda w: w.alt_m)
    wind_alts = np.array([w.alt_m for w in sorted_wind], dtype=np.float64)
    base_u = np.array([w.u_ms for w in sorted_wind], dtype=np.float64) * wind_speed_multiplier
    base_v = np.array([w.v_ms for w in sorted_wind], dtype=np.float64) * wind_speed_multiplier

    rot_rad = math.radians(wind_dir_offset_deg)
    # Meteorological azimuth shift (+ clockwise) -> mathematical rotation (-rot_rad)
    cos_r = math.cos(-rot_rad)
    sin_r = math.sin(-rot_rad)
    wind_u = base_u * cos_r - base_v * sin_r
    wind_v = base_u * sin_r + base_v * cos_r

    # Sample fragment classes:
    # 0: Heavy core/engines (12%)
    # 1: Medium structural frames/tanks (25%)
    # 2: Light composite panels (33%)
    # 3: Ultra-light thermal tiles / skin sheets (30%)
    probs = np.array([0.12, 0.25, 0.33, 0.30])
    mass_class = rng.choice(4, size=num_fragments, p=probs).astype(np.int32)

    beta = np.empty(num_fragments, dtype=np.float64)
    mass_kg = np.empty(num_fragments, dtype=np.float64)
    dv_sigma = np.empty(num_fragments, dtype=np.float64)

    m0 = mass_class == 0
    m1 = mass_class == 1
    m2 = mass_class == 2
    m3 = mass_class == 3

    beta[m0] = rng.uniform(350.0, 1200.0, size=m0.sum())
    mass_kg[m0] = rng.uniform(25.0, 250.0, size=m0.sum())
    dv_sigma[m0] = 65.0

    beta[m1] = rng.uniform(35.0, 160.0, size=m1.sum())
    mass_kg[m1] = rng.uniform(2.0, 25.0, size=m1.sum())
    dv_sigma[m1] = 115.0

    beta[m2] = rng.uniform(4.5, 22.0, size=m2.sum())
    mass_kg[m2] = rng.uniform(0.20, 2.0, size=m2.sum())
    dv_sigma[m2] = 175.0

    beta[m3] = rng.uniform(0.85, 3.8, size=m3.sum())
    mass_kg[m3] = rng.uniform(0.02, 0.25, size=m3.sum())
    dv_sigma[m3] = 230.0

    # Initial state in local tangent meters (x=East, y=North, z=Altitude)
    heading_rad = math.radians(summary.heading_deg)
    vx0 = summary.initial_speed_ms * math.sin(heading_rad)
    vy0 = summary.initial_speed_ms * math.cos(heading_rad)
    vz0 = summary.initial_vz_ms

    x = rng.normal(0.0, 1200.0 * uncertainty_scale, size=num_fragments)
    y = rng.normal(0.0, 1200.0 * uncertainty_scale, size=num_fragments)
    z = np.clip(
        alt0_km * 1000.0 + rng.normal(0.0, 900.0 * uncertainty_scale, size=num_fragments),
        15000.0,
        110000.0,
    )

    dv_scale = dv_sigma * (0.85 + 0.25 * uncertainty_scale)
    vx = vx0 + rng.normal(0.0, dv_scale)
    vy = vy0 + rng.normal(0.0, dv_scale)
    vz = vz0 + rng.normal(0.0, dv_scale * 0.65)

    # Per-fragment persistent wind perturbation (turbulence & forecast uncertainty)
    wind_err_u = rng.normal(0.0, 6.5 * uncertainty_scale, size=num_fragments)
    wind_err_v = rng.normal(0.0, 6.5 * uncertainty_scale, size=num_fragments)

    # Downsampled particle indices for smooth 3D UI visualization (~210 fragments)
    vis_count = min(210, num_fragments)
    vis_idx = np.linspace(0, num_fragments - 1, vis_count, dtype=np.int32)

    frames: list[SimulationFrameData] = []
    particle_frames: list[DebrisParticleFrame] = []

    steps_total = int(SIM_DURATION_S / DT_S)
    steps_per_frame = int(FRAME_INTERVAL_S / DT_S)

    def _record_frame(time_min: int) -> None:
        x_km = x / 1000.0
        y_km = y / 1000.0
        lon, lat = local_km_to_lonlat(x_km, y_km, summary.breakup_lat, summary.breakup_lon)
        # Aircraft collision kinetic energy includes typical cruise velocity (235 m/s)
        v_rel_sq = vx * vx + vy * vy + vz * vz + AIRCRAFT_TYPICAL_SPEED_MS**2
        ek_j = 0.5 * mass_kg * v_rel_sq
        hazardous = (z > 0.0) & (ek_j > 15.0) & (mass_kg > 0.001)

        frames.append(
            SimulationFrameData(
                time_min=time_min,
                lon=lon.copy(),
                lat=lat.copy(),
                x_km=x_km.copy(),
                y_km=y_km.copy(),
                alt_m=z.copy(),
                hazardous=hazardous,
                mass_kg=mass_kg,
                mass_class=mass_class,
            )
        )

        # Airborne particles for 3D render
        vis_airborne = z[vis_idx] > 20.0
        idx_active = vis_idx[vis_airborne]
        pts = [
            [
                round(float(lon[i]), 4),
                round(float(lat[i]), 4),
                round(float(z[i]), 1),
                int(mass_class[i]),
            ]
            for i in idx_active
        ]
        particle_frames.append(DebrisParticleFrame(time_min=time_min, points=pts))

    _record_frame(0)

    for step in range(1, steps_total + 1):
        airborne = z > 0.0
        if np.any(airborne):
            z_a = z[airborne]
            rho = atmospheric_density(z_a)
            wu, wv = _interpolate_wind(z_a, wind_alts, wind_u, wind_v)
            wu = wu + wind_err_u[airborne]
            wv = wv + wind_err_v[airborne]

            v_rx = vx[airborne] - wu
            v_ry = vy[airborne] - wv
            v_rz = vz[airborne]
            speed_rel = np.sqrt(v_rx * v_rx + v_ry * v_ry + v_rz * v_rz)

            # Semi-implicit drag factor guarantees unconditional stability for low-beta fragments
            drag_coeff = (rho * speed_rel * DT_S) / (2.0 * beta[airborne])
            damp = 1.0 / (1.0 + drag_coeff)

            vx_new = wu + v_rx * damp
            vy_new = wv + v_ry * damp
            vz_new = (v_rz - GRAVITY_MS2 * DT_S) * damp

            x[airborne] += 0.5 * (vx[airborne] + vx_new) * DT_S
            y[airborne] += 0.5 * (vy[airborne] + vy_new) * DT_S
            z_next = z_a + 0.5 * (vz[airborne] + vz_new) * DT_S

            landed = z_next <= 0.0
            if np.any(landed):
                z_next[landed] = 0.0
                vx_new[landed] = 0.0
                vy_new[landed] = 0.0
                vz_new[landed] = 0.0

            vx[airborne] = vx_new
            vy[airborne] = vy_new
            vz[airborne] = vz_new
            z[airborne] = z_next

        if step % steps_per_frame == 0:
            _record_frame(int((step * DT_S) // 60))

    return PhysicsRunResult(
        frames=frames,
        particle_frames=particle_frames,
        origin_lat=summary.breakup_lat,
        origin_lon=summary.breakup_lon,
    )
