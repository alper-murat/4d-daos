# 4D-DAOS — 4D Dynamic Airspace Optimization System

**Can we keep more airspace operational for longer during rocket anomalies and uncontrolled reentries without compromising aviation safety?**

**4D-DAOS** replaces conventional monolithic, hour-long static NOTAM blocks (`SFC–FL450`) with time-bounded, altitude-stratified 4D hazard volumes (`latitude × longitude × altitude × time`) backed by 3-DOF ballistic physics, split-conformal ML uncertainty quantification, live telemetry feeds, human-in-the-loop ANSP release authority, and Low Earth Orbit (LEO) conjunction screening.

---

## System Architecture

```mermaid
flowchart LR
  subgraph Data["Live & Physics Data Feeds"]
    OM["Open-Meteo Jet Wind"]
    OS["OpenSky Global ADS-B"]
    CT["CelesTrak NORAD GP/TLE"]
    DEM["AWS Terrarium 3D DEM"]
  end

  subgraph Core["4D-DAOS Backend Engine (FastAPI)"]
    PHYS["3-DOF Ballistic Monte Carlo<br/>2,400 Fragments · Wind Shear"]
    ML["Split-Conformal ML Surrogate<br/>Fast Inference + q̂ Bounds"]
    OPT["4D Airspace & Traffic Optimizer<br/>Step-Climb / Mach / Lateral Detour"]
    OUT["Digital NOTAM · AIXM 4D GeoJSON<br/>Validation & Space APIs"]
  end

  subgraph UI["Obsidian Flight-Ops 3D Console"]
    MAP["MapLibre v5 + Deck.gl 9.4.2<br/>3D Terrain ↔ Auto 3D Globe"]
    GATE["ANSP Release Gate &<br/>Live Sensor Fusion"]
    STM["3D Spacecraft Meshes &<br/>PDAM Avoidance Maneuver"]
  end

  OM --> PHYS & ML
  OS --> OPT & MAP
  CT --> STM
  DEM --> MAP
  PHYS --> OPT
  ML --> OPT
  OPT --> OUT --> MAP & GATE
```

---

## Key Capabilities

1. **Top-Down 4D Stratification & Airspace Savings**
   - Computes each aircraft's impact probability `Pc` along its 4D path from the simulated fragment density across 4 flight-level bands (`FL360–FL450`, `FL280–FL360`, `FL180–FL280`, `SFC–FL180`) over a 60-minute horizon (model in [`backend/app/risk.py`](backend/app/risk.py)).
   - A reroute, speed change, hold or ground hold is accepted only if its computed `Pc` stays below the target (`10⁻⁷` default, configurable `10⁻⁶`–`10⁻⁸`). Flights that no option can protect are flagged for tactical ATC action, never capped or hidden.
   - Upper cruise corridors reopen early (`T+34m`) while lower bands remain protected until slow-falling fragments clear.

2. **Uncontrolled Reentries: Planning Against a Reentry Window**
   - Launch anomalies (Caribbean, Cape Canaveral, dropped pins) break up at a known time and place, seen by telemetry. An object decaying from orbit does not: its reentry time is only predicted, to about **±20% of the time remaining** (the usual rule of thumb), and at ~7.3 km/s ground speed every minute of uncertainty is ~440 km of ground track.
   - The Iberian scenario models this: the stage enters at 7.4 km/s on a shallow (~1.2°) path and breaks up near 78 km. The operator picks when the plan is made (**30, 15 or 5 min before predicted reentry, or breakup observed**), giving a ±6, ±3, ±1 or 0 min window. Each Monte Carlo fragment gets its own breakup time in the window (normal around nominal, cut at the window edges) and starts that much further along the track; `T+0` is the earliest possible breakup.
   - The result: a forecast 30 min out needs a static closure of ~1.0 M km² along ±2,600 km of track, shrinking to ~0.28 M km² once breakup is observed, while the 4D volumes close each stretch of track only for the minutes debris can be there. The map draws the stretch of track where the breakup can happen; the NOTAM states the window.
   - Physics: the integrator includes the Earth-curvature term (gravity minus v²/(R+z)), which is ~6% of g for a 2 km/s launch breakup but cancels gravity at orbital speed, so reentry debris stays high and lands ~1,000–2,000 km downrange. Light structure burns up: 90 / 50 / 15 / 0% of heavy / medium / light / ultra-light fragments survive (illustrative values, not a demise model).
   - Simplifications: flat local frame around the nominal breakup point (long windows are approximate at the far ends), and a reentry runs Monte Carlo: the surrogate is trained on launch breakups only.

