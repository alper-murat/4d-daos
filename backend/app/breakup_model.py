"""The NASA Standard Breakup Model: how many fragments a breakup makes, their sizes, their
area-to-mass ratios and their velocity kicks (Johnson, Krisko, Liou & Anz-Meador 2001,
"NASA's new breakup model of EVOLVE 4.0", Advances in Space Research 28(9); Krisko 2011,
"Proper implementation of the 1998 NASA breakup model", Orbital Debris Quarterly News 15(4)).

- how many: N(>Lc) = 6 S Lc^-1.6 for an explosion, 0.1 M^0.75 Lc^-1.71 for a catastrophic
  collision (Lc = characteristic length, m; M = both masses, kg; S = 1 for a rocket body)
- area-to-mass ratio: distributions in log10(A/m) by size, for spacecraft and rocket-body
  fragments, bridged between 8 and 11 cm
- area: 0.556945 Lc^2.0047077 m^2
- velocity kick: log10(dv m/s) normal, mean 0.2 log10(A/m) + 1.85 (explosion) or
  0.9 log10(A/m) + 2.9 (collision), sd 0.4, in a random direction

Used for breakups in orbit (app/orbital_breakup.py) and for launch breakups in the
atmosphere (app/physics.py).
"""

from __future__ import annotations

import numpy as np

AREA_COEF = 0.556945
AREA_EXP = 2.0047077
EXPLOSION_COUNT_COEF = 6.0
EXPLOSION_COUNT_EXP = 1.6
COLLISION_COUNT_COEF = 0.1
COLLISION_COUNT_EXP = 1.71


def _piecewise(x: np.ndarray, lo: float, hi: float, v_lo: float, v_hi: float) -> np.ndarray:
    """v_lo below lo, v_hi above hi, linear between."""
    f = np.clip((x - lo) / (hi - lo), 0.0, 1.0)
    return v_lo + f * (v_hi - v_lo)


def am_large(lam: np.ndarray, object_class: str, rng: np.random.Generator) -> np.ndarray:
    """log10(A/m) of fragments over 11 cm: a mix of two normals."""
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


def am_small(lam: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """log10(A/m) of fragments under 8 cm: one normal."""
    mu = _piecewise(lam, -1.75, -1.25, -0.3, -1.0)
    sigma = np.where(lam <= -3.5, 0.2, 0.2 + 0.1333 * (lam + 3.5))
    return mu + sigma * rng.standard_normal(lam.shape)


def log10_area_to_mass(lc: np.ndarray, object_class: str, rng: np.random.Generator) -> np.ndarray:
    """log10(A/m, m^2/kg) for fragments of characteristic length lc (m)."""
    lam = np.log10(lc)
    # Between 8 and 11 cm the model bridges its small- and large-fragment distributions
    use_large = rng.random(lc.shape) < np.clip((lc - 0.08) / 0.03, 0.0, 1.0)
    return np.where(use_large, am_large(lam, object_class, rng), am_small(lam, rng))


def area_m2(lc: np.ndarray) -> np.ndarray:
    return AREA_COEF * lc**AREA_EXP


def sample_lengths(rng: np.random.Generator, count: int, lc_min: float, lc_max: float, exponent: float) -> np.ndarray:
    """Characteristic lengths from the power law N(>Lc) ~ Lc^-exponent, from lc_min, capped."""
    return np.minimum(lc_min * rng.random(count) ** (-1.0 / exponent), lc_max)


def explosion_lc_min(count: float, scale: float = 1.0) -> float:
    """The size down to which an explosion makes `count` fragments."""
    return (count / (EXPLOSION_COUNT_COEF * scale)) ** (-1.0 / EXPLOSION_COUNT_EXP)


def kick_ms(chi: np.ndarray, kind: str, rng: np.random.Generator, dv_max: float) -> np.ndarray:
    """Velocity kick magnitude (m/s) from log10(A/m)."""
    mu = 0.9 * chi + 2.9 if kind == "collision" else 0.2 * chi + 1.85
    return np.minimum(10.0 ** (mu + 0.4 * rng.standard_normal(chi.shape)), dv_max)
