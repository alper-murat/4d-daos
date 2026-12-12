from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass
from pathlib import Path

import httpx

from .models import AscentPath, LaunchSite, MapViewConfig, ScenarioSummary, WindLayer


# Standard pressure level -> approximate geopotential altitude (m)
PRESSURE_ALTITUDES_M: list[tuple[str, float]] = [
    ("1000hPa", 110.0),
    ("850hPa", 1457.0),
    ("700hPa", 3012.0),
    ("500hPa", 5574.0),
    ("300hPa", 9164.0),
    ("250hPa", 10363.0),
    ("200hPa", 11784.0),
    ("100hPa", 16180.0),
    ("50hPa", 20576.0),
    ("10hPa", 30900.0),
]


@dataclass(frozen=True)
class FlightSeed:
    callsign: str
    airline: str
    aircraft_type: str
    origin: str
    destination: str
    orig_lat: float
    orig_lon: float
    dest_lat: float
    dest_lon: float
    cruise_fl: int
    start_min: float
    speed_km_min: float
    is_widebody: bool


@dataclass(frozen=True)
class ScenarioDefinition:
    summary: ScenarioSummary
    cached_wind: list[WindLayer]
    flights: list[FlightSeed]
    # Fraction of each fragment mass class (heavy, medium, light, ultra-light) that survives
    # to reach airspace. Launch breakups at ~2 km/s: all of it. An orbital reentry at
    # ~7.4 km/s melts most light structure first (illustrative values, not a demise model).
    survival_by_class: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0)
    # Where cached_wind comes from, reported as the wind source when live winds are off
    wind_label: str = "builtin-wind-profile"


# A reentry prediction made L minutes ahead is typically good to about +/-20% of L
# (the usual rule of thumb for decaying objects), so the window shrinks as reentry nears.
REENTRY_WINDOW_FRACTION = 0.2


def reentry_half_width_min(lead_min: float) -> float:
    return round(REENTRY_WINDOW_FRACTION * max(0.0, lead_min), 3)


def _uv_from_speed_dir_from(speed_ms: float, dir_from_deg: float) -> tuple[float, float]:
    """Meteorological wind direction is 'coming FROM'; convert to blowing-toward (u_east, v_north)."""
    rad = math.radians(dir_from_deg)
    u = -speed_ms * math.sin(rad)
    v = -speed_ms * math.cos(rad)
    return (round(u, 3), round(v, 3))


# Archived upper winds for the built-in scenarios (scripts/fetch_scenario_winds.py): NOAA GFS
# 0.25 deg at the date and place of the real event each scenario is set on
SCENARIO_WINDS_PATH = Path(__file__).resolve().parent.parent / "data" / "scenario_winds.json"
_SCENARIO_WINDS: dict = json.loads(SCENARIO_WINDS_PATH.read_text())["scenarios"]


def _archived_wind(scenario_id: str) -> dict:
    """cached_wind and wind_label for a built-in scenario, from its archived profile."""
    entry = _SCENARIO_WINDS[scenario_id]
    raw = [(alt_m, speed, dir_from) for _lvl, alt_m, speed, dir_from in entry["layers"]]
    return {"cached_wind": _make_wind_layers(raw), "wind_label": entry["label"]}


def _make_wind_layers(raw: list[tuple[float, float, float]]) -> list[WindLayer]:
    layers: list[WindLayer] = []
    for alt_m, speed_ms, dir_from_deg in raw:
        u, v = _uv_from_speed_dir_from(speed_ms, dir_from_deg)
        layers.append(
            WindLayer(
                alt_m=alt_m,
                u_ms=u,
                v_ms=v,
                speed_kt=round(speed_ms * 1.94384, 1),
                dir_deg=round(dir_from_deg % 360.0, 1),
            )
        )
    return layers


# Airport coordinates (lat, lon)
AIRPORTS: dict[str, tuple[float, float]] = {
    # North America & Caribbean
    "MIA": (25.7959, -80.2870),
    "FLL": (26.0726, -80.1527),
    "JFK": (40.6413, -73.7781),
    "EWR": (40.6895, -74.1745),
    "ATL": (33.6407, -84.4277),
    "CLT": (35.2140, -80.9431),
    "ORD": (41.9742, -87.9073),
    "MCO": (28.4312, -81.3081),
    "SJU": (18.4394, -66.0018),
    "PUJ": (18.5674, -68.3634),
    "SDQ": (18.4297, -69.6689),
    "NAS": (25.0390, -77.4662),
    "PLS": (21.7736, -72.2659),
    "MBJ": (18.5037, -77.9134),
    "SXM": (18.0410, -63.1089),
    "AUA": (12.5014, -70.0152),
    "BGI": (13.0746, -59.4925),
    "STT": (18.3373, -64.9734),
    "STI": (19.4061, -70.6047),
    "POP": (19.7579, -70.5700),
    "CUN": (21.0365, -86.8771),
    "HAV": (22.9892, -82.4091),
    "BOS": (42.3656, -71.0096),
    "DCA": (38.8512, -77.0402),
    # Europe / Iberia
    "MAD": (40.4983, -3.5676),
    "BCN": (41.2974, 2.0833),
    "LIS": (38.7742, -9.1342),
    "PMI": (39.5517, 2.7388),
    "AGP": (36.6749, -4.4991),
    "VLC": (39.4893, -0.4816),
    "SVQ": (37.4180, -5.8931),
    "BIO": (43.3011, -2.9106),
    "LHR": (51.4700, -0.4543),
    "CDG": (49.0097, 2.5479),
    "ORY": (48.7262, 2.3652),
    "FRA": (50.0379, 8.5622),
    "AMS": (52.3105, 4.7683),
    "FCO": (41.8003, 12.2389),
    "MUC": (48.3537, 11.7750),
    "ZRH": (47.4582, 8.5555),
    "DUB": (53.4264, -6.2499),
    "MXP": (45.6301, 8.7255),
    "GVA": (46.2381, 6.1090),
    "BRU": (50.9010, 4.4844),
}


def _build_flights_from_specs(
    specs: list[tuple[str, str, str, str, str, int, float, bool]]
) -> list[FlightSeed]:
    flights: list[FlightSeed] = []
    for callsign, airline, ac_type, orig, dest, fl, start_min, wide in specs:
        olat, olon = AIRPORTS[orig]
        dlat, dlon = AIRPORTS[dest]
        # Typical jet cruise speeds ~ 14.0 - 15.2 km/min (840 - 910 km/h)
        speed_km_min = 14.9 if wide else 14.2
        flights.append(
            FlightSeed(
                callsign=callsign,
                airline=airline,
                aircraft_type=ac_type,
                origin=orig,
                destination=dest,
                orig_lat=olat,
                orig_lon=olon,
                dest_lat=dlat,
                dest_lon=dlon,
                cruise_fl=fl,
                start_min=start_min,
                speed_km_min=speed_km_min,
                is_widebody=wide,
            )
        )
    return flights


