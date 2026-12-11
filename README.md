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

2. **Split-Conformal ML Surrogate (`surrogate_model.joblib`)**
   - Trained against 2,400-fragment 3-DOF Monte Carlo runs (`caribbean_breakup` & `iberian_reentry`), split by run into 70% training, 15% conformal calibration and 15% held-out test runs. Split-conformal 95% margins `q̂` per altitude band: `38.4–42.4 km`.
   - **94.9% coverage measured on 3,735 held-out test slices** (95% target). Every point of the calibration curve is measured the same way: 80→83.3%, 85→87.2%, 90→91.1%, 95→94.9%, 99→97.6% (`GET /api/surrogate/validation`). Margins scale up with uncertainty and stricter `Pc` targets but never drop below `q̂`.
   - Speedup is measured live: the whole surrogate step against a Monte Carlo run timed at server startup on the same machine, both on thread CPU time. About **6–7×** on an M3 Pro (~45 ms vs ~290–350 ms), lower (~4–5×) while the page is also loading live traffic.

3. **Live Sensor Fusion & Fail-Safe Expansion**
   - Toggle **Op. Telem**, **ATC Radar**, and **Space IR** feeds to observe dynamic conformal envelope contraction as sensor tracks lock (`T+0 → T+14m`) and immediate fail-safe expansion when sensors drop out.

4. **Human-in-the-Loop ANSP Authority Gate**
   - Optional operator approval workflow (`Key: A`): altitude bands pause in `READY` status when `Pc` clears target safety limits until an authorized controller clicks **Approve Release** or **Hold +10m**, updating active 3D hazard strata and airline ROI in real time.

5. **3D Terrain Corridor ↔ Automatic Earth Globe + Orbital Space Domain (ATM + STM)**
   - Zoom out (`zoom <= 3.7` or `Key: G`) to morph smoothly into a 3D Earth Globe with live CelesTrak / NORAD LEO orbits (`ISS`, `Tiangong`, `Hubble`, `Sentinel-2A`, Starlink mesh, tracked debris), pyramidal sensor swath cones, closest-approach **CDM screening**, and playable **PDAM +0.5 m/s Δv** orbital avoidance burns.
   - Built-in **Cape Canaveral Range (`cape_canaveral_abort`)**, **Caribbean**, **Iberia**, and **Drop-Pin Anywhere** global scenarios, plus **Follow-Jet 3D Chase Camera (`Key: C`)** and **Digital NOTAM / AIXM GeoJSON / Executive Brief** export.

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
# Backend physics, risk model, conformal surrogate, scenarios & space endpoints (19 tests)
backend/.venv/bin/python -m pytest backend/tests/test_engine.py -v

# Retrain the surrogate and re-measure held-out coverage (~2-3 min)
backend/.venv/bin/python backend/scripts/train_surrogate.py

# Frontend TypeScript check & production Vite build
cd frontend && npm run build
```

---

## Live Pitch Hotkeys

| Key | Action |
| :--- | :--- |
| `1` / `2` / `3` | Switch **4D-DAOS** / **Static NOTAM** / **Compare** |
| `Space` | Play / Pause 4D timeline |
| `H` | Horizon `78°` broadside 4D view |
| `G` | Toggle **3D Earth Globe** + LEO space view |
| `S` | Toggle LEO satellites & orbital debris layers |
| `A` | Toggle **ANSP Human Release Authority Gate** |
| `C` | Follow selected aircraft in **3D Chase Cam** |
| `F` | Zen Focus Mode (maximize 3D canvas) |
| `?` | Open Keyboard Shortcuts & 3-Minute Pitch Guide |
