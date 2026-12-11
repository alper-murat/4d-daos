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
   - Evaluates casualty expectation (`Pc < 10⁻⁷`, configurable `10⁻⁶`–`10⁻⁸`) across 4 flight-level bands (`FL360–FL450`, `FL280–FL360`, `FL180–FL280`, `SFC–FL180`) over a 60-minute horizon.
   - Upper cruise corridors reopen early (`T+34m`) while lower bands remain protected until slow-falling fragments clear.

2. **Split-Conformal ML Surrogate (`surrogate_model.joblib`)**
   - Trained against 3-DOF Monte Carlo physics trajectories (`caribbean_breakup` & `iberian_reentry`) with distribution-free split conformal quantiles (`q̂` per altitude band: `43.95–49.89 km`).
   - Verified **95.8% empirical coverage** (exceeding `95.0%` target) against a **208.6 ms** 3-DOF Monte Carlo baseline, with interactive **AI Proof** calibration curves (`GET /api/surrogate/validation`).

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
# Backend physics, conformal surrogate, scenarios & space endpoints (9 tests)
backend/.venv/bin/python -m pytest backend/tests/test_engine.py -v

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