# ---------------------------------------------------------------------------
# Scenario 1: Caribbean Corridor · Starship-Class Breakup
# ---------------------------------------------------------------------------
_CARIBBEAN_FLIGHT_SPECS: list[tuple[str, str, str, str, str, int, float, bool]] = [
    ("AAL1042", "American Airlines", "B738", "MIA", "SJU", 350, -8.0, False),
    ("AAL2381", "American Airlines", "A321", "MIA", "PUJ", 330, -4.0, False),
    ("AAL915", "American Airlines", "B38M", "MIA", "SDQ", 310, 2.0, False),
    ("AAL1480", "American Airlines", "B772", "MIA", "SXM", 370, 5.0, True),
    ("AAL2104", "American Airlines", "A321", "CLT", "SJU", 370, -10.0, False),
    ("AAL1792", "American Airlines", "B738", "CLT", "PUJ", 350, -3.0, False),
    ("AAL684", "American Airlines", "B738", "CLT", "AUA", 360, 4.0, False),
    ("AAL1511", "American Airlines", "A321", "PHL" if False else "EWR", "SJU", 360, -14.0, False),
    ("JBU1603", "JetBlue", "A321", "JFK", "SJU", 370, -16.0, False),
    ("JBU1205", "JetBlue", "A320", "JFK", "STI", 350, -11.0, False),
    ("JBU1809", "JetBlue", "A321", "JFK", "SDQ", 380, -6.0, False),
    ("JBU2501", "JetBlue", "A321", "JFK", "PUJ", 360, -1.0, False),
    ("JBU837", "JetBlue", "A320", "FLL", "SJU", 330, 0.0, False),
    ("JBU1433", "JetBlue", "A320", "FLL", "SDQ", 310, 6.0, False),
    ("JBU1957", "JetBlue", "A320", "FLL", "PUJ", 290, 11.0, False),
    ("JBU655", "JetBlue", "A320", "MCO", "SJU", 350, 3.0, False),
    ("JBU1129", "JetBlue", "A320", "MCO", "SDQ", 340, 9.0, False),
    ("JBU419", "JetBlue", "A321", "EWR", "SXM", 380, -12.0, False),
    ("DAL1824", "Delta Air Lines", "B739", "ATL", "SJU", 370, -9.0, False),
    ("DAL1940", "Delta Air Lines", "A321", "ATL", "PUJ", 350, -2.0, False),
    ("DAL1761", "Delta Air Lines", "B739", "ATL", "SDQ", 360, 4.0, False),
    ("DAL1905", "Delta Air Lines", "B752", "ATL", "SXM", 380, 7.0, False),
    ("DAL1852", "Delta Air Lines", "B738", "ATL", "PLS", 330, -5.0, False),
    ("DAL1973", "Delta Air Lines", "B738", "JFK", "PLS", 360, -13.0, False),
    ("DAL1891", "Delta Air Lines", "A321", "JFK", "STI", 350, -3.0, False),
    ("UAL1420", "United Airlines", "B39M", "EWR", "SJU", 370, -15.0, False),
    ("UAL1588", "United Airlines", "B739", "EWR", "PUJ", 350, -7.0, False),
    ("UAL1633", "United Airlines", "B738", "EWR", "POP", 340, 2.0, False),
    ("UAL1204", "United Airlines", "B38M", "ORD", "SJU", 380, -18.0, False),
    ("UAL1475", "United Airlines", "B739", "ORD", "PUJ", 360, -8.0, False),
    ("SWA2418", "Southwest", "B738", "MCO", "SJU", 370, -1.0, False),
    ("SWA1892", "Southwest", "B38M", "FLL", "PUJ", 350, 12.0, False),
    ("SWA3104", "Southwest", "B737", "FLL", "PLS", 290, 15.0, False),
    ("NKS914", "Spirit", "A320", "FLL", "SJU", 350, 8.0, False),
    ("NKS1422", "Spirit", "A321", "FLL", "SDQ", 330, 14.0, False),
    ("NKS608", "Spirit", "A320", "MCO", "STI", 340, 10.0, False),
    ("AAL1150", "American Airlines", "B738", "SJU", "MIA", 340, -6.0, False),
    ("AAL2490", "American Airlines", "A321", "PUJ", "MIA", 360, 1.0, False),
    ("AAL1337", "American Airlines", "B738", "SDQ", "MIA", 320, 7.0, False),
    ("AAL982", "American Airlines", "B772", "SXM", "MIA", 380, -4.0, True),
    ("JBU1704", "JetBlue", "A321", "SJU", "JFK", 360, -10.0, False),
    ("JBU1308", "JetBlue", "A320", "SDQ", "JFK", 340, -2.0, False),
    ("JBU2604", "JetBlue", "A321", "PUJ", "EWR", 380, 3.0, False),
    ("JBU940", "JetBlue", "A320", "STI", "JFK", 360, 9.0, False),
    ("DAL1811", "Delta Air Lines", "B739", "SJU", "ATL", 360, -7.0, False),
    ("DAL1955", "Delta Air Lines", "A321", "PUJ", "ATL", 340, 2.0, False),
    ("DAL1790", "Delta Air Lines", "B738", "PLS", "ATL", 320, 11.0, False),
    ("UAL1421", "United Airlines", "B39M", "SJU", "EWR", 380, -11.0, False),
    ("UAL1591", "United Airlines", "B739", "PUJ", "ORD", 360, -5.0, False),
    ("BAW2156", "British Airways", "B772", "PLS", "AUA", 310, 5.0, True),
    ("BHS221", "Bahamasair", "B737", "NAS", "PLS", 260, 14.0, False),
    ("BHS408", "Bahamasair", "B737", "NAS", "SJU", 310, 6.0, False),
    ("AAL2801", "American Airlines", "B738", "MIA", "PLS", 310, 16.0, False),
    ("AAL2844", "American Airlines", "B738", "MIA", "STT", 350, 18.0, False),
    ("JBU2214", "JetBlue", "A320", "FLL", "STT", 330, 19.0, False),
    ("DAL1602", "Delta Air Lines", "A321", "ATL", "STT", 370, 13.0, False),
    ("UAL1980", "United Airlines", "B738", "EWR", "STT", 360, -9.0, False),
    ("AAL1902", "American Airlines", "B789", "MIA", "BGI", 390, -3.0, True),
    ("JBU1044", "JetBlue", "A321", "JFK", "BGI", 370, -14.0, False),
    ("AAL2012", "American Airlines", "B738", "MIA", "POP", 310, 20.0, False),
    ("AAL2035", "American Airlines", "A321", "CLT", "SDQ", 350, 15.0, False),
    ("JBU1509", "JetBlue", "A320", "MCO", "PUJ", 330, 21.0, False),
    ("DAL1540", "Delta Air Lines", "B739", "JFK", "SXM", 370, -6.0, False),
    ("UAL1118", "United Airlines", "B39M", "EWR", "SDQ", 350, 8.0, False),
    ("AAL1655", "American Airlines", "A321", "SJU", "CLT", 360, 4.0, False),
    ("AAL1701", "American Airlines", "B738", "SDQ", "CLT", 340, 12.0, False),
    ("JBU1880", "JetBlue", "A320", "SJU", "FLL", 320, 17.0, False),
    ("JBU1992", "JetBlue", "A321", "PUJ", "FLL", 340, 22.0, False),
    ("DAL1410", "Delta Air Lines", "B738", "STT", "ATL", 360, -1.0, False),
    ("AAL1288", "American Airlines", "B738", "MIA", "NAS", 270, 10.0, False),
    ("AAL1290", "American Airlines", "B738", "MIA", "MBJ", 320, 5.0, False),
    ("JBU781", "JetBlue", "A320", "JFK", "MBJ", 370, -8.0, False),
    ("DAL1872", "Delta Air Lines", "B739", "ATL", "MBJ", 350, 3.0, False),
    ("SWA1205", "Southwest", "B738", "MCO", "MBJ", 340, 14.0, False),
    ("AAL1103", "American Airlines", "B738", "MIA", "AUA", 360, 7.0, False),
    ("JBU1058", "JetBlue", "A321", "JFK", "AUA", 380, -11.0, False),
    ("DAL1712", "Delta Air Lines", "B752", "ATL", "AUA", 370, 1.0, False),
    ("AAL2550", "American Airlines", "B738", "MIA", "CUN", 320, 12.0, False),
    ("UAL1033", "United Airlines", "B739", "ORD", "CUN", 360, -4.0, False),
    ("AAL1440", "American Airlines", "A321", "CLT", "NAS", 300, 9.0, False),
    ("JBU1640", "JetBlue", "A320", "FLL", "NAS", 260, 18.0, False),
    ("AAL2770", "American Airlines", "B738", "MIA", "STI", 330, 24.0, False),
    ("JBU2402", "JetBlue", "A321", "SJU", "MCO", 350, 20.0, False),
    ("DAL1922", "Delta Air Lines", "A321", "SDQ", "ATL", 370, 16.0, False),
    ("UAL1744", "United Airlines", "B38M", "SXM", "EWR", 370, -5.0, False),
    ("AAL2188", "American Airlines", "B772", "MIA", "PUJ", 390, 25.0, True),
    ("JBU2710", "JetBlue", "A321", "EWR", "SJU", 390, 22.0, False),
    ("DAL1995", "Delta Air Lines", "B739", "ATL", "SJU", 410, 19.0, False),
    ("AAL1829", "American Airlines", "B38M", "CLT", "PLS", 350, 23.0, False),
    ("SWA2901", "Southwest", "B738", "FLL", "SJU", 370, 26.0, False),
]


