"""Close approaches between tracked objects in the next day, their collision probability, and the
avoidance burn that brings it down.

Objects: the SatNOGS element feed app/reentry_watch.py reads (two-line elements from
Space-Track), propagated with SGP4, the standard model those elements are made for. With a breakup
in orbit on (app/orbital_breakup.py) its fragments are screened too, against every tracked object.

Screening: every object's position every 30 s for 24 h. At each step, pairs closer than the
distance two objects can close in half a step (at up to 15.8 km/s) are followed linearly to their
nearest point; those within 5 km are refined to the time of closest approach (TCA) by Newton steps
on the exact states. Pairs moving together under 100 m/s apart (docked vehicles, formations,
satellites just released together) are left out: the probability model needs a brief encounter.

Collision probability: the standard short-encounter (Foster/Alfano) 2D probability. At TCA the
two position uncertainties add, are projected onto the encounter plane (perpendicular to the
relative velocity), and the Gaussian is integrated over a disc of the two objects' combined
radius. Two-line elements carry no covariance, so each object's 1-sigma error grows with the age
of its elements as published TLE accuracy studies find for low orbit (Flohrer et al. 2008): 0.1 km
radial, 0.4 km along-track and 0.15 km cross-track at the epoch, growing by 0.1, 1.0 and 0.05 km a
day. A fresh breakup fragment is counted as one day old at the breakup.

Avoidance: an along-track burn of dv some time before TCA moves the burning object by the
Clohessy-Wiltshire solution, 2 dv/n (1 - cos nt) radially and dv/n (4 sin nt - 3 nt) along-track;
the part of that shift in the encounter plane changes the miss, and so the probability.
"""

from __future__ import annotations

import math
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import numpy as np
from scipy.spatial import cKDTree
from scipy.special import ndtr
from sgp4.api import Satrec, SatrecArray, jday

from .orbital_breakup import EVENTS as BREAKUP_EVENTS
from .orbital_breakup import FRAGMENT_ID_BASE, BreakupCloud, breakup_service
from .reentry_watch import _wrap180, gmst_deg, object_kind, parse_tle, reentry_watch

MU_KM3_S2 = 398600.4418
EARTH_RADIUS_KM = 6378.137

SCREEN_HOURS = 24.0
STEP_S = 30.0
REPORT_KM = 5.0
MAX_REL_SPEED_KMS = 15.8
MIN_REL_SPEED_KMS = 0.1
MAX_REPORTED = 50
TRACK_HALF_MIN = 15.0

# Probability bands: 1 in 10,000 is where operators plan a manoeuvre (NASA CARA, ESA)
PC_ACT = 1e-4
PC_WATCH = 1e-6

# Element error growth, km and km/day: radial, along-track, cross-track
SIGMA0_KM = np.array([0.1, 0.4, 0.15])
SIGMA_RATE_KM_DAY = np.array([0.1, 1.0, 0.05])
FRAGMENT_EXTRA_AGE_DAYS = 1.0

# Object radii for the hard body (m): large crewed stations, else a typical small satellite
KNOWN_RADIUS_M = {25544: 50.0, 48274: 30.0, 20580: 8.0}
DEFAULT_RADIUS_M = 2.5
UNKNOWN_RADIUS_M = 1.0

# Avoidance burns: before TCA by this many of the burning object's orbits, and the dv grid (m/s)
BURN_LEAD_ORBITS = [0.5, 1.5, 3.5]
DV_GRID_MS = np.round(np.arange(-1.0, 1.0001, 0.02), 2)

_GL_X, _GL_W = np.polynomial.legendre.leggauss(64)


# --- Objects ---


