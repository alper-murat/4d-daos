"""Sensor fusion: tracking sensors narrow the breakup-state uncertainty fed to the physics.

Each sensor that holds a track contributes an independent position estimate of the vehicle
at breakup. They are combined by inverse-variance weighting with a prior from the nominal
trajectory, which is the optimal linear fusion of independent Gaussian estimates:

    1 / sigma_fused^2 = 1 / sigma_prior^2 + sum_i 1 / sigma_i^2

The dispersion model is calibrated with every sensor locked (uncertainty_scale 1.0), so a
lost sensor scales the requested uncertainty by sigma_fused / sigma_all_locked. That widens
the initial scatter, velocity spread and conformal margin in both engines.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

# 1-sigma breakup-position error of each source (km)
SIGMA_PRIOR_KM = 2.5  # nominal trajectory with no live track
SENSOR_SIGMA_KM = {
    "operator_telemetry": 1.5,  # vehicle GNSS/INS downlink
    "primary_radar": 2.0,  # range radar skin track
    "space_ir": 2.5,  # space-based infrared detection of the breakup flash
}

# Range the dispersion physics and surrogate are built and calibrated for
UNCERTAINTY_MIN = 0.8
UNCERTAINTY_MAX = 2.5


def fused_sigma_km(locked: dict[str, bool]) -> float:
    info = 1.0 / SIGMA_PRIOR_KM**2
    for name, sigma in SENSOR_SIGMA_KM.items():
        if locked.get(name, False):
            info += 1.0 / sigma**2
    return 1.0 / math.sqrt(info)


SIGMA_ALL_LOCKED_KM = fused_sigma_km({name: True for name in SENSOR_SIGMA_KM})


@dataclass(frozen=True)
class FusedUncertainty:
    sigma_km: float
    sensor_factor: float  # sigma_fused / sigma_all_locked (1.0 with every sensor locked)
    effective_scale: float  # what the physics and surrogate actually run with
    capped: bool  # the requested scale x sensor factor exceeded the modelled range


def fuse_uncertainty(requested_scale: float, locked: dict[str, bool] | None) -> FusedUncertainty:
    """Combine the operator's uncertainty setting with the current sensor locks.

    With no sensor state given (plain API callers) the requested scale is used unchanged.
    """
    if locked is None:
        return FusedUncertainty(SIGMA_ALL_LOCKED_KM, 1.0, requested_scale, False)
    sigma = fused_sigma_km(locked)
    factor = sigma / SIGMA_ALL_LOCKED_KM
    raw = requested_scale * factor
    eff = min(UNCERTAINTY_MAX, max(UNCERTAINTY_MIN, raw))
    return FusedUncertainty(sigma, factor, eff, raw > UNCERTAINTY_MAX + 1e-9)