# ---------------------------------------------------------------------------
# Scenario 2: Iberian Peninsula · Uncontrolled Upper-Stage Reentry
# ---------------------------------------------------------------------------
_IBERIAN_FLIGHT_SPECS: list[tuple[str, str, str, str, str, int, float, bool]] = [
    ("IBE3162", "Iberia", "A321", "MAD", "LHR", 360, -4.0, False),
    ("IBE3404", "Iberia", "A320", "MAD", "CDG", 350, 1.0, False),
    ("IBE3126", "Iberia", "A321", "MAD", "FRA", 370, 5.0, False),
    ("IBE3252", "Iberia", "A320", "MAD", "AMS", 360, -8.0, False),
    ("IBE3232", "Iberia", "A320", "MAD", "FCO", 350, 3.0, False),
    ("IBE3192", "Iberia", "A320", "MAD", "MUC", 370, 9.0, False),
    ("IBE3472", "Iberia", "A320", "MAD", "ZRH", 360, -2.0, False),
    ("IBE3266", "Iberia", "A320", "MAD", "MXP", 350, 12.0, False),
    ("IBE3414", "Iberia", "A320", "MAD", "GVA", 340, 16.0, False),
    ("IBE3204", "Iberia", "A320", "MAD", "BRU", 360, 7.0, False),
    ("IBE0424", "Iberia", "A321", "MAD", "BCN", 280, 10.0, False),
    ("IBE0430", "Iberia", "A320", "MAD", "BCN", 300, 22.0, False),
    ("IBE0412", "Iberia", "A320", "MAD", "PMI", 320, 4.0, False),
    ("VLG1004", "Vueling", "A320", "BCN", "MAD", 290, 6.0, False),
    ("VLG7822", "Vueling", "A321", "BCN", "LHR", 360, -5.0, False),
    ("VLG8002", "Vueling", "A320", "BCN", "CDG", 350, 2.0, False),
    ("VLG8304", "Vueling", "A320", "BCN", "AMS", 370, 11.0, False),
    ("VLG6106", "Vueling", "A320", "BCN", "FCO", 330, 8.0, False),
    ("VLG1812", "Vueling", "A320", "BCN", "FRA", 360, -1.0, False),
    ("VLG6244", "Vueling", "A320", "BCN", "ZRH", 350, 14.0, False),
    ("VLG7408", "Vueling", "A320", "BCN", "LIS", 340, 0.0, False),
    ("VLG3910", "Vueling", "A321", "PMI", "LHR", 370, -6.0, False),
    ("VLG3814", "Vueling", "A320", "PMI", "CDG", 350, 5.0, False),
    ("VLG3412", "Vueling", "A320", "PMI", "FRA", 360, 12.0, False),
    ("VLG3120", "Vueling", "A320", "PMI", "AMS", 380, 18.0, False),
    ("RYR2041", "Ryanair", "B738", "PMI", "DUB", 360, -3.0, False),
    ("RYR4108", "Ryanair", "B38M", "BCN", "DUB", 370, 4.0, False),
    ("RYR5210", "Ryanair", "B738", "AGP", "LHR", 370, -9.0, False),
    ("RYR5802", "Ryanair", "B738", "AGP", "CDG", 360, -4.0, False),
    ("RYR6124", "Ryanair", "B38M", "AGP", "FRA", 380, 6.0, False),
    ("RYR6402", "Ryanair", "B738", "AGP", "AMS", 370, 10.0, False),
    ("RYR7190", "Ryanair", "B738", "AGP", "BRU", 350, 15.0, False),
    ("RYR8012", "Ryanair", "B738", "VLC", "LHR", 360, 1.0, False),
    ("RYR8344", "Ryanair", "B738", "VLC", "CDG", 340, 9.0, False),
    ("RYR8520", "Ryanair", "B38M", "VLC", "FCO", 350, 13.0, False),
    ("RYR8712", "Ryanair", "B738", "VLC", "MXP", 330, 19.0, False),
    ("TAP1014", "TAP Air Portugal", "A321", "LIS", "BCN", 350, -5.0, False),
    ("TAP1042", "TAP Air Portugal", "A320", "LIS", "FCO", 370, -10.0, False),
    ("TAP924", "TAP Air Portugal", "A320", "LIS", "ZRH", 380, -3.0, False),
    ("TAP534", "TAP Air Portugal", "A321", "LIS", "FRA", 370, -7.0, False),
    ("TAP552", "TAP Air Portugal", "A320", "LIS", "MUC", 380, 2.0, False),
    ("TAP816", "TAP Air Portugal", "A320", "LIS", "MXP", 360, 8.0, False),
    ("BAW457", "British Airways", "A320", "LHR", "MAD", 370, -12.0, False),
    ("BAW479", "British Airways", "A321", "LHR", "BCN", 360, -8.0, False),
    ("BAW451", "British Airways", "A320", "LHR", "PMI", 350, -2.0, False),
    ("BAW453", "British Airways", "B772", "LHR", "AGP", 390, 4.0, True),
    ("AFR1300", "Air France", "A320", "CDG", "MAD", 360, -9.0, False),
    ("AFR1148", "Air France", "A321", "CDG", "BCN", 340, -1.0, False),
    ("AFR1092", "Air France", "A320", "CDG", "AGP", 370, 5.0, False),
    ("AFR1218", "Air France", "A320", "ORY", "PMI", 350, 11.0, False),
    ("DLH1112", "Lufthansa", "A321", "FRA", "MAD", 370, -11.0, False),
    ("DLH1126", "Lufthansa", "A320", "FRA", "BCN", 350, -4.0, False),
    ("DLH1150", "Lufthansa", "A321", "FRA", "PMI", 360, 3.0, False),
    ("DLH1804", "Lufthansa", "A320", "MUC", "MAD", 380, -6.0, False),
    ("DLH1812", "Lufthansa", "A320", "MUC", "BCN", 350, 7.0, False),
    ("KLM1701", "KLM", "B738", "AMS", "MAD", 370, -10.0, False),
    ("KLM1669", "KLM", "B739", "AMS", "BCN", 350, 0.0, False),
    ("KLM1679", "KLM", "B738", "AMS", "VLC", 360, 9.0, False),
    ("SWR2026", "SWISS", "A320", "ZRH", "MAD", 370, -5.0, False),
    ("SWR1954", "SWISS", "A321", "ZRH", "BCN", 340, 4.0, False),
    ("SWR2152", "SWISS", "A320", "ZRH", "PMI", 350, 12.0, False),
    ("ITY060", "ITA Airways", "A320", "FCO", "MAD", 360, -7.0, False),
    ("ITY076", "ITA Airways", "A320", "FCO", "BCN", 340, 2.0, False),
    ("ITY084", "ITA Airways", "A321", "FCO", "LIS", 380, -3.0, False),
    ("EZY8015", "easyJet", "A320", "LHR", "VLC", 370, 6.0, False),
    ("EZY2045", "easyJet", "A320", "CDG", "LIS", 360, 10.0, False),
    ("EZY4712", "easyJet", "A320", "GVA", "AGP", 370, 14.0, False),
    ("AEA1015", "Air Europa", "B789", "MAD", "FCO", 390, 15.0, True),
    ("AEA2104", "Air Europa", "B738", "MAD", "PMI", 310, 18.0, False),
    ("AEA1042", "Air Europa", "B738", "MAD", "ORY", 350, 20.0, False),
    ("IBE3620", "Iberia", "A320", "SVQ", "BCN", 320, 3.0, False),
    ("VLG2210", "Vueling", "A320", "SVQ", "CDG", 360, 8.0, False),
    ("VLG2418", "Vueling", "A320", "SVQ", "FCO", 370, 13.0, False),
    ("IBE3712", "Iberia", "A320", "BIO", "PMI", 330, 5.0, False),
    ("VLG1432", "Vueling", "A320", "BIO", "FCO", 350, 11.0, False),
    ("RYR9022", "Ryanair", "B738", "BIO", "MUC", 360, 17.0, False),
    ("BEL2511", "Brussels Airlines", "A320", "BRU", "BCN", 350, -2.0, False),
    ("BEL2525", "Brussels Airlines", "A320", "BRU", "AGP", 370, 7.0, False),
    ("EIN582", "Aer Lingus", "A320", "DUB", "BCN", 360, 1.0, False),
    ("EIN594", "Aer Lingus", "A321", "DUB", "PMI", 380, 9.0, False),
    ("DLH1142", "Lufthansa", "B789", "FRA", "LIS", 400, -4.0, True),
    ("AFR1624", "Air France", "A321", "CDG", "VLC", 350, 16.0, False),
    ("SWR2054", "SWISS", "A320", "GVA", "BCN", 330, 21.0, False),
    ("IBE3318", "Iberia", "A320", "VLC", "MXP", 340, 23.0, False),
    ("VLG7910", "Vueling", "A321", "BCN", "LHR", 380, 24.0, False),
]