@dataclass
class ObjectSet:
    """Tracked objects (SGP4) followed by breakup fragments (app/orbital_breakup.py)."""

    ids: np.ndarray
    names: list[str]
    kinds: list[str]
    radius_m: np.ndarray
    epochs: list[datetime]
    sats: list[Satrec]
    sat_array: SatrecArray | None
    cloud: BreakupCloud | None
    frag_index: np.ndarray  # fragment j for each fragment object

    @property
    def n_sat(self) -> int:
        return len(self.sats)

    @property
    def count(self) -> int:
        return len(self.ids)

    def is_fragment(self, i: int) -> bool:
        return i >= self.n_sat

    def states(self, start: datetime, t_s: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Positions and velocities (n, T, 3; km, km/s) at start + t_s; NaN where down or failed."""
        r = np.full((self.count, len(t_s), 3), np.nan)
        v = np.full((self.count, len(t_s), 3), np.nan)
        if self.sat_array is not None:
            jd0, fr0 = jday(start.year, start.month, start.day, start.hour, start.minute, start.second)
            fr = fr0 + t_s / 86400.0
            jd = np.full_like(fr, jd0)
            err, rs, vs = self.sat_array.sgp4(jd, fr)
            bad = err != 0
            rs[bad] = np.nan
            vs[bad] = np.nan
            r[: self.n_sat], v[: self.n_sat] = rs, vs
        if self.cloud is not None and len(self.frag_index):
            offset = (start - self.cloud.epoch).total_seconds()
            rf, vf = fragment_states(self.cloud, self.frag_index, offset + t_s)
            r[self.n_sat :], v[self.n_sat :] = rf, vf
        return r, v

    def track_states(self, i: int, start: datetime, t_s: np.ndarray) -> np.ndarray:
        """Positions (T, 3) of object i alone at start + t_s."""
        if i < self.n_sat:
            jd0, fr0 = jday(start.year, start.month, start.day, start.hour, start.minute, start.second)
            fr = fr0 + t_s / 86400.0
            err, rr, _ = self.sats[i].sgp4_array(np.full_like(fr, jd0), fr)
            rr = np.array(rr)
            rr[np.asarray(err) != 0] = np.nan
            return rr
        assert self.cloud is not None
        offset = (start - self.cloud.epoch).total_seconds()
        rf, _ = fragment_states(self.cloud, self.frag_index[i - self.n_sat : i - self.n_sat + 1], offset + t_s)
        return rf[0]

    def state(self, i: int, start: datetime, t: float) -> tuple[np.ndarray, np.ndarray]:
        if i < self.n_sat:
            when = start + timedelta(seconds=t)
            jd, fr = jday(when.year, when.month, when.day, when.hour, when.minute, when.second + when.microsecond * 1e-6)
            err, rr, vv = self.sats[i].sgp4(jd, fr)
            if err != 0:
                return np.full(3, np.nan), np.full(3, np.nan)
            return np.array(rr), np.array(vv)
        assert self.cloud is not None
        offset = (start - self.cloud.epoch).total_seconds()
        rf, vf = fragment_states(self.cloud, self.frag_index[i - self.n_sat : i - self.n_sat + 1], np.array([offset + t]))
        return rf[0, 0], vf[0, 0]

    def element_age_days(self, i: int, when: datetime) -> float:
        age = max(0.0, (when - self.epochs[i]).total_seconds() / 86400.0)
        return age + (FRAGMENT_EXTRA_AGE_DAYS if self.is_fragment(i) else 0.0)


def _radius_m(norad_id: int, kind: str) -> float:
    if norad_id in KNOWN_RADIUS_M:
        return KNOWN_RADIUS_M[norad_id]
    return UNKNOWN_RADIUS_M if kind == "unidentified" else DEFAULT_RADIUS_M


def build_objects(records: list[dict], cloud: BreakupCloud | None = None) -> ObjectSet:
    ids: list[int] = []
    names: list[str] = []
    kinds: list[str] = []
    radius: list[float] = []
    epochs: list[datetime] = []
    sats: list[Satrec] = []
    seen: set[int] = set()
    for rec in records:
        try:
            line1, line2 = str(rec["tle1"]), str(rec["tle2"])
            el = parse_tle(str(rec.get("tle0", "")), line1, line2)
            sat = Satrec.twoline2rv(line1, line2)
        except (KeyError, ValueError, IndexError):
            continue
        if el.norad_id in seen:
            continue
        seen.add(el.norad_id)
        kind = object_kind(el.name)
        ids.append(el.norad_id)
        names.append(el.name)
        kinds.append(kind)
        radius.append(_radius_m(el.norad_id, kind))
        epochs.append(el.epoch)
        sats.append(sat)
    frag_index = np.array([], dtype=int)
    if cloud is not None:
        frag_index = np.arange(len(cloud.lc))
        prefix = cloud.event.fragment_name
        for j in frag_index:
            ids.append(FRAGMENT_ID_BASE + int(j))
            names.append(f"{prefix} {int(j) + 1:04d}")
            kinds.append("fragment")
            radius.append(float(cloud.lc[j]) / 2.0)  # half the characteristic length, m
            epochs.append(cloud.epoch)
    return ObjectSet(
        ids=np.array(ids, dtype=int),
        names=names,
        kinds=kinds,
        radius_m=np.array(radius),
        epochs=epochs,
        sats=sats,
        sat_array=SatrecArray(sats) if sats else None,
        cloud=cloud,
        frag_index=frag_index,
    )


def fragment_states(cloud: BreakupCloud, idx: np.ndarray, t_s: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Inertial positions and velocities of breakup fragments idx at t_s after the breakup, as
    app/orbital_breakup.py's elements_at gives them; NaN once down."""
    key = cloud.key_s
    t = np.asarray(t_s, dtype=float)
    k = np.clip(np.searchsorted(key, t, side="right") - 1, 0, len(key) - 2)
    span = key[k + 1] - key[k]
    tau = np.clip(t - key[k], 0.0, None)
    f = np.clip(tau / span, 0.0, 1.0)

    def lerp(arr: np.ndarray) -> np.ndarray:
        a0 = arr[np.ix_(idx, k)]
        a1 = arr[np.ix_(idx, k + 1)]
        return a0 + f[None, :] * (a1 - a0)

    def angle(base: np.ndarray, rates: np.ndarray) -> np.ndarray:
        b0 = base[np.ix_(idx, k)]
        r0 = rates[np.ix_(idx, k)]
        r1 = rates[np.ix_(idx, k + 1)]
        return b0 + r0 * tau[None, :] + 0.5 * (r1 - r0) / span[None, :] * tau[None, :] ** 2

    a = lerp(cloud.a_keys)
    e = lerp(cloud.e_keys)
    raan = angle(cloud.raan_keys, cloud.raan_rates)
    argp = angle(cloud.argp_keys, cloud.argp_rates)
    m = angle(cloud.m_keys, cloud.m_rates)
    inc = cloud.inc[idx][:, None]
    big_e = m.copy()
    for _ in range(8):
        big_e -= (big_e - e * np.sin(big_e) - m) / (1.0 - e * np.cos(big_e))
    cos_e, sin_e = np.cos(big_e), np.sin(big_e)
    root = np.sqrt(np.maximum(1.0 - e * e, 1e-12))
    # Perifocal position and velocity
    px = a * (cos_e - e)
    py = a * root * sin_e
    rmag = a * (1.0 - e * cos_e)
    vfac = np.sqrt(MU_KM3_S2 * a) / rmag
    vx = -vfac * sin_e
    vy = vfac * root * cos_e
    co, so = np.cos(raan), np.sin(raan)
    cw, sw = np.cos(argp), np.sin(argp)
    ci, si = np.cos(inc), np.sin(inc)
    p_hat = np.stack([co * cw - so * sw * ci, so * cw + co * sw * ci, sw * si], axis=-1)
    q_hat = np.stack([-co * sw - so * cw * ci, -so * sw + co * cw * ci, cw * si], axis=-1)
    r = px[..., None] * p_hat + py[..., None] * q_hat
    v = vx[..., None] * p_hat + vy[..., None] * q_hat
    down = cloud.decay_s[idx][:, None] <= t[None, :]
    r[down] = np.nan
    v[down] = np.nan
    return r, v


# --- Screening ---


@dataclass
class Encounter:
    i: int
    j: int
    t_s: float  # seconds after the screening start
    r_i: np.ndarray
    v_i: np.ndarray
    r_j: np.ndarray
    v_j: np.ndarray

    @property
    def miss_km(self) -> float:
        return float(np.linalg.norm(self.r_i - self.r_j))

    @property
    def rel_speed_kms(self) -> float:
        return float(np.linalg.norm(self.v_i - self.v_j))


def _candidates(objects: ObjectSet, start: datetime, hours: float, step_s: float) -> list[tuple[int, int, float, float]]:
    """(i, j, t, linear miss) for every step where a pair passes within the report distance."""
    steps = int(round(hours * 3600.0 / step_s))
    reach = 0.5 * MAX_REL_SPEED_KMS * step_s + REPORT_KM + 2.0
    frag = np.zeros(objects.count, dtype=bool)
    frag[objects.n_sat :] = True
    found: list[tuple[int, int, float, float]] = []
    chunk = 120
    for c0 in range(0, steps + 1, chunk):
        ks = np.arange(c0, min(steps + 1, c0 + chunk))
        r, v = objects.states(start, ks * step_s)
        for ci, k in enumerate(ks):
            pts = r[:, ci]
            ok = np.flatnonzero(np.isfinite(pts[:, 0]))
            if len(ok) < 2:
                continue
            pairs = cKDTree(pts[ok]).query_pairs(reach, output_type="ndarray")
            if len(pairs) == 0:
                continue
            i, j = ok[pairs[:, 0]], ok[pairs[:, 1]]
            keep = ~(frag[i] & frag[j])  # fragments against each other don't matter here
            i, j = i[keep], j[keep]
            dr = r[i, ci] - r[j, ci]
            dv = v[i, ci] - v[j, ci]
            dv2 = np.einsum("ij,ij->i", dv, dv)
            fast = dv2 >= MIN_REL_SPEED_KMS**2
            i, j, dr, dv, dv2 = i[fast], j[fast], dr[fast], dv[fast], dv2[fast]
            tau = np.clip(-np.einsum("ij,ij->i", dr, dv) / dv2, -0.5 * step_s, 0.5 * step_s)
            miss = np.linalg.norm(dr + dv * tau[:, None], axis=1)
            near = miss < REPORT_KM + 1.0
            for a, b, tt, d in zip(i[near], j[near], k * step_s + tau[near], miss[near]):
                found.append((int(min(a, b)), int(max(a, b)), float(tt), float(d)))
    return found


def _refine(objects: ObjectSet, start: datetime, i: int, j: int, t: float) -> Encounter | None:
    """Closest approach near t, by Newton steps on d/dt |r_i - r_j|^2 = 0."""
    for _ in range(6):
        ri, vi = objects.state(i, start, t)
        rj, vj = objects.state(j, start, t)
        if not (np.all(np.isfinite(ri)) and np.all(np.isfinite(rj))):
            return None
        dr, dv = ri - rj, vi - vj
        step = -float(dr @ dv) / float(dv @ dv)
        t += step
        if abs(step) < 1e-4:
            break
    ri, vi = objects.state(i, start, t)
    rj, vj = objects.state(j, start, t)
    if not (np.all(np.isfinite(ri)) and np.all(np.isfinite(rj))):
        return None
    return Encounter(i, j, t, ri, vi, rj, vj)


def screen(objects: ObjectSet, start: datetime, hours: float = SCREEN_HOURS, step_s: float = STEP_S) -> list[Encounter]:
    """Every close approach within REPORT_KM in [start, start + hours], one per encounter."""
    found = _candidates(objects, start, hours, step_s)
    by_pair: dict[tuple[int, int], list[tuple[float, float]]] = {}
    for i, j, t, d in found:
        by_pair.setdefault((i, j), []).append((t, d))
    out: list[Encounter] = []
    for (i, j), hits in by_pair.items():
        hits.sort()
        # Steps within ten minutes of each other belong to the same pass
        groups: list[list[tuple[float, float]]] = [[hits[0]]]
        for hit in hits[1:]:
            if hit[0] - groups[-1][-1][0] > 600.0:
                groups.append([hit])
            else:
                groups[-1].append(hit)
        for group in groups:
            t_best = min(group, key=lambda h: h[1])[0]
            enc = _refine(objects, start, i, j, t_best)
            if enc is None or enc.miss_km > REPORT_KM or not (0.0 <= enc.t_s <= hours * 3600.0):
                continue
            if enc.rel_speed_kms < MIN_REL_SPEED_KMS:
                continue
            out.append(enc)
    return out


# --- Probability ---


def rtn_basis(r: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Rows: radial, along-track (transverse), cross-track unit vectors."""
    r_hat = r / np.linalg.norm(r)
    h = np.cross(r, v)
    n_hat = h / np.linalg.norm(h)
    t_hat = np.cross(n_hat, r_hat)
    return np.array([r_hat, t_hat, n_hat])


def position_covariance(r: np.ndarray, v: np.ndarray, age_days: float) -> np.ndarray:
    """3x3 inertial position covariance (km^2) of elements age_days old."""
    sigma = SIGMA0_KM + SIGMA_RATE_KM_DAY * age_days
    basis = rtn_basis(r, v)
    return basis.T @ np.diag(sigma**2) @ basis


def encounter_frame(dr: np.ndarray, dv: np.ndarray) -> np.ndarray:
    """Rows: unit miss direction and its perpendicular, both across the relative velocity."""
    u = dv / np.linalg.norm(dv)
    across = dr - (dr @ u) * u
    norm = np.linalg.norm(across)
    if norm < 1e-9:
        # Dead centre: any direction across the relative velocity
        trial = np.array([1.0, 0.0, 0.0]) if abs(u[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
        across = trial - (trial @ u) * u
        norm = np.linalg.norm(across)
    e1 = across / norm
    return np.array([e1, np.cross(u, e1)])


def collision_probability(miss: np.ndarray, cov: np.ndarray, hbr_km: float) -> np.ndarray:
    """2D Gaussian with covariance cov (km^2), centred at miss (..., 2), integrated over a disc of
    radius hbr_km at the origin: Gauss-Legendre across the disc, the normal CDF along it."""
    miss = np.asarray(miss, dtype=float)
    vals, vecs = np.linalg.eigh(cov)
    sx, sy = np.sqrt(np.maximum(vals, 1e-18))
    m = miss @ vecs  # principal axes
    mx, my = m[..., 0:1], m[..., 1:2]
    # x = R sin(theta) takes the square-root edge of the disc out of the integrand
    theta = 0.5 * math.pi * _GL_X
    x = hbr_km * np.sin(theta)
    h = hbr_km * np.cos(theta)
    weights = 0.5 * math.pi * _GL_W * h
    px = np.exp(-0.5 * ((x - mx) / sx) ** 2) / (math.sqrt(2.0 * math.pi) * sx)
    lo = (-h - my) / sy
    hi = (h - my) / sy
    # Difference of normal CDFs, taken in whichever tail keeps its precision
    py = np.where(lo > 0, ndtr(-lo) - ndtr(-hi), ndtr(hi) - ndtr(lo))
    return np.sum(weights * px * py, axis=-1)


def burn_shift_km_per_ms(r: np.ndarray, v: np.ndarray, lead_s: float) -> np.ndarray:
    """Where an along-track burn of 1 m/s lead_s before TCA puts the object at TCA (km, inertial),
    by the Clohessy-Wiltshire solution about its orbit."""
    rmag = np.linalg.norm(r)
    a = 1.0 / (2.0 / rmag - float(v @ v) / MU_KM3_S2)
    n = math.sqrt(MU_KM3_S2 / a**3)
    nt = n * lead_s
    dv = 1e-3  # km/s
    radial = 2.0 * dv / n * (1.0 - math.cos(nt))
    along = dv / n * (4.0 * math.sin(nt) - 3.0 * nt)
    basis = rtn_basis(r, v)
    return radial * basis[0] + along * basis[1]


def status_of(pc: float) -> str:
    if pc >= PC_ACT:
        return "act"
    if pc >= PC_WATCH:
        return "watch"
    return "low"


# --- Reporting ---


def _lonlat_alt(r: np.ndarray, when: datetime) -> tuple[float, float, float]:
    rmag = float(np.linalg.norm(r))
    lat = math.degrees(math.asin(max(-1.0, min(1.0, float(r[2]) / rmag))))
    lon = _wrap180(math.degrees(math.atan2(float(r[1]), float(r[0]))) - gmst_deg(when))
    return lon, lat, rmag - EARTH_RADIUS_KM


def _track(objects: ObjectSet, i: int, start: datetime, t_center: float) -> list[list[float]]:
    offsets = np.arange(-TRACK_HALF_MIN * 60.0, TRACK_HALF_MIN * 60.0 + 1.0, 30.0)
    times = t_center + offsets
    r = objects.track_states(i, start, times)
    out: list[list[float]] = []
    for k, t in enumerate(times):
        p = r[k]
        if not np.all(np.isfinite(p)):
            continue
        lon, lat, alt = _lonlat_alt(p, start + timedelta(seconds=float(t)))
        out.append([round(lon, 3), round(lat, 3), round(alt, 2)])
    return out


def _protected_first(objects: ObjectSet, i: int, j: int) -> tuple[int, int]:
    """The object that would manoeuvre first: a satellite over debris, then the larger one."""
    def rank(k: int) -> tuple:
        kind = objects.kinds[k]
        return (
            kind in ("fragment", "debris", "rocket_body"),
            kind == "unidentified",
            -objects.radius_m[k],
            int(objects.ids[k]),
        )
    return (i, j) if rank(i) <= rank(j) else (j, i)


@dataclass
class Assessed:
    enc: Encounter
    p: int  # the object that would manoeuvre
    s: int
    tca: datetime
    rp: np.ndarray
    vp: np.ndarray
    dr: np.ndarray  # primary minus secondary, km
    dv: np.ndarray
    frame: np.ndarray
    cov2: np.ndarray
    miss2: np.ndarray
    hbr_km: float
    pc: float


def assess(objects: ObjectSet, enc: Encounter, start: datetime) -> Assessed:
    """The encounter's geometry in its plane, the combined uncertainty there, and the probability."""
    p, s = _protected_first(objects, enc.i, enc.j)
    rp, vp = (enc.r_i, enc.v_i) if p == enc.i else (enc.r_j, enc.v_j)
    rs, vs = (enc.r_j, enc.v_j) if p == enc.i else (enc.r_i, enc.v_i)
    tca = start + timedelta(seconds=enc.t_s)
    dr, dv = rp - rs, vp - vs
    frame = encounter_frame(dr, dv)
    cov = position_covariance(rp, vp, objects.element_age_days(p, tca)) + position_covariance(
        rs, vs, objects.element_age_days(s, tca)
    )
    cov2 = frame @ cov @ frame.T
    miss2 = frame @ dr
    hbr_km = (objects.radius_m[p] + objects.radius_m[s]) / 1000.0
    pc = float(collision_probability(miss2, cov2, hbr_km))
    return Assessed(enc, p, s, tca, rp, vp, dr, dv, frame, cov2, miss2, hbr_km, pc)


def describe_encounter(objects: ObjectSet, a_: Assessed, start: datetime, now: datetime) -> dict:
    enc, p, s, tca = a_.enc, a_.p, a_.s, a_.tca
    rp, vp, dr, dv, frame = a_.rp, a_.vp, a_.dr, a_.dv, a_.frame
    cov2, miss2, hbr_km, pc = a_.cov2, a_.miss2, a_.hbr_km, a_.pc
    # Avoidance burns by the protected object
    to_tca_s = (tca - now).total_seconds()
    rmag = float(np.linalg.norm(rp))
    a = 1.0 / (2.0 / rmag - float(vp @ vp) / MU_KM3_S2)
    period_s = 2.0 * math.pi * math.sqrt(a**3 / MU_KM3_S2)
    burns = []
    for orbits in BURN_LEAD_ORBITS:
        lead_s = orbits * period_s
        shift = frame @ burn_shift_km_per_ms(rp, vp, lead_s)
        misses = miss2[None, :] + DV_GRID_MS[:, None] * shift[None, :]
        pcs = collision_probability(misses, cov2, hbr_km)
        burns.append(
            {
                "orbits": orbits,
                "lead_min": round(lead_s / 60.0, 1),
                "available": lead_s <= to_tca_s,
                "shift_km_per_ms": [round(float(x), 5) for x in shift],
                "pc": [float(f"{x:.3e}") for x in pcs],
                "miss_km": [round(float(x), 4) for x in np.linalg.norm(misses, axis=1)],
            }
        )
    lon, lat, alt = _lonlat_alt(rp, tca)
    radial = float(dr @ rtn_basis(rp, vp)[0])
    sig = np.sqrt(np.maximum(np.linalg.eigvalsh(cov2), 0.0))

    def obj(k: int) -> dict:
        return {
            "norad_id": int(objects.ids[k]),
            "name": objects.names[k],
            "kind": objects.kinds[k],
            "radius_m": round(float(objects.radius_m[k]), 2),
            "element_age_days": round(objects.element_age_days(k, tca), 2),
        }

    return {
        "id": f"{int(objects.ids[p])}-{int(objects.ids[s])}-{int(tca.timestamp())}",
        "primary": obj(p),
        "secondary": obj(s),
        "tca_utc": tca.isoformat(),
        "hours_to_tca": round(to_tca_s / 3600.0, 3),
        "miss_km": round(float(np.linalg.norm(dr)), 4),
        "radial_km": round(radial, 4),
        "rel_speed_kms": round(float(np.linalg.norm(dv)), 3),
        "pc": float(f"{pc:.3e}"),
        "status": status_of(pc),
        "lat": round(lat, 3),
        "lon": round(lon, 3),
        "alt_km": round(alt, 2),
        "hbr_m": round(hbr_km * 1000.0, 2),
        "sigma_km": [round(float(x), 4) for x in sig[::-1]],
        "encounter": {
            "miss": [round(float(x), 5) for x in miss2],
            "cov": [[round(float(x), 6) for x in row] for row in cov2],
        },
        "burns": burns,
        "track_primary": _track(objects, p, start, enc.t_s),
        "track_secondary": _track(objects, s, start, enc.t_s),
    }


class ConjunctionService:
    """Screens the element feed (and a breakup's fragments) and keeps the last few results."""

    def __init__(self, keep: int = 4) -> None:
        self._lock = threading.Lock()
        self._keep = keep
        self._runs: OrderedDict[tuple, dict] = OrderedDict()
        self._objects: tuple[str, ObjectSet] | None = None

    def _catalog(self, records: list[dict], fetched: datetime | None) -> ObjectSet:
        tag = fetched.isoformat() if fetched else f"n{len(records)}"
        if self._objects is None or self._objects[0] != tag:
            self._objects = (tag, build_objects(records))
        return self._objects[1]

    def run(
        self,
        breakup_event: str | None = None,
        breakup_alt_km: float | None = None,
        now: datetime | None = None,
        records: list[dict] | None = None,
        source: str | None = None,
        fetched: datetime | None = None,
    ) -> dict:
        now = now or datetime.now(timezone.utc)
        if records is None:
            records, source, fetched = reentry_watch.feed()
        # Every ten minutes, so the same request gives the same answer for a while
        start = now.replace(minute=now.minute - now.minute % 10, second=0, microsecond=0)
        cloud = None
        if breakup_event:
            if breakup_event not in BREAKUP_EVENTS:
                raise ValueError(f"Unknown breakup event: {breakup_event}")
            cloud = breakup_service.cloud(breakup_event, breakup_alt_km or BREAKUP_EVENTS[breakup_event].default_alt_km, now)
        key = (
            fetched.isoformat() if fetched else len(records),
            start.isoformat(),
            (cloud.event.key, cloud.alt_km, cloud.epoch.isoformat()) if cloud else None,
        )
        with self._lock:
            if key in self._runs:
                self._runs.move_to_end(key)
                return self._runs[key]
            began = time.perf_counter()
            catalog = self._catalog(records, fetched)
            if cloud is not None:
                objects = build_objects(records, cloud)
            else:
                objects = catalog
            encounters = screen(objects, start)
            assessed = [assess(objects, enc, start) for enc in encounters]
            assessed.sort(key=lambda x: (-x.pc, x.enc.miss_km))
            described = [describe_encounter(objects, x, start, now) for x in assessed[:MAX_REPORTED]]
            elapsed = time.perf_counter() - began
            payload = {
                "source": source or "none",
                "fetched_utc": fetched.isoformat() if fetched else None,
                "start_utc": start.isoformat(),
                "window_hours": SCREEN_HOURS,
                "step_s": STEP_S,
                "report_km": REPORT_KM,
                "screened_count": objects.n_sat,
                "fragment_count": objects.count - objects.n_sat,
                "breakup": (
                    {"event": cloud.event.key, "label": cloud.event.label, "alt_km": cloud.alt_km}
                    if cloud
                    else None
                ),
                "encounter_count": len(assessed),
                "act_count": sum(1 for x in assessed if status_of(x.pc) == "act"),
                "watch_count": sum(1 for x in assessed if status_of(x.pc) == "watch"),
                "pc_act": PC_ACT,
                "pc_watch": PC_WATCH,
                "dv_grid_ms": [float(x) for x in DV_GRID_MS],
                "compute_s": round(elapsed, 2),
                "conjunctions": described[:MAX_REPORTED],
            }
            self._runs[key] = payload
            while len(self._runs) > self._keep:
                self._runs.popitem(last=False)
            return payload


conjunction_service = ConjunctionService()
