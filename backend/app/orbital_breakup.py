"""Breakups in orbit: the fragment cloud, how it spreads, and which pieces come down when.

Fragments: the NASA Standard Breakup Model (Johnson et al. 2001, "NASA's new breakup model
of EVOLVE 4.0"; Krisko 2011), for fragments of 10 cm and up, the size the space surveillance
network tracks in low orbit:
- how many: 6 S Lc^-1.6 for an explosion, 0.1 M^0.75 Lc^-1.71 for a catastrophic collision
  (M = both masses, kg; Lc = characteristic length, m)
- area-to-mass ratio: the model's distributions in log10(A/m) for spacecraft and rocket-body
  fragments, by size
- velocity kick: log10(dv m/s) normal, mean 0.9 log10(A/m) + 2.9 (collision) or
  0.2 log10(A/m) + 1.85 (explosion), sd 0.4, in a random direction
- area: 0.556945 Lc^2.0047077 m^2

Spread: each fragment's orbit drifts under J2 (node, perigee and phase rates depend on its
own orbit), which spreads the cloud into a ring around the parent's orbit within about a day
and around the Earth's longitudes over weeks.

Decay: drag on each fragment from its own area-to-mass ratio (drag coefficient 2.2) in the
exponential atmosphere of app/reentry_watch.py, orbit-averaged for eccentric orbits (King-Hele:
da/dt = -B rho_p sqrt(mu a) I0(x) e^-x, de/dt = -B rho_p sqrt(mu/a) I1(x) e^-x, x = ae/H,
rho_p at perigee). A fragment is down when its perigee reaches 120 km; one falling faster than
the step resolves is given the exponential-atmosphere lifetime H / |dh/dt| from where it is.

Positions: orbital elements at keyframe times, with node, perigee and mean anomaly advanced by
the trapezoid rule between keyframes (the frontend does the same, so every view agrees).
"""

from __future__ import annotations

import math
import threading
import zlib
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import numpy as np
from scipy.special import i0e, i1e

from .reentry_watch import (
    MAX_PLAN_LAT_DEG,
    Elements,
    WatchEntry,
    _ATMOSPHERE,
    _bearing_deg,
    _wrap180,
    gmst_deg,
)
from .scenarios import REENTRY_WINDOW_FRACTION

MU_KM3_S2 = 398600.4418
MU_M3_S2 = 3.986004418e14
EARTH_RADIUS_KM = 6378.137
J2 = 1.08262668e-3
DRAG_COEFFICIENT = 2.2

# Tracked size in low orbit
LC_MIN_M = 0.10
LC_MAX_M = 2.5
DV_MAX_MS = 2500.0
DOWN_PERIGEE_KM = 120.0
HORIZON_DAYS = 365.0

# Keyframe times (hours after the breakup) the elements are recorded at
KEY_TIMES_H: list[float] = [
    0.0, 0.5, 1.0, 2.0, 4.0, 8.0, 16.0, 24.0, 48.0, 96.0, 168.0, 336.0,
    720.0, 1440.0, 2880.0, 5760.0, HORIZON_DAYS * 24.0,
]

# Synthetic ids for fragments, clear of real catalogue numbers
FRAGMENT_ID_BASE = 9_000_000

_ATM_BASE = np.array([row[0] for row in _ATMOSPHERE])
_ATM_RHO = np.array([row[1] for row in _ATMOSPHERE])
_ATM_H = np.array([row[2] for row in _ATMOSPHERE])


@dataclass(frozen=True)
class BreakupEvent:
    key: str
    label: str
    description: str
    kind: str  # "collision" or "explosion"
    object_class: str  # "spacecraft" or "rocket_body": which A/m distribution
    parent_mass_kg: float
    projectile_mass_kg: float
    impact_speed_kms: float
    default_alt_km: float
    inclination_deg: float
    fragment_name: str