# ---------------------------------------------------------------------------
# Scenario 3: Cape Canaveral Eastern Range · Ascent Abort Benchmark
# ---------------------------------------------------------------------------
_CAPE_FLIGHT_SPECS: list[tuple[str, str, str, str, str, int, float, bool]] = [
    ("JBU102", "JetBlue", "A321", "JFK", "MIA", 360, -14.0, False),
    ("AAL1357", "American Airlines", "B738", "JFK", "MIA", 340, -6.0, False),
    ("DAL418", "Delta Air Lines", "B752", "JFK", "MIA", 380, 3.0, False),
    ("UAL1420", "United Airlines", "B739", "EWR", "MIA", 350, -12.0, False),
    ("UAL2118", "United Airlines", "A321", "EWR", "MIA", 370, 6.0, False),
    ("JBU309", "JetBlue", "A321", "BOS", "MIA", 360, -16.0, False),
    ("AAL2419", "American Airlines", "B738", "BOS", "MIA", 340, -4.0, False),
    ("AAL1988", "American Airlines", "A319", "DCA", "MIA", 350, -9.0, False),
    ("JBU501", "JetBlue", "A320", "JFK", "FLL", 340, -11.0, False),
    ("DAL912", "Delta Air Lines", "A321", "JFK", "FLL", 360, -1.0, False),
    ("UAL1744", "United Airlines", "B38M", "EWR", "FLL", 350, -8.0, False),
    ("JBU669", "JetBlue", "A321", "BOS", "FLL", 380, -13.0, False),
    ("JBU184", "JetBlue", "A320", "JFK", "MCO", 340, -7.0, False),
    ("DAL1108", "Delta Air Lines", "B739", "BOS", "MCO", 360, -10.0, False),
    ("UAL1992", "United Airlines", "B752", "ORD", "SJU", 370, -12.0, False),
    ("DAL1854", "Delta Air Lines", "B753", "ATL", "SJU", 350, -5.0, False),
    ("AAL1621", "American Airlines", "A321", "CLT", "SJU", 370, -3.0, False),
    ("JBU1203", "JetBlue", "A321", "JFK", "SJU", 360, -9.0, False),
    ("UAL1650", "United Airlines", "B739", "EWR", "SJU", 380, 2.0, False),
    ("JBU415", "JetBlue", "A320", "JFK", "NAS", 350, -8.0, False),
    ("UAL1038", "United Airlines", "B738", "EWR", "NAS", 370, 0.0, False),
    ("JBU789", "JetBlue", "A320", "BOS", "NAS", 360, -11.0, False),
    ("AAL1792", "American Airlines", "A320", "CLT", "NAS", 330, 4.0, False),
    ("DAL1942", "Delta Air Lines", "B739", "ATL", "NAS", 350, 7.0, False),
    ("JBU831", "JetBlue", "A321", "JFK", "PLS", 370, -6.0, False),
    ("AAL202", "American Airlines", "B772", "MIA", "JFK", 370, -2.0, True),
    ("DAL322", "Delta Air Lines", "B752", "MIA", "JFK", 350, 5.0, False),
    ("JBU204", "JetBlue", "A321", "MIA", "BOS", 360, 1.0, False),
    ("AAL2155", "American Airlines", "B738", "MIA", "DCA", 330, 8.0, False),
    ("UAL1580", "United Airlines", "B739", "MIA", "EWR", 370, 10.0, False),
    ("JBU402", "JetBlue", "A321", "FLL", "JFK", 350, -3.0, False),
    ("JBU570", "JetBlue", "A320", "FLL", "BOS", 370, 4.0, False),
    ("DAL688", "Delta Air Lines", "B739", "FLL", "JFK", 390, 12.0, False),
    ("BAW206", "British Airways", "B77W", "MIA", "LHR", 370, 0.0, True),
    ("BAW2036", "British Airways", "B772", "MCO", "LHR", 390, -5.0, True),
    ("AFR095", "Air France", "B77W", "MIA", "CDG", 360, 6.0, True),
    ("VIR076", "Virgin Atlantic", "A35K", "MCO", "LHR", 380, 9.0, True),
    ("JBU1604", "JetBlue", "A321", "SJU", "JFK", 380, -4.0, False),
    ("JBU1762", "JetBlue", "A320", "SJU", "BOS", 360, 11.0, False),
    ("AAL1518", "American Airlines", "A321", "SJU", "CLT", 350, 14.0, False),
    ("DAL1920", "Delta Air Lines", "B752", "SJU", "ATL", 370, 16.0, False),
    ("JBU740", "JetBlue", "A320", "NAS", "JFK", 360, 3.0, False),
    ("JBU1492", "JetBlue", "A320", "NAS", "BOS", 340, 13.0, False),
    ("AAL1180", "American Airlines", "B738", "MCO", "SJU", 350, 1.0, False),
    ("SWA2410", "Southwest", "B38M", "MCO", "SJU", 370, 15.0, False),
    ("DAL1502", "Delta Air Lines", "B739", "ATL", "MCO", 310, 18.0, False),
    ("AAL1890", "American Airlines", "A321", "CLT", "MCO", 330, 19.0, False),
    ("UAL2210", "United Airlines", "B739", "ORD", "MIA", 370, 17.0, False),
    ("AAL2540", "American Airlines", "B738", "ORD", "FLL", 390, 20.0, False),
    ("SWA1812", "Southwest", "B738", "BOS", "MCO", 350, 21.0, False),
    ("JBU906", "JetBlue", "A321", "MCO", "JFK", 350, 22.0, False),
    ("DAL814", "Delta Air Lines", "A321", "MIA", "BOS", 380, 23.0, False),
    ("AAL2710", "American Airlines", "B738", "JFK", "MIA", 330, 25.0, False),
    ("UAL1198", "United Airlines", "B38M", "EWR", "MIA", 360, 26.0, False),
    ("DAL512", "Delta Air Lines", "A321", "JFK", "MIA", 370, 12.0, False),
    ("JBU1104", "JetBlue", "A321", "BOS", "FLL", 350, 9.0, False),
    ("AAL108", "American Airlines", "B77W", "MIA", "LHR", 380, 14.0, True),
    ("VIR006", "Virgin Atlantic", "B789", "MIA", "LHR", 390, 19.0, True),
    ("JBU1002", "JetBlue", "A321", "JFK", "MIA", 350, 8.0, False),
    ("AAL1750", "American Airlines", "B738", "EWR", "FLL", 360, 11.0, False),
    ("DAL1422", "Delta Air Lines", "A321", "BOS", "MIA", 380, 15.0, False),
    ("UAL1810", "United Airlines", "B739", "EWR", "NAS", 350, 13.0, False),
    ("JBU1314", "JetBlue", "A320", "JFK", "NAS", 340, 18.0, False),
    ("BAW2038", "British Airways", "B772", "MCO", "LHR", 370, 12.0, True),
]


