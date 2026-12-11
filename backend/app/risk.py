"""Aircraft impact-probability (Pc) model shared by the hazard builders and the router.

The probability that an aircraft is struck is Pc = 1 - exp(-E), where E is the expected
number of hazardous-fragment impacts along its 4D path. E integrates the fragment flux
the aircraft flies through, minute by minute:

    rate (impacts / min) = n_vol * A_EXPOSED_KM2 * V_AIRCRAFT_KMS * 60

n_vol is the hazardous-fragment density of a 4D slice (fragments / km^3), averaged over
the slice polygon and its altitude band (plus the vertical sampling pad). Each Monte
Carlo fragment counts as one real fragment.

Outside a slice polygon the density is not zero: the margin around the predicted debris
footprint is sized so it contains the true footprint with probability >= 95% (split
conformal), so at the polygon edge at most ALPHA_MISCOVERAGE of the in-volume density
remains, and it decays exponentially with distance on a length scale tied to the margin.

Nothing here depends on the risk threshold the user picks: the threshold is only ever
compared against the computed Pc.
"""
from __future__ import annotations

import math

import numpy as np

# ~400 m^2 airliner area exposed to falling fragments
A_EXPOSED_KM2 = 4.0e-4
# Typical cruise speed: relative speed between aircraft and slowly falling fragments
V_AIRCRAFT_KMS = 0.235
# Conformal miscoverage at the calibrated margin (1 - 95% target coverage)
ALPHA_MISCOVERAGE = 0.05
# Exponential fall-off of the residual density beyond the polygon edge
TAIL_LENGTH_FRACTION = 0.35
MIN_TAIL_LENGTH_KM = 5.0
# Slices count fragments within +/- 650 m of the band edges
VERTICAL_PAD_KM = 1.3
MIN_AREA_KM2 = 10.0


def slice_impact_rate_per_min(
    active_fragments: int,
    area_km2: float,
    lower_m: float,
    upper_m: float,
) -> float:
    """Expected impacts per minute for an aircraft flying inside the slice volume."""
    thickness_km = max(0.1, (upper_m - lower_m) / 1000.0 + VERTICAL_PAD_KM)
    n_vol = active_fragments / (max(area_km2, MIN_AREA_KM2) * thickness_km)
    return n_vol * A_EXPOSED_KM2 * V_AIRCRAFT_KMS * 60.0


def tail_length_km(margin_km: float) -> float:
    return max(MIN_TAIL_LENGTH_KM, TAIL_LENGTH_FRACTION * margin_km)


def rate_at_distance(inside_rate: float, outside_km: np.ndarray, margin_km: float) -> np.ndarray:
    """Impact rate at points `outside_km` beyond the slice polygon (0 = inside)."""
    d = np.maximum(np.asarray(outside_km, dtype=np.float64), 0.0)
    tail = ALPHA_MISCOVERAGE * inside_rate * np.exp(-d / tail_length_km(margin_km))
    return np.where(d <= 0.0, inside_rate, tail)


def pc_from_expected_impacts(expected_impacts: float) -> float:
    return 1.0 - math.exp(-expected_impacts) if expected_impacts > 0.0 else 0.0


def round_pc(pc: float) -> float:
    return float(f"{pc:.2e}")


def slice_pc_per_minute(
    active_fragments: int,
    area_km2: float,
    lower_m: float,
    upper_m: float,
) -> tuple[float, float]:
    """(Pc for one minute inside the slice, Pc for one minute at its polygon edge)."""
    rate = slice_impact_rate_per_min(active_fragments, area_km2, lower_m, upper_m)
    return (
        round_pc(pc_from_expected_impacts(rate)),
        round_pc(pc_from_expected_impacts(ALPHA_MISCOVERAGE * rate)),
    )