3. **Split-Conformal ML Surrogate (`surrogate_model.joblib`)**
   - **One model for every launch scenario and any dropped pin.** It predicts in the vehicle's along-track frame (downrange / cross-track), with winds rotated into that frame, so it doesn't depend on where the breakup is or which way the vehicle flies. Inputs: time, FL band, breakup altitude, uncertainty, breakup speed and descent rate, and low / jet-stream / upper / top-layer winds. Predicted ellipses are rotated back to East/North.
   - Trained against 530 runs of the 2,400-fragment 3-DOF Monte Carlo with random headings (0–360°) and launch-breakup vehicle states (1.6–2.25 km/s), under the Caribbean, Iberian and Cape wind profiles plus random synthetic profiles, so live winds at a pin are covered. Split by run into 70% training, 15% conformal calibration and 15% held-out test runs. Split-conformal 95% margins `q̂` per altitude band: `39.2–43.0 km`.
   - **96.4% coverage measured on 7,095 held-out test slices** (95% target). By wind profile: Caribbean 93.2%, Iberian 97.1%, Cape 98.1%, synthetic 96.6%. Split conformal guarantees coverage over all runs, not per profile, and the Caribbean profile falls short of 95%. Calibration curve, same held-out runs: 80→84.2%, 85→88.7%, 90→93.0%, 95→96.4%, 99→98.5% (`GET /api/surrogate/validation`). Margins scale up with uncertainty and stricter `Pc` targets but never drop below `q̂`.
   - Inputs outside the training range (e.g. extreme live winds at a pin) run Monte Carlo instead, and the UI says why.
   - Speedup is measured live: the whole surrogate step against a Monte Carlo run timed at server startup on the same machine, both on thread CPU time. About **6–7×** on an M3 Pro (~45–50 ms vs ~300–320 ms), lower (~4–5×) while the page is also loading live traffic.

4. **Sensor Fusion (backend)**
   - **Op. Telem** (1.5 km 1σ), **ATC Radar** (2.0 km) and **Space IR** (2.5 km) each give a breakup-position estimate. The backend fuses the locked ones with the 2.5 km trajectory prior by inverse-variance weighting (`app/sensors.py`): all three give σ ≈ 0.99 km, radar alone 1.56 km, none 2.5 km.
   - The dispersion is calibrated with every sensor locked, so the operator's uncertainty setting is scaled by σ_fused / σ_all-locked (limited to the modelled 0.8–2.5×). Both engines run with that scale, so a lost track widens the initial scatter, the conformal margin and the routed hazard volumes. The map draws exactly the volumes the router used.
   - Simplification: one fused position error scales the whole dispersion, including the velocity spread and wind error that tracking sensors don't really observe.

5. **Human-in-the-Loop ANSP Authority Gate**
   - Optional operator approval workflow (`Key: A`): altitude bands pause in `READY` status when `Pc` clears target safety limits until an authorized controller clicks **Approve Release** or **Hold +10m**, updating active 3D hazard strata and airline ROI in real time.

6. **3D Terrain Corridor ↔ Automatic Earth Globe + Orbital Space Domain (ATM + STM)**
   - Zoom out (`zoom <= 3.7` or `Key: G`) to morph smoothly into a 3D Earth Globe with live CelesTrak / NORAD LEO orbits (`ISS`, `Tiangong`, `Hubble`, `Sentinel-2A`, Starlink mesh, tracked debris), pyramidal sensor swath cones, closest-approach screening against the debris path, and an avoidance manoeuvre that raises the closest satellite's orbit 34 km (Δv from a Hohmann transfer, about 19 m/s in LEO).
   - Built-in **Cape Canaveral Range (`cape_canaveral_abort`)**, **Caribbean**, **Iberia (uncontrolled reentry)**, and **Drop-Pin Anywhere** global scenarios, plus **Follow-Jet 3D Chase Camera (`Key: C`)** and **NOTAM / GeoJSON / summary report** export.

---

## Quick Start

### Backend (FastAPI + Python)
```bash
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements.txt
backend/.venv/bin/python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000
```

### Frontend (React + TypeScript + Vite)
```bash
cd frontend
npm install
npm run dev -- --host 127.0.0.1 --port 5173
```

### Verification & Tests
```bash
# Backend physics, risk model, conformal surrogate, reentry window, scenarios & space endpoints (31 tests)
backend/.venv/bin/python -m pytest backend/tests/test_engine.py -v

# Retrain the surrogate and re-measure held-out coverage (~2.5 min)
backend/.venv/bin/python backend/scripts/train_surrogate.py

# Frontend TypeScript check & production Vite build
cd frontend && npm run build
```

---

## Keyboard shortcuts

| Key | Action |
| :--- | :--- |
| `1` / `2` / `3` | Dynamic / static / compare view |
| `Space` | Play or pause |
| `H` | Side-on view |
| `G` | Globe |
| `S` | Satellites and tracked debris |
| `A` | Require controller approval before a band reopens |
| `C` | Follow the selected flight |
| `F` | Hide panels |
| `?` | Keyboard shortcuts and a suggested walkthrough |