SCENARIOS: dict[str, ScenarioDefinition] = {
    "caribbean_breakup": ScenarioDefinition(
        summary=ScenarioSummary(
            scenario_id="caribbean_breakup",
            name="Caribbean Corridor · Starship-Class Breakup",
            subtitle="Suborbital booster breakup over Turks & Caicos / Bahamas airways",
            fir_codes="KZMA (Miami) / TJZS (San Juan) / MUFH",
            breakup_lat=22.45,
            breakup_lon=-73.80,
            default_breakup_alt_km=68.0,
            heading_deg=108.0,
            initial_speed_ms=1850.0,
            initial_vz_ms=-240.0,
            map_view=MapViewConfig(
                latitude=21.7,
                longitude=-71.5,
                zoom=5.7,
                pitch=48.0,
                bearing=10.0,
            ),
        ),
        **_archived_wind("caribbean_breakup"),
        flights=_build_flights_from_specs(_CARIBBEAN_FLIGHT_SPECS),
    ),
    # A replay of Starship Flight 7 (16 January 2025). Telemetry was lost at T+8:26 at 146 km
    # and 21,317 km/h, near the top of the climb; the flight termination system fired at
    # T+11:23. Coasting the telemetry state those 177 s under this model's gravity (with the
    # curvature term) gives the state at the breakup: 76.8 km, 5,921 m/s, descending at 7.5
    # deg. The heading is the great circle from Starbase through the Turks and Caicos, over
    # which the ship was lost. Where along that track it broke up is not public: it is set
    # so that the debris comes down on the Caicos Banks, where it was found. Fragments at
    # 5.9 km/s heat like a reentry's, so the reentry survival table applies to the breakup
    # model's size classes (over 1 kg, 0.1-1 kg, 10-100 g, under 10 g).
    "starship_flight7": ScenarioDefinition(
        summary=ScenarioSummary(
            scenario_id="starship_flight7",
            name="Starship Flight 7 · Replay",
            subtitle="16 Jan 2025, 22:48 UTC: Ship 33 breaks up over the southern Bahamas, from its public telemetry, in that hour's winds",
            fir_codes="KZMA (Miami) / TJZS (San Juan) / MUFH",
            breakup_lat=22.015,
            breakup_lon=-73.742,
            default_breakup_alt_km=76.8,
            heading_deg=105.5,
            initial_speed_ms=5921.0,
            initial_vz_ms=-780.0,
            launch_site=LaunchSite(name="Starbase", lat=25.997, lon=-97.157),
            map_view=MapViewConfig(
                latitude=21.6,
                longitude=-72.4,
                zoom=6.1,
                pitch=48.0,
                bearing=10.0,
            ),
        ),
        **_archived_wind("starship_flight7"),
        flights=_build_flights_from_specs(_CARIBBEAN_FLIGHT_SPECS),
        survival_by_class=(0.9, 0.5, 0.15, 0.0),
    ),
    # A replay of Starship Flight 8 (6 March 2025). Four of the ship's six engines shut down
    # from T+8:04; the webcast telemetry tops out at 146 km and last reads 133 km and
    # 20,378 km/h at T+9:30, when contact was lost; the flight termination system fired at
    # T+9:35. From the 146 km apogee to 133 km the ship fell 13 km under this model's gravity
    # (with the curvature term), so it was descending at 357 m/s; coasting the 5 s to the
    # termination gives the breakup: 131.1 km, 5,649 m/s, descending at 3.9 deg. The track is
    # Flight 7's, the great circle from Starbase through the Turks and Caicos. Where along it
    # the ship broke up is not public: it is set so that the debris comes down nearest Ragged
    # Island, where it was recovered. That puts the breakup over the Florida Straits.
    "starship_flight8": ScenarioDefinition(
        summary=ScenarioSummary(
            scenario_id="starship_flight8",
            name="Starship Flight 8 · Replay",
            subtitle="6 Mar 2025, 23:40 UTC: Starship's upper stage breaks up at 131 km over the Florida Straits, from its public telemetry, in that hour's winds",
            fir_codes="KZMA (Miami) / MUFH (Havana) / MYNN (Nassau)",
            breakup_lat=23.988,
            breakup_lon=-82.174,
            default_breakup_alt_km=131.1,
            heading_deg=101.5,
            initial_speed_ms=5649.0,
            initial_vz_ms=-382.0,
            launch_site=LaunchSite(name="Starbase", lat=25.997, lon=-97.157),
            map_view=MapViewConfig(
                latitude=22.9,
                longitude=-77.4,
                zoom=5.3,
                pitch=48.0,
                bearing=10.0,
            ),
        ),
        **_archived_wind("starship_flight8"),
        flights=_build_flights_from_specs(_CARIBBEAN_FLIGHT_SPECS),
        survival_by_class=(0.9, 0.5, 0.15, 0.0),
    ),
    "iberian_reentry": ScenarioDefinition(
        summary=ScenarioSummary(
            scenario_id="iberian_reentry",
            name="Iberian Peninsula · Uncontrolled Reentry",
            subtitle="Spent upper stage decaying from orbit over Madrid–Barcelona–Balearic airways; reentry time known only to a window",
            fir_codes="LECM (Madrid) / LECB (Barcelona) / LFFF",
            breakup_lat=40.65,
            breakup_lon=-3.20,
            # Orbital decay: breakup near 78 km at ~7.4 km/s on a shallow (~1.2 deg) path
            default_breakup_alt_km=78.0,
            heading_deg=64.0,
            initial_speed_ms=7400.0,
            initial_vz_ms=-155.0,
            event_type="reentry",
            map_view=MapViewConfig(
                latitude=41.2,
                longitude=-0.8,
                zoom=5.8,
                pitch=48.0,
                bearing=-8.0,
            ),
        ),
        **_archived_wind("iberian_reentry"),
        flights=_build_flights_from_specs(_IBERIAN_FLIGHT_SPECS),
        survival_by_class=(0.9, 0.5, 0.15, 0.0),
    ),
    "cape_canaveral_abort": ScenarioDefinition(
        summary=ScenarioSummary(
            scenario_id="cape_canaveral_abort",
            name="Cape Canaveral Range · Ascent Abort",
            subtitle="Eastern Range range-safety termination across ZMA/ZJX Atlantic airways",
            fir_codes="KZMA (Miami) / KZJX (Jacksonville)",
            breakup_lat=28.50,
            breakup_lon=-79.85,
            default_breakup_alt_km=62.0,
            heading_deg=72.0,
            initial_speed_ms=1750.0,
            initial_vz_ms=-190.0,
            launch_site=LaunchSite(name="LC-39A", lat=28.6083, lon=-80.6041),
            map_view=MapViewConfig(
                latitude=28.3,
                longitude=-78.8,
                zoom=5.9,
                pitch=48.0,
                bearing=12.0,
            ),
        ),
        **_archived_wind("cape_canaveral_abort"),
        flights=_build_flights_from_specs(_CAPE_FLIGHT_SPECS),
    ),
}