EVENTS: dict[str, BreakupEvent] = {
    "asat": BreakupEvent(
        key="asat",
        label="Anti-satellite test",
        description=(
            "A direct-ascent interceptor hits a 1,750 kg defunct satellite in a polar orbit, "
            "like Russia's Cosmos 1408 test in November 2021"
        ),
        kind="collision",
        object_class="spacecraft",
        parent_mass_kg=1750.0,
        projectile_mass_kg=20.0,
        impact_speed_kms=7.0,
        default_alt_km=480.0,
        inclination_deg=82.6,
        fragment_name="ASAT DEB",
    ),
    "collision": BreakupEvent(
        key="collision",
        label="Satellite collision",
        description=(
            "Two satellites, 950 kg and 560 kg, collide at 11.7 km/s, like Iridium 33 and "
            "Cosmos 2251 in February 2009"
        ),
        kind="collision",
        object_class="spacecraft",
        parent_mass_kg=950.0,
        projectile_mass_kg=560.0,
        impact_speed_kms=11.7,
        default_alt_km=790.0,
        inclination_deg=86.4,
        fragment_name="COLLISION DEB",
    ),
    "explosion": BreakupEvent(
        key="explosion",
        label="Upper-stage explosion",
        description=(
            "A spent upper stage left in a sun-synchronous orbit explodes from leftover "
            "propellant, the most common source of breakups"
        ),
        kind="explosion",
        object_class="rocket_body",
        parent_mass_kg=1400.0,
        projectile_mass_kg=0.0,
        impact_speed_kms=0.0,
        default_alt_km=800.0,
        inclination_deg=98.6,
        fragment_name="R/B DEB",
    ),
}

# Where the breakup happens: argument of latitude, and the longitude under it
BREAKUP_U_DEG = 35.0
BREAKUP_LON_DEG = 10.0


# --- NASA Standard Breakup Model: area-to-mass ratio distributions (log10 A/m, m^2/kg) ---

def _piecewise(x: np.ndarray, lo: float, hi: float, v_lo: float, v_hi: float) -> np.ndarray:
    """v_lo below lo, v_hi above hi, linear between."""
    f = np.clip((x - lo) / (hi - lo), 0.0, 1.0)
    return v_lo + f * (v_hi - v_lo)


def _am_large(lam: np.ndarray, object_class: str, rng: np.random.Generator) -> np.ndarray:
    """Fragments over 11 cm: a mix of two normals in log10(A/m)."""
    if object_class == "rocket_body":
        alpha = _piecewise(lam, -1.4, 0.0, 1.0, 0.5)
        mu1 = _piecewise(lam, -0.5, 0.0, -0.45, -0.9)
        s1 = np.full_like(lam, 0.55)
        mu2 = np.full_like(lam, -0.9)
        s2 = _piecewise(lam, -1.0, 0.1, 0.28, 0.1)
    else:
        alpha = _piecewise(lam, -1.95, 0.55, 0.0, 1.0)
        mu1 = _piecewise(lam, -1.1, 0.0, -0.6, -0.95)
        s1 = _piecewise(lam, -1.3, -0.3, 0.1, 0.3)
        mu2 = _piecewise(lam, -0.7, -0.1, -1.2, -2.0)
        s2 = _piecewise(lam, -0.5, -0.3, 0.5, 0.3)
    first = rng.random(lam.shape) < alpha
    z = rng.standard_normal(lam.shape)
    return np.where(first, mu1 + s1 * z, mu2 + s2 * z)


