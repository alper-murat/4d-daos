from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass, field
import numpy as np

from . import breakup_model as sbm
from .models import DebrisFootprint, DebrisParticleFrame, FragmentEvent, WindLayer
from .scenarios import ScenarioDefinition


EARTH_RADIUS_M = 6_371_000.0
GRAVITY_MS2 = 9.80665
# Aircraft hazard criterion: a fragment is hazardous to aircraft above this mass. In the
# Range Commanders Council's aircraft vulnerability work (RCC 321-23), steel or aluminium
# pieces as small as 1 g can critically damage a windshield or an engine (tungsten 0.5 g).
# Every such fragment is counted as if it could bring the aircraft down. That is
# conservative: the RCC models take only fragments over 300 g as catastrophic wherever
# they hit. There is no energy test. 15 J is the threshold for injuring a person on the
# ground; an aircraft at 235 m/s meets a 1 g fragment with at least 28 J.
AIRCRAFT_HAZARD_MIN_MASS_KG = 0.001

# Launch breakups: fragments from the NASA Standard Breakup Model for a rocket-body explosion
# (app/breakup_model.py). The default 2,400 fragments are the model's count down to 2.4 cm
# (S = 1); another fragment count scales S, so the sizes keep the same distribution.
LAUNCH_FRAGMENTS_DEFAULT = 2400
LAUNCH_LC_MIN_M = sbm.explosion_lc_min(LAUNCH_FRAGMENTS_DEFAULT)
LAUNCH_LC_MAX_M = 2.5
LAUNCH_DV_MAX_MS = 1000.0
# Drag coefficient of a tumbling fragment falling through the atmosphere (ballistic
# coefficient m / (Cd A))
FRAGMENT_DRAG_COEFF = 1.0
LAUNCH_FRAGMENT_MODEL = "sbm"  # or "classes": the four hand-set classes reentries use
# Intact heavy parts the NASA model, fitted to fragments, does not produce: a Starship-class
# upper stage's six Raptor engines (three sea-level, three vacuum). Mass and size are Raptor
# 2's (Wikipedia, "SpaceX Raptor"); the vacuum engines' are not published there, so all six
# use them. They come out of the breakup whole and, being dense, fly furthest.
LAUNCH_ENGINES = 6
ENGINE_MASS_KG = 1630.0
ENGINE_LENGTH_M = 3.1
ENGINE_DIAMETER_M = 1.3
SIM_DURATION_S = 3600
FRAME_INTERVAL_S = 120  # 2-minute intervals -> 31 frames (0..60 min)
DT_S = 2.0
# Top of controlled airspace the hazard volumes cover (FL450) plus the vertical pad
SNAPSHOT_CEILING_M = 13716.0 + 650.0
# Snapshots for sweeping each 2-minute hazard slot over the debris motion inside it
SWEEP_INTERVAL_S = 10.0
# A drawn fragment that burns up is followed this long after its breakup; it is gone
# once this share of its heating (sqrt(rho) * v^3 over time) has happened
BURN_TRACK_S = 360.0
BURN_DEMISE_HEAT_SHARE = 0.85
BURN_PATH_EVERY_S = 6.0

# US 1976 Standard Atmosphere reference breakpoints (altitude_m, density_kg_m3)
# Above 100 km, US 1976 table values to 200 km, for a breakup near the top of a suborbital
# climb (Starship's upper stage peaks near 150 km)
_ATMO_ALT_M = np.array(
    [0.0, 5000.0, 11000.0, 20000.0, 32000.0, 47000.0, 51000.0, 71000.0, 85000.0, 100000.0,
     110000.0, 120000.0, 130000.0, 140000.0, 150000.0, 160000.0, 180000.0, 200000.0],
    dtype=np.float64,
)
_ATMO_LOG_RHO = np.log(
    np.array(
        [1.225, 0.7364, 0.3639, 0.0889, 0.0135, 0.00143, 0.00086, 0.000064, 0.0000082, 5.6e-7,
         9.708e-8, 2.222e-8, 8.152e-9, 3.831e-9, 2.076e-9, 1.233e-9, 5.194e-10, 2.541e-10],
        dtype=np.float64,
    )
)
# Highest breakup the dispersion starts from (and the atmosphere table's top is above it)
MAX_BREAKUP_ALT_M = 160000.0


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
class FragmentSnapshot:
    """Hazardous fragments in controlled airspace (below FL450 + pad) at one instant."""

    time_s: float
    x_km: np.ndarray
    y_km: np.ndarray
    alt_m: np.ndarray