def get_scenario(scenario_id: str) -> ScenarioDefinition:
    if scenario_id not in SCENARIOS:
        raise ValueError(f"Unknown scenario_id: {scenario_id}")
    return SCENARIOS[scenario_id]


def fetch_live_wind_profile(scenario_id: str) -> tuple[list[WindLayer], str]:
    """Fetch current pressure-level wind profile from Open-Meteo (free, no key) with cached fallback."""
    scenario = get_scenario(scenario_id)
    lat = scenario.summary.breakup_lat
    lon = scenario.summary.breakup_lon
    levels = [lvl for lvl, _ in PRESSURE_ALTITUDES_M]
    hourly_vars = ",".join(
        [f"wind_speed_{lvl}" for lvl in levels] + [f"wind_direction_{lvl}" for lvl in levels]
    )
    url = (
        f"https://api.open-meteo.com/v1/forecast"
        f"?latitude={lat:.3f}&longitude={lon:.3f}"
        f"&hourly={hourly_vars}&wind_speed_unit=ms&forecast_days=1"
    )
    try:
        with httpx.Client(timeout=4.0) as client:
            resp = client.get(url)
            resp.raise_for_status()
            payload = resp.json()
        hourly = payload.get("hourly", {})
        raw: list[tuple[float, float, float]] = []
        for lvl, alt_m in PRESSURE_ALTITUDES_M:
            spd_list = hourly.get(f"wind_speed_{lvl}", [])
            dir_list = hourly.get(f"wind_direction_{lvl}", [])
            spd = spd_list[0] if spd_list and spd_list[0] is not None else None
            wdir = dir_list[0] if dir_list and dir_list[0] is not None else None
            if spd is not None and wdir is not None:
                raw.append((alt_m, float(spd), float(wdir)))
        if len(raw) >= 6:
            return _make_wind_layers(raw), "open-meteo-live"
    except Exception:
        pass
    return list(scenario.cached_wind), scenario.wind_label


# Climb time when the scenario has no pad to start from: the climb starts up-track instead
ASCENT_DEFAULT_S = 140.0
# A pad further than this from the breakup is not drawn as the start of the climb
LAUNCH_SITE_MAX_KM = 600.0