def _am_small(lam: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Fragments under 8 cm: one normal in log10(A/m)."""
    mu = _piecewise(lam, -1.75, -1.25, -0.3, -1.0)
    sigma = np.where(lam <= -3.5, 0.2, 0.2 + 0.1333 * (lam + 3.5))
    return mu + sigma * rng.standard_normal(lam.shape)


def sample_fragments(event: BreakupEvent, rng: np.random.Generator) -> dict[str, np.ndarray]:
    """Sizes, area-to-mass ratios and velocity kicks (m/s) of the tracked fragments."""
    if event.kind == "collision":
        m_total = event.parent_mass_kg + event.projectile_mass_kg
        beta = 1.71
        count = int(round(0.1 * m_total**0.75 * LC_MIN_M**-beta))
    else:
        beta = 1.6
        count = int(round(6.0 * 1.0 * LC_MIN_M**-beta))
    lc = LC_MIN_M * rng.random(count) ** (-1.0 / beta)
    lc = np.minimum(lc, LC_MAX_M)
    lam = np.log10(lc)
    # Between 8 and 11 cm the model bridges its small- and large-fragment distributions
    use_large = rng.random(count) < np.clip((lc - 0.08) / 0.03, 0.0, 1.0)
    chi = np.where(use_large, _am_large(lam, event.object_class, rng), _am_small(lam, rng))
    am = 10.0**chi
    area = 0.556945 * lc**2.0047077
    mass = area / am
    if event.kind == "collision":
        mu_dv = 0.9 * chi + 2.9
    else:
        mu_dv = 0.2 * chi + 1.85
    dv = np.minimum(10.0 ** (mu_dv + 0.4 * rng.standard_normal(count)), DV_MAX_MS)
    return {"lc": lc, "am": am, "mass": mass, "dv": dv}


# --- Orbits ---

def _parent_state(alt_km: float, inc_deg: float, raan_deg: float, u_deg: float):
    r = EARTH_RADIUS_KM + alt_km
    inc, raan, u = map(math.radians, (inc_deg, raan_deg, u_deg))
    pos = r * np.array([
        math.cos(raan) * math.cos(u) - math.sin(raan) * math.sin(u) * math.cos(inc),
        math.sin(raan) * math.cos(u) + math.cos(raan) * math.sin(u) * math.cos(inc),
        math.sin(u) * math.sin(inc),
    ])
    v = math.sqrt(MU_KM3_S2 / r)
    vel = v * np.array([
        -math.cos(raan) * math.sin(u) - math.sin(raan) * math.cos(u) * math.cos(inc),
        -math.sin(raan) * math.sin(u) + math.cos(raan) * math.cos(u) * math.cos(inc),
        math.cos(u) * math.sin(inc),
    ])
    return pos, vel


def rv_to_elements(r: np.ndarray, v: np.ndarray) -> dict[str, np.ndarray]:
    """Classical elements of many orbits; r, v are (n, 3) in km and km/s. Angles in radians."""
    rn = np.linalg.norm(r, axis=1)
    vn2 = np.einsum("ij,ij->i", v, v)
    h = np.cross(r, v)
    hn = np.linalg.norm(h, axis=1)
    node = np.cross(np.array([0.0, 0.0, 1.0]), h)
    nn = np.maximum(np.linalg.norm(node, axis=1), 1e-12)
    rv = np.einsum("ij,ij->i", r, v)
    e_vec = ((vn2 - MU_KM3_S2 / rn)[:, None] * r - rv[:, None] * v) / MU_KM3_S2
    e = np.linalg.norm(e_vec, axis=1)
    a = 1.0 / (2.0 / rn - vn2 / MU_KM3_S2)
    inc = np.arccos(np.clip(h[:, 2] / hn, -1.0, 1.0))
    raan = np.arctan2(node[:, 1], node[:, 0])
    h_hat = h / hn[:, None]
    n_hat = node / nn[:, None]
    e_safe = np.maximum(e, 1e-12)
    e_hat = e_vec / e_safe[:, None]
    r_hat = r / rn[:, None]
    argp = np.arctan2(np.einsum("ij,ij->i", np.cross(n_hat, e_hat), h_hat), np.einsum("ij,ij->i", n_hat, e_hat))
    nu = np.arctan2(np.einsum("ij,ij->i", np.cross(e_hat, r_hat), h_hat), np.einsum("ij,ij->i", e_hat, r_hat))
    big_e = 2.0 * np.arctan2(np.sqrt(np.maximum(1.0 - e, 0.0)) * np.sin(nu / 2.0), np.sqrt(1.0 + e) * np.cos(nu / 2.0))
    mean_anom = np.mod(big_e - e * np.sin(big_e), 2.0 * math.pi)
    return {"a": a, "e": e, "inc": inc, "raan": np.mod(raan, 2 * math.pi), "argp": np.mod(argp, 2 * math.pi), "m": mean_anom}


def secular_rates(a: np.ndarray, e: np.ndarray, inc: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """J2 secular rates (rad/s) of node, argument of perigee and mean anomaly."""
    a = np.maximum(a, EARTH_RADIUS_KM + 50.0)
    e = np.clip(e, 0.0, 0.95)
    n = np.sqrt(MU_KM3_S2 / a**3)
    p = a * (1.0 - e * e)
    k = J2 * (EARTH_RADIUS_KM / p) ** 2
    c = np.cos(inc)
    raan_dot = -1.5 * n * k * c
    argp_dot = 0.75 * n * k * (5.0 * c * c - 1.0)
    m_dot = n * (1.0 + 0.75 * k * np.sqrt(1.0 - e * e) * (3.0 * c * c - 1.0))
    return raan_dot, argp_dot, m_dot


def _density(h_km: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    idx = np.clip(np.searchsorted(_ATM_BASE, h_km, side="right") - 1, 0, len(_ATM_BASE) - 1)
    return _ATM_RHO[idx] * np.exp(-(h_km - _ATM_BASE[idx]) / _ATM_H[idx]), _ATM_H[idx]


def decay_rates(a: np.ndarray, e: np.ndarray, ballistic: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """da/dt (km/s), de/dt (1/s) and the perigee's scale height (km), orbit-averaged drag."""
    hp = a * (1.0 - e) - EARTH_RADIUS_KM
    rho_p, scale = _density(hp)
    x = a * e / scale
    a_m = a * 1000.0
    da = -ballistic * rho_p * np.sqrt(MU_M3_S2 * a_m) * i0e(x) / 1000.0
    de = -ballistic * rho_p * np.sqrt(MU_M3_S2 / a_m) * i1e(x)
    return da, de, scale


def time_to_descend(a: np.ndarray, e: np.ndarray, m0: np.ndarray, alt_km: float) -> np.ndarray:
    """Seconds until each orbit, falling toward perigee, first reaches alt_km."""
    r_down = EARTH_RADIUS_KM + alt_km
    p = a * (1.0 - e * e)
    cos_nu = np.clip((p / r_down - 1.0) / np.maximum(e, 1e-9), -1.0, 1.0)
    # The crossing on the way down to perigee (true anomaly between 180 and 360 deg)
    nu = 2.0 * math.pi - np.arccos(cos_nu)
    big_e = 2.0 * np.arctan2(np.sqrt(1.0 - e) * np.sin(nu / 2.0), np.sqrt(1.0 + e) * np.cos(nu / 2.0))
    m_cross = np.mod(big_e - e * np.sin(big_e), 2.0 * math.pi)
    n = np.sqrt(MU_KM3_S2 / np.maximum(a, EARTH_RADIUS_KM) ** 3)
    return np.mod(m_cross - m0, 2.0 * math.pi) / n


def propagate_decay(a0: np.ndarray, e0: np.ndarray, m0: np.ndarray, ballistic: np.ndarray):
    """(a, e) at every keyframe, and when each fragment comes down (s after breakup, inf if not)."""
    n_frag = len(a0)
    a, e = a0.copy(), e0.copy()
    decay_s = np.full(n_frag, np.inf)
    hp0 = a * (1.0 - e) - EARTH_RADIUS_KM
    # Kicked into an orbit that dips below the line: down on the way to its first perigee
    low = hp0 <= DOWN_PERIGEE_KM
    decay_s[low] = time_to_descend(a[low], e[low], m0[low], DOWN_PERIGEE_KM)
    alive = ~low
    key_s = [h * 3600.0 for h in KEY_TIMES_H]
    a_keys = np.empty((n_frag, len(key_s)))
    e_keys = np.empty((n_frag, len(key_s)))
    a_keys[:, 0], e_keys[:, 0] = a, e
    t, k = 0.0, 1
    while k < len(key_s):
        dt = min(max(t / 50.0, 900.0), 43200.0, key_s[k] - t)
        if alive.any():
            idx = np.flatnonzero(alive)
            da, de, scale = decay_rates(a[idx], e[idx], ballistic[idx])
            dhp = da * (1.0 - e[idx]) - a[idx] * de
            tau = scale / np.maximum(np.abs(dhp), 1e-15)
            # Falling faster than this step resolves: the exponential-atmosphere lifetime
            fast = tau < dt
            decay_s[idx[fast]] = t + tau[fast]
            alive[idx[fast]] = False
            keep = ~fast
            ik = idx[keep]
            a[ik] += da[keep] * dt
            e[ik] = np.maximum(e[ik] + de[keep] * dt, 0.0)
            down = a[ik] * (1.0 - e[ik]) - EARTH_RADIUS_KM <= DOWN_PERIGEE_KM
            decay_s[ik[down]] = t + dt
            alive[ik[down]] = False
        t += dt
        if t >= key_s[k] - 1e-6:
            a_keys[:, k], e_keys[:, k] = a, e
            k += 1
    return a_keys, e_keys, decay_s


def elements_at(cloud: "BreakupCloud", j: int, t_s: float) -> tuple[float, float, float, float, float]:
    """(a, e, raan, argp, M) of fragment j at t_s, the way the frontend computes them.

    a and e are interpolated between keyframes; the angles follow their rates, which change
    linearly between keyframes (so they land on the next keyframe's trapezoid-rule value).
    """
    key = cloud.key_s
    sets = (
        (cloud.raan_keys, cloud.raan_rates),
        (cloud.argp_keys, cloud.argp_rates),
        (cloud.m_keys, cloud.m_rates),
    )
    if t_s >= key[-1]:
        extra = t_s - key[-1]
        angles = [base[j, -1] + rates[j, -1] * extra for base, rates in sets]
        return float(cloud.a_keys[j, -1]), float(cloud.e_keys[j, -1]), *angles
    k = max(0, int(np.searchsorted(key, t_s, side="right")) - 1)
    span = key[k + 1] - key[k]
    tau = max(0.0, t_s - key[k])
    f = tau / span
    a = cloud.a_keys[j, k] + f * (cloud.a_keys[j, k + 1] - cloud.a_keys[j, k])
    e = cloud.e_keys[j, k] + f * (cloud.e_keys[j, k + 1] - cloud.e_keys[j, k])
    angles = [
        base[j, k] + rates[j, k] * tau + 0.5 * (rates[j, k + 1] - rates[j, k]) / span * tau * tau
        for base, rates in sets
    ]
    return float(a), float(e), *angles


def position(a: float, e: float, inc: float, raan: float, argp: float, m: float, when: datetime) -> tuple[float, float, float]:
    """Sub-satellite (lat, lon) in degrees and altitude (km)."""
    big_e = m
    for _ in range(8):
        big_e -= (big_e - e * math.sin(big_e) - m) / (1.0 - e * math.cos(big_e))
    nu = 2.0 * math.atan2(math.sqrt(1.0 + e) * math.sin(big_e / 2.0), math.sqrt(1.0 - e) * math.cos(big_e / 2.0))
    r = a * (1.0 - e * math.cos(big_e))
    u = argp + nu
    x = math.cos(raan) * math.cos(u) - math.sin(raan) * math.sin(u) * math.cos(inc)
    y = math.sin(raan) * math.cos(u) + math.cos(raan) * math.sin(u) * math.cos(inc)
    z = math.sin(u) * math.sin(inc)
    lat = math.degrees(math.asin(max(-1.0, min(1.0, z))))
    lon = _wrap180(math.degrees(math.atan2(y, x)) - gmst_deg(when))
    return lat, lon, r - EARTH_RADIUS_KM


@dataclass
class BreakupCloud:
    event: BreakupEvent
    alt_km: float
    epoch: datetime
    breakup_lat: float
    breakup_lon: float
    parent: dict[str, float]
    lc: np.ndarray
    am: np.ndarray
    mass: np.ndarray
    dv: np.ndarray
    inc: np.ndarray
    key_s: np.ndarray
    a_keys: np.ndarray
    e_keys: np.ndarray
    raan_keys: np.ndarray
    argp_keys: np.ndarray
    m_keys: np.ndarray
    raan_rates: np.ndarray
    argp_rates: np.ndarray
    m_rates: np.ndarray
    decay_s: np.ndarray
    escaped: int

    def point(self, j: int, t_s: float) -> tuple[float, float, float]:
        a, e, raan, argp, m = elements_at(self, j, t_s)
        return position(a, e, float(self.inc[j]), raan, argp, m, self.epoch + timedelta(seconds=t_s))


def _phase_keyframes(base0: np.ndarray, rates: np.ndarray, key_s: np.ndarray) -> np.ndarray:
    """Angles at each keyframe by the trapezoid rule over the keyframe rates."""
    steps = 0.5 * (rates[:, 1:] + rates[:, :-1]) * np.diff(key_s)[None, :]
    return base0[:, None] + np.concatenate([np.zeros((len(base0), 1)), np.cumsum(steps, axis=1)], axis=1)


def simulate_breakup(event_key: str, alt_km: float, epoch: datetime) -> BreakupCloud:
    event = EVENTS[event_key]
    rng = np.random.default_rng(zlib.crc32(f"{event_key}|{alt_km:.0f}".encode()))
    frags = sample_fragments(event, rng)
    # Put the breakup over BREAKUP_LON_DEG at the epoch
    inc = math.radians(event.inclination_deg)
    u = math.radians(BREAKUP_U_DEG)
    along = math.degrees(math.atan2(math.cos(inc) * math.sin(u), math.cos(u)))
    raan_deg = (gmst_deg(epoch) + BREAKUP_LON_DEG - along) % 360.0
    pos, vel = _parent_state(alt_km, event.inclination_deg, raan_deg, BREAKUP_U_DEG)
    breakup_lat = math.degrees(math.asin(math.sin(inc) * math.sin(u)))

    count = len(frags["dv"])
    direction = rng.standard_normal((count, 3))
    direction /= np.linalg.norm(direction, axis=1)[:, None]
    v_frag = vel[None, :] + direction * (frags["dv"][:, None] / 1000.0)
    r_frag = np.repeat(pos[None, :], count, axis=0)
    el = rv_to_elements(r_frag, v_frag)
    bound = (el["a"] > 0) & (el["e"] < 0.95)
    escaped = int(count - bound.sum())
    keep = {k: v[bound] for k, v in el.items()}
    frags = {k: v[bound] for k, v in frags.items()}

    ballistic = DRAG_COEFFICIENT * frags["am"]
    a_keys, e_keys, decay_s = propagate_decay(keep["a"], keep["e"], keep["m"], ballistic)
    key_s = np.array([h * 3600.0 for h in KEY_TIMES_H])
    inc_col = np.repeat(keep["inc"][:, None], len(key_s), axis=1)
    raan_rates, argp_rates, m_rates = secular_rates(a_keys, e_keys, inc_col)
    cloud = BreakupCloud(
        event=event,
        alt_km=alt_km,
        epoch=epoch,
        breakup_lat=breakup_lat,
        breakup_lon=BREAKUP_LON_DEG,
        parent={"inclination_deg": event.inclination_deg, "raan_deg": raan_deg, "u_deg": BREAKUP_U_DEG},
        lc=frags["lc"],
        am=frags["am"],
        mass=frags["mass"],
        dv=frags["dv"],
        inc=keep["inc"],
        key_s=key_s,
        a_keys=a_keys,
        e_keys=e_keys,
        raan_keys=_phase_keyframes(keep["raan"], raan_rates, key_s),
        argp_keys=_phase_keyframes(keep["argp"], argp_rates, key_s),
        m_keys=_phase_keyframes(keep["m"], m_rates, key_s),
        raan_rates=raan_rates,
        argp_rates=argp_rates,
        m_rates=m_rates,
        decay_s=decay_s,
        escaped=escaped,
    )
    return cloud


class FragmentTrack:
    """A fragment's ground track, in the shape app/reentry_watch.py plans from."""

    def __init__(self, cloud: BreakupCloud, j: int, reentry_s: float) -> None:
        self.cloud = cloud
        self.j = j
        self.reentry_s = reentry_s

    def point(self, s: float) -> tuple[float, float]:
        lat, lon, _ = self.cloud.point(self.j, s)
        return lat, lon


def fragment_entry(cloud: BreakupCloud, j: int) -> WatchEntry:
    """Fragment j's reentry as a plannable entry.

    Kicked straight into the atmosphere: down where it first crosses 120 km. Decayed by drag:
    down at the perigee pass nearest its decay time, where drag is strongest.
    """
    t_d = float(cloud.decay_s[j])
    if cloud.a_keys[j, 0] * (1.0 - cloud.e_keys[j, 0]) - EARTH_RADIUS_KM <= DOWN_PERIGEE_KM:
        t_p = max(60.0, t_d)
    else:
        a, e, _, _, m = elements_at(cloud, j, t_d)
        n = math.sqrt(MU_KM3_S2 / a**3)
        m = m % (2.0 * math.pi)
        # Back to the last perigee, or on to the next, whichever is nearer
        to_perigee = 2.0 * math.pi - m if m > math.pi else -m
        t_p = max(60.0, t_d + to_perigee / n)
    lat, lon, _ = cloud.point(j, t_p)
    lat_b, lon_b, _ = cloud.point(j, t_p - 10.0)
    frag_id = FRAGMENT_ID_BASE + j
    k0 = 0
    elements = Elements(
        norad_id=frag_id,
        name=f"{cloud.event.fragment_name} {j + 1:04d}",
        epoch=cloud.epoch,
        inclination_deg=math.degrees(float(cloud.inc[j])),
        raan_deg=math.degrees(float(cloud.raan_keys[j, k0])),
        eccentricity=float(cloud.e_keys[j, k0]),
        argp_deg=math.degrees(float(cloud.argp_keys[j, k0])),
        mean_anomaly_deg=math.degrees(float(cloud.m_keys[j, k0])),
        mean_motion_rev_day=math.sqrt(MU_KM3_S2 / float(cloud.a_keys[j, k0]) ** 3) * 86400.0 / (2.0 * math.pi),
        ndot2_rev_day2=0.0,
    )
    return WatchEntry(
        elements=elements,
        kind="debris",
        track=FragmentTrack(cloud, j, t_p),  # type: ignore[arg-type]
        reentry_utc=cloud.epoch + timedelta(seconds=t_p),
        half_window_s=REENTRY_WINDOW_FRACTION * t_p,
        nominal_lat=lat,
        nominal_lon=lon,
        heading_deg=_bearing_deg(lat_b, lon_b, lat, lon),
    )


def in_orbit_curve(decay_s: np.ndarray, points: int = 80) -> list[list[float]]:
    """[hours after breakup, fragments still in orbit], log-spaced from a minute to the horizon."""
    times_h = np.concatenate([[0.0], np.logspace(math.log10(1.0 / 60.0), math.log10(HORIZON_DAYS * 24.0), points)])
    return [[round(float(t), 4), int((decay_s > t * 3600.0).sum())] for t in times_h]


def describe_cloud(cloud: BreakupCloud, entries: list[WatchEntry], first_n: int = 12) -> dict:
    ev = cloud.event
    decay_h = cloud.decay_s / 3600.0
    finite = np.isfinite(decay_h)
    dv = cloud.dv
    perigee0 = cloud.a_keys[:, 0] * (1.0 - cloud.e_keys[:, 0]) - EARTH_RADIUS_KM
    apogee0 = cloud.a_keys[:, 0] * (1.0 + cloud.e_keys[:, 0]) - EARTH_RADIUS_KM
    return {
        "event": ev.key,
        "label": ev.label,
        "description": ev.description,
        "kind": ev.kind,
        "parent_mass_kg": ev.parent_mass_kg,
        "projectile_mass_kg": ev.projectile_mass_kg,
        "alt_km": cloud.alt_km,
        "inclination_deg": ev.inclination_deg,
        "epoch_utc": cloud.epoch.isoformat(),
        "breakup_lat": round(cloud.breakup_lat, 3),
        "breakup_lon": round(cloud.breakup_lon, 3),
        "parent_raan_deg": round(cloud.parent["raan_deg"], 4),
        "parent_u_deg": cloud.parent["u_deg"],
        "fragment_count": int(len(dv)),
        "escaped_count": cloud.escaped,
        "min_size_cm": LC_MIN_M * 100.0,
        "median_dv_ms": round(float(np.median(dv)), 1),
        "p90_dv_ms": round(float(np.percentile(dv, 90)), 1),
        "median_area_to_mass": round(float(np.median(cloud.am)), 4),
        "perigee_range_km": [round(float(perigee0.min())), round(float(perigee0.max()))],
        "apogee_range_km": [round(float(apogee0.min())), round(float(apogee0.max()))],
        "down_within_day": int((decay_h <= 24.0).sum()),
        "down_within_month": int((decay_h <= 720.0).sum()),
        "down_within_year": int(finite.sum()),
        "key_times_h": KEY_TIMES_H,
        "fragments": [
            {
                "id": FRAGMENT_ID_BASE + j,
                "size_cm": round(float(cloud.lc[j]) * 100.0, 1),
                "area_to_mass": round(float(cloud.am[j]), 4),
                "dv_ms": round(float(cloud.dv[j]), 1),
                "inc": round(float(cloud.inc[j]), 6),
                "raan0": round(float(cloud.raan_keys[j, 0]), 6),
                "argp0": round(float(cloud.argp_keys[j, 0]), 6),
                "m0": round(float(cloud.m_keys[j, 0]), 6),
                "a_km": [round(float(x), 3) for x in cloud.a_keys[j]],
                "e": [round(float(x), 6) for x in cloud.e_keys[j]],
                "decay_h": round(float(decay_h[j]), 4) if finite[j] else None,
            }
            for j in range(len(dv))
        ],
        "in_orbit": in_orbit_curve(cloud.decay_s),
        "first_reentries": [
            {
                "id": entry.elements.norad_id,
                "name": entry.elements.name,
                "size_cm": round(float(cloud.lc[entry.elements.norad_id - FRAGMENT_ID_BASE]) * 100.0, 1),
                "reentry_utc": entry.reentry_utc.isoformat(),
                "hours_after_breakup": round((entry.reentry_utc - cloud.epoch).total_seconds() / 3600.0, 3),
                "window_half_h": round(entry.half_window_s / 3600.0, 3),
                "nominal_lat": round(entry.nominal_lat, 3),
                "nominal_lon": round(entry.nominal_lon, 3),
                "plannable": abs(entry.nominal_lat) <= MAX_PLAN_LAT_DEG,
            }
            for entry in entries[:first_n]
        ],
    }


class BreakupService:
    """Runs breakups and keeps the latest few, so their fragments can be planned for."""

    def __init__(self, keep: int = 6) -> None:
        self._lock = threading.Lock()
        self._keep = keep
        self._runs: OrderedDict[tuple[str, int, str], tuple[BreakupCloud, list[WatchEntry], dict]] = OrderedDict()
        self._entries: dict[int, WatchEntry] = {}

    def _ensure_run(
        self, event_key: str, alt_km: float, now: datetime | None
    ) -> tuple[BreakupCloud, list[WatchEntry], dict]:
        if event_key not in EVENTS:
            raise ValueError(f"Unknown breakup event: {event_key}")
        now = now or datetime.now(timezone.utc)
        # On the hour, so the same request gives the same cloud for an hour
        epoch = now.replace(minute=0, second=0, microsecond=0)
        alt = float(round(alt_km / 10.0) * 10)
        key = (event_key, int(alt), epoch.isoformat())
        with self._lock:
            if key in self._runs:
                self._runs.move_to_end(key)
                return self._runs[key]
            cloud = simulate_breakup(event_key, alt, epoch)
            order = np.argsort(cloud.decay_s)
            order = [int(j) for j in order if np.isfinite(cloud.decay_s[j])]
            entries = [fragment_entry(cloud, j) for j in order[:40]]
            entries.sort(key=lambda en: en.reentry_utc)
            payload = describe_cloud(cloud, entries)
            self._runs[key] = (cloud, entries, payload)
            while len(self._runs) > self._keep:
                self._runs.popitem(last=False)
            return cloud, entries, payload

    def run(self, event_key: str, alt_km: float, now: datetime | None = None) -> dict:
        _, entries, payload = self._ensure_run(event_key, alt_km, now)
        with self._lock:
            # The most recent run's fragments are the ones the planner can be pointed at
            self._entries = {en.elements.norad_id: en for en in entries}
        return payload

    def cloud(self, event_key: str, alt_km: float, now: datetime | None = None) -> BreakupCloud:
        """The cloud a run with these settings shows (run now if it isn't kept)."""
        return self._ensure_run(event_key, alt_km, now)[0]

    def get(self, fragment_id: int) -> WatchEntry | None:
        return self._entries.get(fragment_id)


breakup_service = BreakupService()