@dataclass
class PhysicsRunResult:
    frames: list[SimulationFrameData]
    particle_frames: list[DebrisParticleFrame]
    origin_lat: float
    origin_lon: float
    # Filled only when run_monte_carlo_dispersion is asked for snapshot_interval_s
    snapshots: list[FragmentSnapshot] = field(default_factory=list)
    # How each drawn fragment ends: burn-up or impact (time order)
    fragment_events: list[FragmentEvent] = field(default_factory=list)
    # Where every surviving fragment reaches the surface within the hour, and how many survive
    footprint: DebrisFootprint | None = None


def atmospheric_density(alt_m: np.ndarray) -> np.ndarray:
    """Piecewise exponential atmospheric density rho(z) in kg/m^3."""
    clamped = np.clip(alt_m, 0.0, _ATMO_ALT_M[-1])
    log_rho = np.interp(clamped, _ATMO_ALT_M, _ATMO_LOG_RHO)
    return np.exp(log_rho)


def effective_gravity(horizontal_speed_sq: np.ndarray, alt_m: np.ndarray) -> np.ndarray:
    """Downward acceleration in the local level frame: gravity minus the centripetal term.

    x/y are distances along the Earth's surface and z is altitude above it, so a body
    moving horizontally at v "falls" around the curved Earth at v^2 / (R + z). Small at
    launch-breakup speeds (~2 km/s: ~6% of g), but at orbital speed (~7.9 km/s) it cancels
    gravity, which is why a decaying object stays high for minutes before it comes down.
    """
    return GRAVITY_MS2 - horizontal_speed_sq / (EARTH_RADIUS_M + np.maximum(alt_m, 0.0))


def ground_speed_ms(horizontal_speed_ms: float, alt_m: float) -> float:
    """Speed of the sub-vehicle point along the ground track."""
    return horizontal_speed_ms * EARTH_RADIUS_M / (EARTH_RADIUS_M + alt_m)


def _sample_release_offsets_s(
    rng: np.random.Generator, n: int, half_width_s: float
) -> np.ndarray:
    """Breakup-time offsets from nominal, normal with sigma = half-width / 2, cut at +/- half-width."""
    if half_width_s <= 0.0:
        return np.zeros(n, dtype=np.float64)
    sigma = 0.5 * half_width_s
    out = rng.normal(0.0, sigma, size=n)
    bad = np.abs(out) > half_width_s
    while np.any(bad):
        out[bad] = rng.normal(0.0, sigma, size=int(bad.sum()))
        bad = np.abs(out) > half_width_s
    return out


def _deterministic_seed(
    scenario_id: str,
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
    num_fragments: int,
    release_window_min: float = 0.0,
    observed_offset_s: float | None = None,
) -> int:
    key = (
        f"{scenario_id}|{wind_speed_multiplier:.4f}|{wind_dir_offset_deg:.2f}|"
        f"{breakup_alt_km:.2f}|{uncertainty_scale:.3f}|{num_fragments}"
    )
    if release_window_min > 0.0:
        key += f"|w{release_window_min:.3f}"
    if observed_offset_s is not None:
        key += f"|obs{observed_offset_s:.1f}"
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


def build_footprint(
    t_s: np.ndarray,
    x_m: np.ndarray,
    y_m: np.ndarray,
    mass_class: np.ndarray,
    fragments: int,
    origin_lat: float,
    origin_lon: float,
) -> DebrisFootprint:
    """Touchdowns (time in s, local position in m) as a footprint, in time order."""
    order = np.argsort(t_s, kind="stable")
    lon, lat = local_km_to_lonlat(x_m[order] / 1000.0, y_m[order] / 1000.0, origin_lat, origin_lon)
    impacts = [
        [round(float(lo), 4), round(float(la), 4), round(float(t) / 60.0, 3), int(c)]
        for lo, la, t, c in zip(np.atleast_1d(lon), np.atleast_1d(lat), t_s[order], mass_class[order])
    ]
    return DebrisFootprint(fragments=fragments, impacts=impacts)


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