def build_ascent(scenario: ScenarioDefinition, breakup_alt_km: float, n_pts: int = 72) -> AscentPath | None:
    """The climb from liftoff to the breakup, for launch anomalies (None for reentries).

    Illustrative, not a flown trajectory. Along the ground the vehicle follows a curve from
    the pad that ends on the breakup heading, its speed along it growing with the square of
    the time since liftoff to the breakup speed. Its height rises from the pad as a quartic
    (slow off the pad) that ends at the breakup altitude with the breakup's descent rate, so
    it crests just before the breakup. Without a pad the climb starts up-track, ASCENT_DEFAULT_S before.
    """
    s = scenario.summary
    if s.event_type != "launch_anomaly":
        return None
    km_per_deg_lat = (math.pi / 180.0) * 6371.0
    km_per_deg_lon = km_per_deg_lat * math.cos(math.radians(s.breakup_lat))
    heading = math.radians(s.heading_deg)
    hx, hy = math.sin(heading), math.cos(heading)
    vh0 = max(0.3, s.initial_speed_ms / 1000.0)  # km/s along the ground at breakup
    vz0 = s.initial_vz_ms / 1000.0
    z0 = breakup_alt_km

    # Local plane in km, breakup at the origin
    site = s.launch_site
    start: tuple[float, float] | None = None
    if site is not None:
        sx = (site.lon - s.breakup_lon) * km_per_deg_lon
        sy = (site.lat - s.breakup_lat) * km_per_deg_lat
        if 5.0 <= math.hypot(sx, sy) <= LAUNCH_SITE_MAX_KM:
            start = (sx, sy)
    if start is None:
        site = None
        back = vh0 * ASCENT_DEFAULT_S / 3.0
        start = (-hx * back, -hy * back)
    d0 = math.hypot(*start)
    k = d0 / 3.0
    # Cubic Bezier: leaves the pad toward the breakup, arrives on the breakup heading
    b0 = start
    b1 = (start[0] * (1.0 - k / d0), start[1] * (1.0 - k / d0))
    b2 = (-hx * k, -hy * k)
    m = 400
    curve: list[tuple[float, float]] = []
    for j in range(m + 1):
        t = j / m
        a = 1.0 - t
        curve.append(
            (
                a**3 * b0[0] + 3 * a * a * t * b1[0] + 3 * a * t * t * b2[0],
                a**3 * b0[1] + 3 * a * a * t * b1[1] + 3 * a * t * t * b2[1],
            )
        )
    cum = [0.0]
    for j in range(1, m + 1):
        cum.append(cum[-1] + math.hypot(curve[j][0] - curve[j - 1][0], curve[j][1] - curve[j - 1][1]))
    length = cum[-1]
    # Ground speed vh0*u^2 over u = 0..1 covers the curve in duration/3 * vh0
    duration = 3.0 * length / vh0
    # Height: z0 * f(u), f(0) = f'(0) = f''(0) = 0, f(1) = 1, f'(1) set by the breakup's descent rate
    m1 = max(-1.5, min(1.5, vz0 * duration / z0))

    pts: list[list[float]] = []
    j = 0
    for i in range(n_pts):
        u = i / (n_pts - 1)
        target = length * u**3
        while j < m - 1 and cum[j + 1] < target:
            j += 1
        seg = cum[j + 1] - cum[j]
        w = min(1.0, max(0.0, (target - cum[j]) / seg)) if seg > 0 else 0.0
        x = curve[j][0] + (curve[j + 1][0] - curve[j][0]) * w
        y = curve[j][1] + (curve[j + 1][1] - curve[j][1]) * w
        f = (m1 - 3.0) * u**4 + (4.0 - m1) * u**3
        fp = 4.0 * (m1 - 3.0) * u**3 + 3.0 * (4.0 - m1) * u * u
        vh = vh0 * u * u
        vz = z0 * fp / duration
        pts.append(
            [
                round(s.breakup_lon + x / km_per_deg_lon, 4),
                round(s.breakup_lat + y / km_per_deg_lat, 4),
                round(max(0.0, z0 * f) * 1000.0, 1),
                round(-duration * (1.0 - u), 2),
                round(math.hypot(vh, vz) * 1000.0, 1),
            ]
        )
    pts[-1][0] = round(s.breakup_lon, 4)
    pts[-1][1] = round(s.breakup_lat, 4)
    return AscentPath(
        launch_site=site.name if site is not None else None,
        duration_s=round(duration, 2),
        points=pts,
    )


def build_rocket_trajectory(
    scenario: ScenarioDefinition,
    breakup_alt_km: float,
) -> list[list[float]]:
    """The path to the breakup as [lon, lat, alt_m], ending at the breakup: the climb for a
    launch anomaly, the last 290 km of the descent for a reentry."""
    ascent = build_ascent(scenario, breakup_alt_km)
    if ascent is not None:
        return [p[:3] for p in ascent.points]

    s = scenario.summary
    cos_lat = math.cos(math.radians(s.breakup_lat))
    km_per_deg_lat = (math.pi / 180.0) * 6371.0
    km_per_deg_lon = km_per_deg_lat * cos_lat
    heading_rad = math.radians(s.heading_deg)
    ux = math.sin(heading_rad)
    uy = math.cos(heading_rad)
    span_km = 290.0
    pts: list[list[float]] = []
    n_pts = 24
    for i in range(n_pts):
        frac = i / (n_pts - 1)  # 0 (earliest) -> 1 (breakup)
        dist_back_km = (1.0 - frac) * span_km
        # Shallow atmospheric reentry descent from ~102 km down to breakup_alt_km
        alt_km = 102.0 + (breakup_alt_km - 102.0) * (frac ** 0.85)
        lon = s.breakup_lon - ux * dist_back_km / km_per_deg_lon
        lat = s.breakup_lat - uy * dist_back_km / km_per_deg_lat
        pts.append([round(lon, 4), round(lat, 4), round(alt_km * 1000.0, 1)])
    return pts


def fetch_live_opensky_flights(scenario_id: str) -> tuple[list[FlightSeed], str]:
    """Fetch live airborne ADS-B traffic from OpenSky Network with cached corridor fallback."""
    scenario = get_scenario(scenario_id)
    lat0 = scenario.summary.breakup_lat
    lon0 = scenario.summary.breakup_lon
    lamin, lamax = lat0 - 6.5, lat0 + 6.5
    lomin, lomax = lon0 - 8.5, lon0 + 8.5
    url = (
        f"https://opensky-network.org/api/states/all"
        f"?lamin={lamin:.2f}&lomin={lomin:.2f}&lamax={lamax:.2f}&lomax={lomax:.2f}"
    )

    cos_lat = math.cos(math.radians(lat0))
    km_per_deg_lat = (math.pi / 180.0) * 6371.0
    km_per_deg_lon = km_per_deg_lat * cos_lat

    try:
        with httpx.Client(timeout=4.0) as client:
            resp = client.get(url)
            resp.raise_for_status()
            payload = resp.json()
        states = payload.get("states") or []
        live_flights: list[FlightSeed] = []
        for st in states:
            if len(st) < 11:
                continue
            callsign = (st[1] or "").strip()
            lon = st[5]
            lat = st[6]
            alt_m = st[7] if st[7] is not None else st[13]
            on_ground = bool(st[8])
            vel_ms = st[9]
            track_deg = st[10]
            if (
                on_ground
                or not callsign
                or lon is None
                or lat is None
                or alt_m is None
                or vel_ms is None
                or track_deg is None
            ):
                continue
            if float(alt_m) < 3500.0 or float(vel_ms) < 110.0:
                continue

            spd_km_min = max(10.0, min(18.0, float(vel_ms) * 0.06))
            tr_rad = math.radians(float(track_deg))
            ux, uy = math.sin(tr_rad), math.cos(tr_rad)

            # Extrapolate -10 min back and +70 min forward along current track
            back_km = spd_km_min * 10.0
            fwd_km = spd_km_min * 70.0
            orig_lon = float(lon) - (ux * back_km) / km_per_deg_lon
            orig_lat = float(lat) - (uy * back_km) / km_per_deg_lat
            dest_lon = float(lon) + (ux * fwd_km) / km_per_deg_lon
            dest_lat = float(lat) + (uy * fwd_km) / km_per_deg_lat

            fl = int(round((float(alt_m) / 30.48) / 10.0) * 10)
            fl = max(240, min(420, fl))

            live_flights.append(
                FlightSeed(
                    callsign=callsign[:8],
                    airline=(st[2] or "Live ADS-B")[:20],
                    aircraft_type="ADSB",
                    origin="LIVE",
                    destination="ADSB",
                    orig_lat=orig_lat,
                    orig_lon=orig_lon,
                    dest_lat=dest_lat,
                    dest_lon=dest_lon,
                    cruise_fl=fl,
                    start_min=-10.0,
                    speed_km_min=round(spd_km_min, 2),
                    is_widebody=fl >= 370,
                )
            )
            if len(live_flights) >= 90:
                break

        if len(live_flights) >= 12:
            return live_flights, "opensky-live"
    except Exception:
        pass
    return list(scenario.flights), "scripted-flights"


