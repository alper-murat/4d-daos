"""Each moved flight says why (where its filed route meets the closures) and what it costs."""

from __future__ import annotations

import sys
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.main import app
from app.traffic import DELAY_COST_USD_PER_MIN, FUEL_PRICE_USD_PER_KG

client = TestClient(app)


def test_moved_flights_show_their_conflict_and_cost() -> None:
    for scenario_id in ("caribbean_breakup", "iberian_reentry", "cape_canaveral_abort"):
        res = client.post(
            "/api/simulate",
            json={"scenario_id": scenario_id, "engine": "surrogate", "replan_on_breakup": True},
        )
        assert res.status_code == 200, res.text
        flights = res.json()["flights"]
        moved = [f for f in flights if f["daos_status"] != "CLEAR"]
        assert moved, scenario_id
        for f in flights:
            cost = f["reroute_delay_min"] * DELAY_COST_USD_PER_MIN + f["reroute_fuel_kg"] * FUEL_PRICE_USD_PER_KG
            assert abs(f["reroute_cost_usd"] - cost) <= 1.0 + 0.01 * cost
            if f["daos_status"] == "CLEAR":
                assert f["conflict_paths_4d"] == [] and f["reroute_cost_usd"] == 0
                continue
            # A moved flight was moved for a reason on its filed route
            assert f["conflict_paths_4d"], (scenario_id, f["callsign"])
            orig_t = [p[3] for p in f["original_path_4d"]]
            for seg in f["conflict_paths_4d"]:
                assert len(seg) >= 2
                ts = [p[3] for p in seg]
                assert ts == sorted(ts)
                assert min(orig_t) <= ts[0] and ts[-1] <= max(orig_t)