def launch_fragments(rng: np.random.Generator, count: int) -> tuple[np.ndarray, np.ndarray]:
    """log10(A/m) and mass of a launch breakup's pieces: the NASA model's fragments, then
    the intact engines (the last min(LAUNCH_ENGINES, count))."""
    n_engines = min(LAUNCH_ENGINES, count)
    lc = sbm.sample_lengths(
        rng, count - n_engines, LAUNCH_LC_MIN_M, LAUNCH_LC_MAX_M, sbm.EXPLOSION_COUNT_EXP
    )
    chi = sbm.log10_area_to_mass(lc, "rocket_body", rng)
    mass = sbm.area_m2(lc) / 10.0**chi
    # A tumbling body's mean cross-section is a quarter of its surface (Cauchy): the engine
    # as a cylinder, ~3.8 m2, so a ballistic coefficient of ~430 kg/m2
    d, length = ENGINE_DIAMETER_M, ENGINE_LENGTH_M
    area = (math.pi * d * length + math.pi * d * d / 2.0) / 4.0
    chi = np.concatenate([chi, np.full(n_engines, math.log10(area / ENGINE_MASS_KG))])
    mass = np.concatenate([mass, np.full(n_engines, ENGINE_MASS_KG)])
    return chi, mass


def size_class(mass_kg: np.ndarray) -> np.ndarray:
    """Heavy (1 kg and up), medium (100 g), light (10 g) and ultra-light, for drawing."""
    return (3 - np.searchsorted([0.01, 0.1, 1.0], mass_kg, side="right")).astype(np.int32)