_WIND_COORD_CACHE: dict[tuple[float, float], tuple[float, list[WindLayer]]] = {}
_WIND_COORD_CACHE_MAX = 256  # pins dropped in one session; the oldest go first


def fetch_live_wind_at_coords(lat: float, lon: float) -> tuple[list[WindLayer], str]:
    """Fetch Open-Meteo pressure-level winds for any global (lat, lon) with 120s cache & fallback."""
    key = (round(lat, 1), round(lon, 1))
    now = time.monotonic()
    cached = _WIND_COORD_CACHE.get(key)
    if cached and (now - cached[0]) < 120.0:
        return list(cached[1]), "open-meteo-live"

    levels = [lvl for lvl, _ in PRESSURE_ALTITUDES_M]
    hourly_vars = ",".join(
        [f"wind_speed_{lvl}" for lvl in levels] + [f"wind_direction_{lvl}" for lvl in levels]
    )
    url = (
        f"https://api.open-meteo.com/v1/forecast"
        f"?latitude={lat:.3f}&longitude={lon:.3f}"
        f"&hourly={hourly_vars}&wind_speed_unit=ms&forecast_days=1"
    )
    try:
        with httpx.Client(timeout=4.0) as client:
            resp = client.get(url)
            resp.raise_for_status()
            payload = resp.json()
        hourly = payload.get("hourly", {})
        raw: list[tuple[float, float, float]] = []
        for lvl, alt_m in PRESSURE_ALTITUDES_M:
            spd_list = hourly.get(f"wind_speed_{lvl}", [])
            dir_list = hourly.get(f"wind_direction_{lvl}", [])
            spd = spd_list[0] if spd_list and spd_list[0] is not None else None
            wdir = dir_list[0] if dir_list and dir_list[0] is not None else None
            if spd is not None and wdir is not None:
                raw.append((alt_m, float(spd), float(wdir)))
        layers = _make_wind_layers(raw) if len(raw) >= 6 else None
    except Exception:
        layers = None
    if layers is not None:
        # Outside the fetch's try: trimming the cache must never turn a good fetch into a fallback
        _WIND_COORD_CACHE.pop(key, None)
        _WIND_COORD_CACHE[key] = (now, layers)
        while len(_WIND_COORD_CACHE) > _WIND_COORD_CACHE_MAX:
            _WIND_COORD_CACHE.pop(next(iter(_WIND_COORD_CACHE)), None)
        return layers, "open-meteo-live"
    # Offline: a stand-in profile, said to be one (it is Iberia's archived wind, not this place's)
    iberia = SCENARIOS["iberian_reentry"]
    return list(iberia.cached_wind), f"fallback-{iberia.wind_label}"


def build_custom_scenario(
    lat: float,
    lon: float,
    heading_deg: float = 85.0,
    breakup_alt_km: float = 68.0,
) -> ScenarioDefinition:
    """Create a dynamic scenario centered at any user-clicked point on Earth."""
    return ScenarioDefinition(
        summary=ScenarioSummary(
            scenario_id="custom_global",
            name=f"Global Pin ({lat:.2f}°, {lon:.2f}°)",
            subtitle="Click-anywhere breakup using live OpenSky traffic & Open-Meteo winds",
            fir_codes=f"GLOBAL ({lat:.1f} / {lon:.1f})",
            breakup_lat=round(lat, 4),
            breakup_lon=round(lon, 4),
            default_breakup_alt_km=breakup_alt_km,
            heading_deg=heading_deg,
            initial_speed_ms=1950.0,
            initial_vz_ms=-215.0,
            map_view=MapViewConfig(
                latitude=round(lat, 3),
                longitude=round(lon + 1.5, 3),
                zoom=5.6,
                pitch=48.0,
                bearing=0.0,
            ),
        ),
        cached_wind=list(SCENARIOS["iberian_reentry"].cached_wind),
        # A stand-in profile (Iberia's archived wind), not this place's: said to be one
        wind_label="fallback-" + SCENARIOS["iberian_reentry"].wind_label,
        flights=[],
    )


def build_tracked_reentry_scenario(
    norad_id: int,
    name: str,
    lat: float,
    lon: float,
    heading_deg: float,
    reentry_utc: str,
    window_half_h: float,
    subtitle: str | None = None,
) -> ScenarioDefinition:
    """The final pass of a watchlist object, planned as if it comes down at the nominal time.

    Only where and in which direction it comes down are the object's own; the descent (speed,
    path angle, what survives) is the Iberia reentry's, which the planner is calibrated on.
    """
    iberia = SCENARIOS["iberian_reentry"]
    return ScenarioDefinition(
        summary=iberia.summary.model_copy(
            update={
                "scenario_id": "tracked_reentry",
                "name": f"{name} · Tracked Reentry",
                "subtitle": subtitle
                or (
                    f"NORAD {norad_id}: final pass at the nominal reentry time from its decay "
                    f"estimate ({reentry_utc[:16].replace('T', ' ')} UTC +/- {window_half_h:.0f} h)"
                ),
                "fir_codes": f"NOMINAL FINAL PASS {abs(lat):.1f}{'N' if lat >= 0 else 'S'} "
                f"{abs(lon):.1f}{'E' if lon >= 0 else 'W'}",
                "breakup_lat": round(lat, 4),
                "breakup_lon": round(lon, 4),
                "heading_deg": round(heading_deg, 1),
                "map_view": MapViewConfig(
                    latitude=round(lat, 3),
                    longitude=round(lon, 3),
                    zoom=5.4,
                    pitch=48.0,
                    bearing=0.0,
                ),
            }
        ),
        cached_wind=list(iberia.cached_wind),
        wind_label="fallback-" + iberia.wind_label,  # a stand-in, as for a pin
        flights=[],
        survival_by_class=iberia.survival_by_class,
    )