def run_monte_carlo_dispersion(
    scenario: ScenarioDefinition,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float = 1.0,
    wind_dir_offset_deg: float = 0.0,
    breakup_alt_km: float | None = None,
    uncertainty_scale: float = 1.0,
    num_fragments: int = 2400,
    seed_override: int | None = None,
    release_window_min: float = 0.0,
    snapshot_interval_s: float | None = SWEEP_INTERVAL_S,
    observed_offset_s: float | None = None,
) -> PhysicsRunResult:
    """Vectorized 3-DOF ballistic + atmospheric wind-drift debris dispersion simulator.

    release_window_min > 0 models a reentry whose breakup time is only known to
    nominal +/- release_window_min. Each fragment gets its own breakup time in that
    window, normal around nominal, and starts that much further along the ground track.
    T+0 is the earliest possible breakup, so the nominal breakup is at T+release_window_min.
    Each fragment still stands for one real fragment: the window spreads one event's
    fragments over the places and times it can happen, which is what the risk integrates.

    observed_offset_s is the breakup once it has been seen: every fragment breaks up that
    many seconds after nominal (0 = on time), on the same T+0 timeline as the window.

    snapshot_interval_s records the hazardous fragments below SNAPSHOT_CEILING_M every
    that many seconds (a multiple of DT_S): the hazard slices sweep each 2-minute slot
    over them. It only reads the state, so the trajectories are the same without it.
    """
    summary = scenario.summary
    alt0_km = breakup_alt_km if breakup_alt_km is not None else summary.default_breakup_alt_km
    window_s = max(0.0, release_window_min) * 60.0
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
            release_window_min,
            observed_offset_s,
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

    # Launch breakups: size, area-to-mass ratio and kick from the NASA breakup model
    launch_sbm = summary.event_type == "launch_anomaly" and LAUNCH_FRAGMENT_MODEL == "sbm"
    n_engines = min(LAUNCH_ENGINES, num_fragments) if launch_sbm else 0
    if launch_sbm:
        chi, sbm_mass = launch_fragments(rng, num_fragments)
        sbm_beta = 1.0 / (FRAGMENT_DRAG_COEFF * 10.0**chi)
        sbm_kick = sbm.kick_ms(chi, "explosion", rng, LAUNCH_DV_MAX_MS)

    # Sample fragment classes (reentries; launch breakups keep the class only to draw by):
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

    if launch_sbm:
        mass_kg = sbm_mass
        beta = sbm_beta
        mass_class = size_class(mass_kg)

    # Fragments that burn up never reach airspace: they stay in the arrays (so the random
    # draws below don't depend on the survival table) but are never hazardous or drawn.
    survival = np.asarray(scenario.survival_by_class, dtype=np.float64)
    survives = rng.random(num_fragments) < survival[mass_class]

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
        MAX_BREAKUP_ALT_M,
    )

    if launch_sbm:
        # The model's kick in a random direction, widened like the rest of the dispersion
        # when tracking is lost (x1 with every sensor locked)
        kick_dir = rng.standard_normal((3, num_fragments))
        kick_dir /= np.linalg.norm(kick_dir, axis=0)
        kick = sbm_kick * (0.85 + 0.25 * uncertainty_scale) / 1.1
        vx = vx0 + kick_dir[0] * kick
        vy = vy0 + kick_dir[1] * kick
        vz = vz0 + kick_dir[2] * kick
    else:
        dv_scale = dv_sigma * (0.85 + 0.25 * uncertainty_scale)
        vx = vx0 + rng.normal(0.0, dv_scale)
        vy = vy0 + rng.normal(0.0, dv_scale)
        vz = vz0 + rng.normal(0.0, dv_scale * 0.65)

    # Per-fragment persistent wind perturbation (turbulence & forecast uncertainty)
    wind_err_u = rng.normal(0.0, 6.5 * uncertainty_scale, size=num_fragments)
    wind_err_v = rng.normal(0.0, 6.5 * uncertainty_scale, size=num_fragments)

    # Reentry window: breakup dt seconds after nominal happens dt * ground speed further
    # along the track. Fragments wait, inactive, until their own breakup time.
    release_offset_s = _sample_release_offsets_s(rng, num_fragments, window_s)
    if observed_offset_s is not None:
        release_offset_s = np.full(num_fragments, float(observed_offset_s))
    release_time_s = window_s + release_offset_s
    if window_s > 0.0:
        track_m = ground_speed_ms(summary.initial_speed_ms, alt0_km * 1000.0) * release_offset_s
        x += track_m * math.sin(heading_rad)
        y += track_m * math.cos(heading_rad)
    released = release_time_s <= 0.0

    # Downsampled particle indices for smooth 3D UI visualization (~210 fragments)
    vis_count = min(210, num_fragments)
    vis_idx = np.linspace(0, num_fragments - 1, vis_count, dtype=np.int32)
    # Every engine is drawn: the few heavy pieces that fly furthest
    vis_idx = np.union1d(vis_idx, np.arange(num_fragments - n_engines, num_fragments)).astype(np.int32)
    vis_mask = np.zeros(num_fragments, dtype=bool)
    vis_mask[vis_idx] = True
    # Drawn fragments that burn up: their heating is followed so the burn-up can be shown
    burn_idx = vis_idx[~survives[vis_idx]]
    burn_hist: list[tuple[float, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = []
    impact_events: list[FragmentEvent] = []
    # Every surviving fragment's touchdown: time (s), index
    hit_t: list[np.ndarray] = []
    hit_i: list[np.ndarray] = []

    frames: list[SimulationFrameData] = []
    particle_frames: list[DebrisParticleFrame] = []

    steps_total = int(SIM_DURATION_S / DT_S)
    steps_per_frame = int(FRAME_INTERVAL_S / DT_S)

    def _record_frame(time_min: int) -> None:
        x_km = x / 1000.0
        y_km = y / 1000.0
        lon, lat = local_km_to_lonlat(x_km, y_km, summary.breakup_lat, summary.breakup_lon)
        hazardous = (z > 0.0) & (mass_kg > AIRCRAFT_HAZARD_MIN_MASS_KG) & survives & released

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
        vis_airborne = (z[vis_idx] > 20.0) & survives[vis_idx] & released[vis_idx]
        idx_active = vis_idx[vis_airborne]
        speed = np.sqrt(vx[idx_active] ** 2 + vy[idx_active] ** 2 + vz[idx_active] ** 2)
        # The fragment's index (the same in every frame) and its mass, so the client can draw
        # each piece's own trail and tell the intact engines apart
        pts = [
            [
                round(float(lon[i]), 4),
                round(float(lat[i]), 4),
                round(float(z[i]), 1),
                int(mass_class[i]),
                round(float(v), 0),
                int(i),
                round(float(mass_kg[i]), 4),
            ]
            for i, v in zip(idx_active, speed)
        ]
        particle_frames.append(DebrisParticleFrame(time_min=time_min, points=pts))

    steps_per_snapshot = (
        max(1, int(round(snapshot_interval_s / DT_S))) if snapshot_interval_s else 0
    )
    snapshots: list[FragmentSnapshot] = []

    def _record_snapshot(time_s: float) -> None:
        hazardous = (
            (z > 0.0)
            & (z <= SNAPSHOT_CEILING_M)
            & (mass_kg > AIRCRAFT_HAZARD_MIN_MASS_KG)
            & survives
            & released
        )
        snapshots.append(
            FragmentSnapshot(
                time_s=time_s,
                x_km=x[hazardous] / 1000.0,
                y_km=y[hazardous] / 1000.0,
                alt_m=z[hazardous].copy(),
            )
        )

    _record_frame(0)
    if steps_per_snapshot:
        _record_snapshot(0.0)
    if burn_idx.size:
        zeros = np.zeros(burn_idx.size)
        burn_hist.append((0.0, x[burn_idx].copy(), y[burn_idx].copy(), z[burn_idx].copy(), zeros, zeros))

    for step in range(1, steps_total + 1):
        if window_s > 0.0:
            # Breakup happens at the start of a step; integrate from there on
            released = release_time_s <= (step - 1) * DT_S
        airborne = (z > 0.0) & released
        t_end = step * DT_S
        track_burn = bool(burn_idx.size) and bool(
            np.any(released[burn_idx] & (t_end - release_time_s[burn_idx] <= BURN_TRACK_S + DT_S))
        )
        heat = np.zeros(num_fragments) if track_burn else None
        speed_now = np.zeros(num_fragments) if track_burn else None
        if np.any(airborne):
            z_a = z[airborne]
            rho = atmospheric_density(z_a)
            g_eff = effective_gravity(vx[airborne] ** 2 + vy[airborne] ** 2, z_a)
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
            vz_new = (v_rz - g_eff * DT_S) * damp

            x[airborne] += 0.5 * (vx[airborne] + vx_new) * DT_S
            y[airborne] += 0.5 * (vy[airborne] + vy_new) * DT_S
            z_next = z_a + 0.5 * (vz[airborne] + vz_new) * DT_S

            if heat is not None:
                # Stagnation heating rate (Sutton-Graves form, constant dropped)
                heat[airborne] = np.sqrt(rho) * speed_rel**3
                speed_now[airborne] = speed_rel

            landed = z_next <= 0.0
            if np.any(landed):
                air_idx = np.flatnonzero(airborne)
                down = air_idx[landed]
                kept = survives[down]
                if np.any(kept):
                    z_before = z_a[landed][kept]
                    z_after = z_next[landed][kept]
                    frac_v = np.clip(z_before / np.maximum(1e-9, z_before - z_after), 0.0, 1.0)
                    hit_t.append((step - 1 + frac_v) * DT_S)
                    hit_i.append(down[kept])
                for j in np.flatnonzero(landed):
                    i = air_idx[j]
                    if not (vis_mask[i] and survives[i]):
                        continue
                    # Touchdown inside the step, by linear interpolation of the altitude
                    frac = float(z_a[j] / max(1e-9, z_a[j] - z_next[j]))
                    t_hit = (step - 1 + min(1.0, max(0.0, frac))) * DT_S
                    hlon, hlat = local_km_to_lonlat(
                        np.array([x[i] / 1000.0]), np.array([y[i] / 1000.0]),
                        summary.breakup_lat, summary.breakup_lon,
                    )
                    impact_events.append(
                        FragmentEvent(
                            kind="impact",
                            time_min=round(t_hit / 60.0, 3),
                            lon=round(float(hlon[0]), 4),
                            lat=round(float(hlat[0]), 4),
                            alt_m=0.0,
                            mass_class=int(mass_class[i]),
                            speed_ms=round(
                                float(math.sqrt(vx_new[j] ** 2 + vy_new[j] ** 2 + vz_new[j] ** 2)), 1
                            ),
                        )
                    )
                z_next[landed] = 0.0
                vx_new[landed] = 0.0
                vy_new[landed] = 0.0
                vz_new[landed] = 0.0

            vx[airborne] = vx_new
            vy[airborne] = vy_new
            vz[airborne] = vz_new
            z[airborne] = z_next

        if heat is not None:
            burn_hist.append(
                (t_end, x[burn_idx].copy(), y[burn_idx].copy(), z[burn_idx].copy(),
                 speed_now[burn_idx], heat[burn_idx])
            )
        if step % steps_per_frame == 0:
            _record_frame(int((step * DT_S) // 60))
        if steps_per_snapshot and step % steps_per_snapshot == 0:
            _record_snapshot(step * DT_S)

    burnup_events = _burnup_events(
        burn_hist, burn_idx, release_time_s, mass_class, summary.breakup_lat, summary.breakup_lon
    )
    # A landed fragment stops where it touched down, so its final position is where it hit
    footprint = build_footprint(
        np.concatenate(hit_t) if hit_t else np.zeros(0),
        x[np.concatenate(hit_i)] if hit_i else np.zeros(0),
        y[np.concatenate(hit_i)] if hit_i else np.zeros(0),
        mass_class[np.concatenate(hit_i)] if hit_i else np.zeros(0, dtype=np.int32),
        int(np.count_nonzero(survives)),
        summary.breakup_lat,
        summary.breakup_lon,
    )
    return PhysicsRunResult(
        frames=frames,
        particle_frames=particle_frames,
        origin_lat=summary.breakup_lat,
        origin_lon=summary.breakup_lon,
        snapshots=snapshots,
        fragment_events=sorted(burnup_events + impact_events, key=lambda e: e.time_min),
        footprint=footprint,
    )


def _burnup_events(
    hist: list[tuple[float, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
    burn_idx: np.ndarray,
    release_time_s: np.ndarray,
    mass_class: np.ndarray,
    origin_lat: float,
    origin_lon: float,
) -> list[FragmentEvent]:
    """Where each drawn non-surviving fragment burns up, and its flight there.

    hist holds the followed fragments' state at the end of each tracked step (time_s, x, y,
    z, airspeed, heating rate). A fragment is gone once BURN_DEMISE_HEAT_SHARE of the
    heating it takes in its first BURN_TRACK_S after breakup has happened.
    """
    if not hist or burn_idx.size == 0:
        return []
    t = np.array([h[0] for h in hist])
    xs = np.stack([h[1] for h in hist])
    ys = np.stack([h[2] for h in hist])
    zs = np.stack([h[3] for h in hist])
    vs = np.stack([h[4] for h in hist])
    qs = np.stack([h[5] for h in hist])
    lon, lat = local_km_to_lonlat(xs / 1000.0, ys / 1000.0, origin_lat, origin_lon)
    path_every = max(1, int(round(BURN_PATH_EVERY_S / DT_S)))
    events: list[FragmentEvent] = []
    for k, i in enumerate(burn_idx):
        rel = float(release_time_s[i])
        rows = np.flatnonzero((t >= rel - 1e-9) & (t - rel <= BURN_TRACK_S))
        if rows.size < 2:
            continue
        heat_total = np.cumsum(qs[rows, k])
        if heat_total[-1] <= 0.0:
            continue
        d = int(np.searchsorted(heat_total, BURN_DEMISE_HEAT_SHARE * heat_total[-1]))
        d = min(max(d, 1), rows.size - 1)
        keep = list(range(0, d, path_every)) + [d]
        path = [
            [
                round(float(lon[rows[r], k]), 4),
                round(float(lat[rows[r], k]), 4),
                round(float(zs[rows[r], k]), 0),
                round(float(t[rows[r]]) / 60.0, 3),
            ]
            for r in keep
        ]
        r = rows[d]
        events.append(
            FragmentEvent(
                kind="burnup",
                time_min=round(float(t[r]) / 60.0, 3),
                lon=round(float(lon[r, k]), 4),
                lat=round(float(lat[r, k]), 4),
                alt_m=round(float(zs[r, k]), 0),
                mass_class=int(mass_class[i]),
                speed_ms=round(float(vs[r, k]), 1),
                path=path,
            )
        )
    return events
