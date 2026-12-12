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
    STM["3D Spacecraft Meshes &<br/>Conjunction Avoidance Burns"]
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
   - A reroute, speed change, hold or ground hold is accepted only if its computed `Pc` stays below the target (`10⁻⁷` default, configurable `10⁻⁶`–`10⁻⁸`). Flights that no option can protect are flagged for tactical ATC action, never capped or hidden. In the Caribbean scenario that is DAL1790 (BAW2156 too at `10⁻⁸`): both depart Providenciales, under debris that stays past the hour, and the longest ground hold tried is 45 min.
   - Debris clears from the top down. After a launch breakup FL360–FL450 drops under 10% of its peak by `T+28`, the surface band only by `T+54`. Launch fragments come from the NASA breakup model, whose lightest pieces drift for the whole hour, so a few stay in every band and the bands do not reopen within the hour: the plan saves airspace by shrinking the volumes. Reentry bands reopen from the top down (Iberia: `T+22` to `T+36`).
   - Each 4D volume holds its band for its whole 2-minute slot: it is the convex hull of where the debris is from `t` to `t+2 min` (sampled every 10 s), plus the margin. A volume drawn around the debris at `t` alone missed ~15% of fast reentry debris before the slot was over.
   - **Space-time view (`T`)**: height becomes time, `T+0` on the map and `T+60` at the top. The static closure is one block standing all hour; the 4D plan is a stack of 2-minute slabs for one band (by default the one most flights cruise in; chips switch bands) that narrows, and stops where the band reopens. Each flight is a line through time: a reroute bends round the stack, a ground hold stands as a pillar at the gate, and red marks where its filed route would have met a closure. A plane sweeps up with the clock.

2. **Uncontrolled Reentries: Planning Against a Reentry Window**
   - Launch anomalies (Caribbean, Cape Canaveral, dropped pins) break up at a known time and place, seen by telemetry. An object decaying from orbit does not: its reentry time is only predicted, to about **±20% of the time remaining** (the usual rule of thumb), and at ~7.3 km/s ground speed every minute of uncertainty is ~440 km of ground track.
   - The Iberian scenario models this: the stage enters at 7.4 km/s on a shallow (~1.2°) path and breaks up near 78 km. The operator picks when the plan is made (**30, 15 or 5 min before predicted reentry, or breakup observed**), giving a ±6, ±3, ±1 or 0 min window. Each Monte Carlo fragment gets its own breakup time in the window (normal around nominal, cut at the window edges) and starts that much further along the track; `T+0` is the earliest possible breakup.
   - The result: a forecast 30 min out needs a static closure of ~1.06 M km² along ±2,600 km of track, shrinking to ~0.28 M km² once breakup is observed. The map draws the stretch of track where the breakup can happen; the NOTAM states the window. With re-plan on, the window closes from both ends onto the breakup point while the breakup is being detected, and the re-issued closures land with a pulse there ([`frontend/src/utils/reentryWindowFx.ts`](frontend/src/utils/reentryWindowFx.ts)).
   - **A reentry is closed by stretch of track, flight level and time, not across the track.** The window spreads a few surviving fragments along thousands of km of track, and where they are in a given 2-minute slot moves by hundreds of km from one Monte Carlo run to the next: a margin calibrated to cover that is ~750 km (95th-percentile edge shift ~500 km at 2,400 fragments, still ~340 km at 9,600). Per-slot volumes therefore failed the independent check (section 4). The static footprint does hold the debris (99.7–100% on independent runs), so it is cut across the track into 150 km stretches ([`track_segment_closures`](backend/app/airspace.py)). A stretch closes in a band from the first slot any fragment comes within the 55 km static buffer of it until the last, one slot earlier and later to cover the spread in timing; stretches the debris has passed reopen while it is still falling further along. Airspace kept open vs the static closure: **64% (30 min ahead), 65% (15 min), 71% (5 min), 74% (observed)**, up from 41 / 51 / 57 / 55% when each band closed across the whole footprint.
   - **Re-plan when the breakup is seen** (on by default in the UI and the API, `replan_on_breakup`). Space-based infrared sees a breakup within about a minute, and then its time and place are known. The plan starts as the forecast plan above; at the first 2-minute slot after detection the closures are re-issued from a new Monte Carlo run of the breakup seen (here: on time, at the nominal point, so seen at `T+3` and re-issued at `T+4` for a forecast 15 min ahead). A flight is re-cleared on the new closures only if that route is the same as its forecast route up to the re-plan; otherwise it keeps its forecast route, gets a level change at the re-plan if that is still over the target, and is flagged for controller action if no level clears it. The static closure stays as issued from the forecast, and the independent check replays the breakup seen. With the time known, the re-issued closures drop the extra slot before and after each stretch that covered the spread in breakup time. Airspace kept open: **91% (30 min ahead), 90% (15 min), 86% (5 min)**, against 64 / 65 / 71% for the forecast plan alone; every case passes the check with 0 flights over target and 0 within 5 NM. Map, timeline and chart mark the re-plan, and the NOTAM carries an amendment line.
   - On the map, the dynamic view draws the static closure as a dashed red outline with its area, so the closed pieces read against it; the Results panel plots the share of the static closure's volume the plan closes, slot by slot (its mean is 100% minus the headline), and the playback bar shows it for the current slot. **Spotlight (`D`)** hides traffic, reroute lines, labels and wind, and frames the whole static footprint top-down, for showing the size difference in a demo.
   - The earlier the forecast, the more flights are still at the gate: a plan made 15 min before predicted reentry is made 12 min before `T+0`, so flights departing in those 12 minutes can be held on the ground. A flight already airborne inside the footprint when the plan is made (VLG7822 at 5 min or observed) is flagged for controller action.
   - Physics: the integrator includes the Earth-curvature term (gravity minus v²/(R+z)), which is ~6% of g for a 2 km/s launch breakup but cancels gravity at orbital speed, so reentry debris stays high and lands ~1,000–2,000 km downrange. Light structure burns up: 90 / 50 / 15 / 0% of heavy / medium / light / ultra-light fragments survive (illustrative values, not a demise model).
   - Simplifications: flat local frame around the nominal breakup point (long windows are approximate at the far ends), and a reentry runs Monte Carlo: the surrogate is trained on launch breakups only.
   - **Reentry watchlist: real objects coming down** (Controls → **Space → Reentries**, [`backend/app/reentry_watch.py`](backend/app/reentry_watch.py), `GET /api/reentry/watchlist`). The backend screens the public SatNOGS element feed (two-line elements from Space-Track, cached six hours, with a bundled snapshot for offline demos) for near-circular orbits that are decaying. Each object's observed decay rate (the first derivative of mean motion in its elements) is followed down through an exponential atmosphere (Vallado's table) to 80 km. The observed rate fixes the drag on the object, so the model supplies only how density changes with height, not its level, which swings with solar activity. The window is ±20% of the time from the element epoch to reentry. On 12 Dec 2026 it listed 11 objects coming down within 30 days (the first in 3.5 days ± 19 h) and 3 whose windows had just closed. The ground track uses a circular orbit with J2 drift; checked against the ISS's live position it was 11 km off after 10 hours.
   - Picking one plans its **final pass**: breakup at the point and heading where the nominal ground track reaches 80 km, with the Iberia descent (speed, path angle, survival) and the traffic, winds and check of a dropped pin. Days out, the window covers tens of orbits, far too wide to close anything; the map draws every pass in it (`GET /api/reentry/watchlist/{norad_id}/track`), and the plan shows what the planner does once the final pass is known. The NOTAM is timed for the nominal reentry. Passes beyond 70° latitude are listed but can't be planned. SatNOGS follows satellites, so the list is mostly dead small satellites; rocket bodies and debris fragments need Space-Track's full catalog (an account).
   - **Breakup cloud: what an explosion or collision in orbit leaves** (Controls → **Space → Breakup**, [`backend/app/orbital_breakup.py`](backend/app/orbital_breakup.py), `GET /api/orbital-breakup?event=asat&alt_km=480`). Three events: an anti-satellite test like Cosmos 1408 (2021), a satellite collision like Iridium 33 and Cosmos 2251 (2009), and an upper-stage explosion, at 300–1,000 km. Fragments of 10 cm and up (the size tracked in low orbit) come from NASA's standard breakup model: how many by size (a power law in the masses involved), each one's area-to-mass ratio, and its velocity kick. Each fragment's orbit then drifts under the Earth's oblateness (J2), which spreads the cloud around the parent's orbit within a day, and decays by drag on its own area-to-mass ratio (orbit-averaged for eccentric orbits). The ASAT test at 480 km gives 1,400 fragments with a median kick of 108 m/s; 263 come down within a day (mostly kicked straight into the atmosphere), 502 within a month and 1,119 within a year.
   - The tab plays the year after the breakup on a log time scale: the cloud on the globe, fragments still in orbit over time, and a **Gabbard diagram** (each fragment's apogee and perigee against its period) as drag pulls the perigees down. The browser propagates the cloud from the backend's keyframes the same way the backend does, so the two agree to within 2 km over the first 40 days. The first fragments to come down are listed, and picking one plans the airspace under its descent like any tracked reentry. A fragment that comes down minutes after the breakup can't be forecast earlier than the breakup, so its plan is made at the breakup.
   - **Conjunctions: close approaches in the next day** (Controls → **Space → Conjunctions**, [`backend/app/conjunctions.py`](backend/app/conjunctions.py), `GET /api/conjunctions`). Every object in the SatNOGS element feed is propagated with SGP4 (the model two-line elements are made for) every 30 s for 24 hours. Pairs that pass within 5 km are refined to their time of closest approach. Pairs moving together under 100 m/s apart (docked, in formation, just released) are left out. Each approach gets the standard short-encounter collision probability: both objects' position uncertainties are added and projected onto the plane across their relative velocity, and the Gaussian is integrated over a disc of their combined size. Two-line elements carry no uncertainty, so it is modelled from each element set's age, as published accuracy studies find for low orbit (0.4 km along-track at publication, growing about 1 km a day). Object sizes are assumed: 50 m for the ISS, 2.5 m for other satellites. On 12 Dec 2026 the 1,577 objects had 436 approaches within 5 km in a day; 1 was above 1 in 10,000, the line where operators plan a manoeuvre, and 29 were above 1 in a million. The worst was Iridium 130 and Haiyang 3A, 231 m apart at 14.9 km/s, 1 in 9,100. With the ASAT breakup cloud on, its 1,400 fragments are screened too: 1,267 approaches, 55 above 1 in a million.
   - Picking one shows both tracks on the globe and the **encounter plane**: where one object passes the other, with its 1, 2 and 3σ uncertainty. Its **avoidance burn** is an along-track burn half an orbit, 1½ or 3½ orbits ahead. The shift it makes at closest approach follows the Clohessy-Wiltshire equations, which the tests check against a numerically integrated orbit. A chart shows the collision chance against the burn, and the panel names the smallest burn that takes it below 1 in a million. For Iridium 130 that is a 0.18 m/s raise 50 minutes ahead: the miss grows from 231 m to 920 m and the chance falls to 1 in 2.2 million. SatNOGS follows satellites; real debris and rocket bodies need Space-Track's full catalog (an account), so the only debris screened is the simulated breakup cloud.
   - On the globe, the banner at the top shows the most likely close approach once screened; **Plan burn** opens it in Space → Conjunctions. While the Space tab is open the globe hides the airspace scenario (flights, closures, the rocket's corridor) and shows only what is in orbit.
   - **The climb to the breakup** ([`frontend/src/utils/ascentFx.ts`](frontend/src/utils/ascentFx.ts), `ascent` in `POST /api/simulate`). On a launch anomaly, **Back to T+0** first plays the climb, about 16 times faster than flown, with the clock waiting at T+0 and counting down. It is drawn like a long exposure of a launch: the pad lit and smoking at liftoff, a smoke trail, and an orange exhaust streak and white flame at the vehicle, labelled with its height and speed. When it reaches the breakup, the explosion goes off and the clock starts. Play or seeking skips the climb, and the trail stays on the map as a faint contrail. Cape Canaveral climbs from LC-39A. The Caribbean scenario and dropped pins have no pad, so the climb starts on the ground 140 s up-track. The path is illustrative, not a flown trajectory ([`build_ascent`](backend/app/scenarios.py)): a smooth curve from the pad that arrives on the breakup heading, with ground speed growing to the breakup speed and height rising to crest just above the breakup altitude, ending with the breakup's speed and descent rate (130 s from LC-39A to 62 km at 1.76 km/s). Reentries have no climb.
  - **The breakup on the map** ([`frontend/src/utils/explosionFx.ts`](frontend/src/utils/explosionFx.ts)). At T+0 a white flash and a burst of sparks, then a fireball that cools from white through orange to a dull red, two shock fronts spreading out, light on the sea below, and a smoke cloud that drifts downrange and thins over a quarter of an hour. Playback slows to a quarter around the breakup so it can be seen at any speed. **Back to T+0** replays it as a shot: the camera frames the blast and the closure below it, holds until it is there, plays through the fireball, then pulls back to the closures as the fragments fall (dragging the map ends the shot; on the globe, in spotlight or while following a flight the camera stays put). It is drawn at the same exaggerated height as the fragments it releases. The effects are visual only: the hazard comes from the simulated fragments. In a reentry window there is one explosion only once the breakup has been seen.
   - **How the fragments end** ([`frontend/src/utils/fragmentFx.ts`](frontend/src/utils/fragmentFx.ts), `fragment_events` in `POST /api/simulate`). Each falling fragment is coloured by its heating, √ρ·v³ from its height and speed: white-hot while high and fast, cooling through yellow and orange to red as drag slows it, then grey debris (still the hazard). A launch breakup at 2 km/s cools within about two minutes; reentry debris at 7 km/s stays white-hot until it has slowed. Fragments the model burns up (only where survival is below 1: reentries such as Iberia and tracked objects) streak along their simulated path and end in a flare and a puff of ash, where 85% of the heating they take after breakup has happened. Fragments that reach the surface leave a flash and a splash ring that spreads and fades over about 2½ minutes. The backend records both for the ~210 drawn fragments (the ML engine's preview for its 150); burn-ups are not a demise model, the survival table decides which pieces burn.
   - **Day and night on the globe** ([`frontend/src/utils/sun.ts`](frontend/src/utils/sun.ts)). The sun's position comes from the Astronomical Almanac's low-precision formulas (about 0.01 degrees) at the globe's clock: a tracked object's scenario starts at its nominal reentry time, the built-in ones when the app was opened. The night side darkens gradually, from a low sun through sunset and twilight to full night once the sun is 18 degrees below the horizon (drawn as 44 stacked half-degree caps, so no step is more than 2%). Satellites in the Earth's shadow are dimmed, and so are the parts of their orbits that cross it; in low orbit that starts about 20 degrees past sunset, so a satellite overhead after dark can still be in sunlight. The atmosphere's bright edge faces the sun. Web Mercator stops at 85 degrees, so the last 5 degrees around each pole are not shaded.

3. **Split-Conformal ML Surrogate (`surrogate_model.joblib`)**
   - **One model for every launch scenario and any dropped pin.** It predicts in the vehicle's along-track frame (downrange / cross-track), with winds rotated into that frame, so it doesn't depend on where the breakup is or which way the vehicle flies. Inputs: time, FL band, breakup altitude, uncertainty, breakup speed and descent rate, and low / jet-stream / upper / top-layer winds. Predicted ellipses are rotated back to East/North.
   - Trained against 1,060 runs of the 2,400-fragment 3-DOF Monte Carlo with random headings (0–360°) and launch-breakup vehicle states (1.6–2.25 km/s), under the Caribbean, Iberian and Cape wind profiles plus random synthetic profiles, so live winds at a pin are covered. Its targets are the same swept 2-minute volumes the Monte Carlo engine builds. Split by run into 60% training, 25% conformal calibration and 15% held-out test runs (a run's slices move together, so the margin is only as steady as the number of calibration runs). Split-conformal 95% margins `q̂` per altitude band: `56.4–59.4 km`.
   - **95.7% coverage measured on 17,885 held-out test slices** (95% target). By wind profile: Caribbean 94.9%, Iberian 98.3%, Cape 93.5%, synthetic 96.4%. Split conformal guarantees coverage over all runs, not per profile, and the Caribbean and Cape profiles fall a little short of 95%. Calibration curve, same held-out runs: 80→78.3%, 85→84.2%, 90→89.9%, 95→95.7%, 99→99.7% (`GET /api/surrogate/validation`). Margins scale up with uncertainty and stricter `Pc` targets but never drop below `q̂`.
   - Inputs outside the training range (e.g. extreme live winds at a pin) run Monte Carlo instead, and the UI says why.
   - Speedup is measured live: the whole surrogate step against a Monte Carlo run timed at server startup on the same machine, both on thread CPU time. About **8–10×** on an M3 Pro (~41–45 ms vs ~360 ms), lower while the page is also loading live traffic.
   - **The Monte Carlo engine's margin is calibrated the same way.** One Monte Carlo run is itself one random sample: run it again with another seed and every volume's edge moves. Over 120 pairs of independent runs under random launch conditions, split conformal gives the margin a run's volumes need to contain a fresh run's: `62.4–68.2 km` per band, **95.4% held-out coverage** (`scripts/calibrate_mc_margin.py`, `data/mc_margin.json`). It replaced a fixed 14 km margin that failed the independent check. Monte Carlo plans keep 49–57% of the static closure's airspace open in the launch scenarios; the surrogate, with its tighter margin, keeps 65–70%.

4. **Independent Safety Check: does the plan hold on debris it never saw?**
   - Every plan is replayed against a new Monte Carlo run: a new random seed and twice the fragments, positions every 10 s ([`backend/app/safety.py`](backend/app/safety.py), `POST /api/safety-check`). Three plans are compared: **do nothing** (every flight on its filed route), the **static closure** (blocked flights stay out of the air) and the **4D plan**. For each: flights over the `Pc` target, re-scored with the same impact model on volumes rebuilt from the new run; flights a hazardous fragment came within 5 NM and 1,000 ft of; the nearest debris at the same level. Plus the share of the new run's debris inside the plan's 4D volumes. The Results panel shows it once the plan settles, and the NOTAM carries it.
   - **Closures change shape smoothly** ([`frontend/src/utils/closureMorph.ts`](frontend/src/utils/closureMorph.ts)). Each band's volume eases from the previous 2-minute slot's shape into the new one over the first 36 s (0.6 sim-min) of the slot, instead of jumping; a piece that appears grows in, one that ends shrinks out. The closure in force still changes at the slot boundary, only the drawing eases. A band that reopens swells slightly, turns green and fades out over about 1½ minutes, with an `FL360-FL450 REOPENED` label where it was.
  - **The debris footprint** ([`frontend/src/utils/footprintFx.ts`](frontend/src/utils/footprintFx.ts), `debris_footprint` in `POST /api/simulate`). Where the surviving fragments reach the surface, every simulated fragment and not only the ones drawn in the air: 2,400 on a Monte Carlo run (those the survival table keeps), and 600 from the ML engine's preview. Each touchdown is a soft glow on the surface. The glows add up, so the footprint fills in over playback from red through orange to yellow-white where pieces come down close together, labelled with the share of pieces down. The glow size comes from the footprint's own spread, and its brightness is set so the densest spot reaches yellow-white: a launch footprint some 50–90 km across and a 2,000 km reentry window both read. The ML preview steps only the fragments still in the air, so the footprint adds about 1 ms to its timed step.
  - **The surface hazard area** ([`frontend/src/utils/hazardArea.ts`](frontend/src/utils/hazardArea.ts)). A dashed outline round the debris footprint: where 99% of the pieces that land within the hour come down, for ships and anyone below. It is labelled with its size and when it is in force, from the first touchdown until 99% are down, and turns green once it is clear. Like a real hazard area it is a convex polygon. The 1% of touchdowns furthest out (by Mahalanobis distance, so a long thin footprint keeps its length) are left out, except pieces over 1 kg (a launch's engines among them, which land furthest), and the hull of the rest is widened by a margin. On every scenario it holds 99.2–100% of touchdowns and every piece over 1 kg. Every piece counts: even the lightest class hits at up to ~25 m/s, above the 15 J injury threshold, so the area stays in force until T+59 on Caribbean, as light pieces drift down all hour. With the ML engine it comes from the 600-fragment preview, which leaves out each fragment's own wind error. That makes it smaller than the Monte Carlo's (Caribbean: 3,400 vs 11,100 km²), so use Monte Carlo for a hazard area to issue.
  - **Debris by size** ([`frontend/src/utils/debrisSizeFx.ts`](frontend/src/utils/debrisSizeFx.ts)). The pieces in the air glow white to red while hot, then take their size's colour as they cool: one orange hue, darkest for the heaviest class and lightest for the lightest, sized to match. Each drawn piece leaves its own 10-minute trail, and every simulated piece leaves a dot in its colour where it lands. So the sorting by drag and wind shows: heavy pieces keep their speed and land first, furthest down the track; light ones stop short, stay up longest and drift with the wind. On Caribbean, pieces over 1 kg land on average 110 km downrange on a Monte Carlo run (141 km in the ML preview), 6–17 minutes after the breakup; those under 10 g land 86 km downrange after about 33 minutes. A launch breakup's intact engines are drawn white with an orange ring and labelled while they fall. For this, `debris_frames` points carry each piece's index, the same in every frame, and its mass; the ML preview draws the engines as well as its first 150 pieces.
  - **Winds by height** ([`frontend/src/utils/windFlow.ts`](frontend/src/utils/windFlow.ts)). Streaks flow with the wind over the area the debris falls through: one sheet at the middle of each closure band (FL100, FL230, FL320, FL400) and one at 20 km. Each is labelled with where the wind blows from and how hard, e.g. `FL400 254/89KT`. Faster wind makes longer, brighter streaks. The sheets turn and speed up with height, and that shear is what drifts the debris sideways. The wind profile is a single column (it varies with height, not position), so each sheet flows one way. The streaks move with the sim clock, 20 times faster than the wind blows, and follow the what-if wind changes. They replace the static jet-stream arrows.
  - **Each move as a decision** ([`frontend/src/utils/rerouteFx.ts`](frontend/src/utils/rerouteFx.ts); `conflict_paths_4d`, `conflict_inside` and `reroute_delay_min` / `reroute_fuel_kg` / `reroute_cost_usd` on each flight in `POST /api/simulate`). For every rerouted or held flight, the stretch of its filed route that meets the closures in force is drawn in red through them: where it is inside a slice or, if it never enters one, where it carries most of its risk near one (the planner's own check). While the flight would be on that stretch, a ghost of it flies the filed route, marked FILED and tied by a thin line to where the flight really is (or to the gate it is held at). Its tag carries the cost against the filed route (`AAL1042 DETOUR +1 MIN`, `RYR2041 HOLD 12 MIN`); hovering the red stretch says which band and when, the move, and its delay, fuel and price.
  - **The near-misses the plan avoids, on the map.** Each filed route that the new run's debris comes within 5 NM and 1,000 ft of is listed under Results (`near_misses`: when, where, how close, and the nearest debris on the route the 4D plan gives the flight instead), and marked on the map at the point it happens. Around that moment the flight flies its filed route as a pale ghost inside its 5 NM separation bubble, the fragment flashes inside it, and a label says how close it came and what the plan did instead. Clicking a near-miss, in the list or on the map, flies the camera there, starts a few minutes before and slows playback through it. Monte Carlo at default settings: 5 in the Caribbean (the closest 1.05 km away; the plan's routes 40–123 km from debris), 6 at Cape Canaveral (the closest 350 m; 62–198 km), 7 over Iberia; none on the 4D plan's routes.
   - Default settings: each scenario's own breakup altitude (Caribbean 68 km, Cape 62 km, Iberia 78 km), as the app sends it. Iberia is forecast 15 min ahead; its first row is the forecast plan (`replan_on_breakup: false`), the second the plan re-issued once the breakup is seen (the default):

     | Scenario (engine) | Airspace kept open | Do nothing: over target / within 5 NM | 4D plan: over target / within 5 NM | Nearest debris, 4D plan | Debris inside 4D volumes |
     |---|---|---|---|---|---|
     | Caribbean (surrogate) | 66.3% | 11 / 5 | 0 / 0 | 66 km | 100% |
     | Caribbean (Monte Carlo) | 51.2% | 11 / 5 | 0 / 0 | 40 km | 100% |
     | Cape Canaveral (surrogate) | 71.3% | 10 / 4 | 0 / 0 | 76 km | 100% |
     | Cape Canaveral (Monte Carlo) | 43.8% | 10 / 4 | 0 / 0 | 78 km | 100% |
     | Iberia reentry | 64.8% | 20 / 5 | 0 / 0 | 108 km | 99.5% |
     | Iberia reentry, re-planned at `T+4` | 89.7% | 5 / 5 | 0 / 0 | 109 km | 99.6% |

   - What the check found, and what changed because of it: volumes drawn at the start of each 2-minute slot let ~15% of fast reentry debris out (now swept over the slot, section 1); the Monte Carlo engine's fixed 14 km margin let up to 6 flights per scenario through at `Pc` up to 3.8×10⁻⁶ on a fresh run (now calibrated, section 3); reentry per-slot volumes were not reproducible at any useful margin (now closed by stretch of track and time, section 2); the headline counted the volume past the hour too, the slot from `T+60` to `T+62`, so the plan's hour was 62 minutes against the static closure's 60 (now the same hour as the chart and the check: 1–2 points more airspace open where debris is still up at `T+60`). A plan built with no margin at all fails it (a regression test).
   - Limits: both runs share the physics model, so this checks the plan, not the physics. A `Pc` of 10⁻⁷ is far below what a few thousand fragments can resolve directly (one fragment in the 5 NM / 1,000 ft volume for one sample is already ~10⁻⁵), so the per-flight `Pc` still comes from the impact model, re-scored on new debris. The static plan counts blocked flights as out of the air even if they are airborne inside the area at `T+0`.

5. **Sensor Fusion (backend)**
   - **Op. Telem** (1.5 km 1σ), **ATC Radar** (2.0 km) and **Space IR** (2.5 km) each give a breakup-position estimate. The backend fuses the locked ones with the 2.5 km trajectory prior by inverse-variance weighting (`app/sensors.py`): all three give σ ≈ 0.99 km, radar alone 1.56 km, none 2.5 km.
   - The dispersion is calibrated with every sensor locked, so the operator's uncertainty setting is scaled by σ_fused / σ_all-locked (limited to the modelled 0.8–2.5×). Both engines run with that scale, so a lost track widens the initial scatter, the conformal margin and the routed hazard volumes. The map draws exactly the volumes the router used.
   - Simplification: one fused position error scales the whole dispersion, including the velocity spread and wind error that tracking sensors don't really observe.
   - **On the map** ([`frontend/src/utils/sensorFx.ts`](frontend/src/utils/sensorFx.ts)): the telemetry station and the range radar on the ground and the infrared satellite in geostationary orbit, each linked to what it tracks: the vehicle while it climbs, then the centre of the debris cloud. The telemetry downlink streams as dashes, the radar's beam fans out on the ground and the infrared beam comes down from the sky. The links light up as the breakup is seen and settle to a steady track. A sensor switched off under **Tracking sensors** reads NO TRACK and its link breaks; the plan, re-run without it, widens its volumes.

6. **Human-in-the-Loop ANSP Authority Gate**
   - Optional operator approval workflow (`Key: A`): altitude bands pause in `READY` status when `Pc` clears target safety limits until an authorized controller clicks **Approve Release** or **Hold +10m**, updating active 3D hazard strata and airline ROI in real time.

7. **3D Terrain Corridor ↔ Automatic Earth Globe + Orbital Space Domain (ATM + STM)**
   - Zoom out (`zoom <= 3.7` or `Key: G`) to morph smoothly into a 3D Earth Globe with live CelesTrak / NORAD LEO orbits (`ISS`, `Tiangong`, `Hubble`, `Sentinel-2A`, Starlink mesh, tracked debris), pyramidal sensor swath cones, and close-approach screening with an along-track avoidance burn (Space → Conjunctions, section 2).
   - Built-in **Cape Canaveral Range (`cape_canaveral_abort`)**, **Caribbean**, **Starship Flight 7 replay**, **Iberia (uncontrolled reentry)**, and **Drop-Pin Anywhere** global scenarios, plus **Follow-Jet 3D Chase Camera (`Key: C`)** and **NOTAM / GeoJSON / summary report** export.

8. **Replay of a real event: Starship Flight 7** (the **Flight 7** tab, `starship_flight7`)
   - On 16 January 2025 Starship's upper stage lost telemetry at about T+8:26, at 146 km and 21,317 km/h near the top of its climb, and its flight termination system fired at T+11:23 over the Turks and Caicos ([Wikipedia](https://en.wikipedia.org/wiki/Starship_flight_test_7)). Debris landed on beaches and roads there ([ProPublica, republished](https://scheerpost.com/2026/01/08/were-too-close-to-the-debris/)).
   - The replay starts from that telemetry. Coasting it the 177 s to the termination under the model's own gravity (curvature included) gives the breakup: 76.8 km, 5,921 m/s, descending at 7.5°, heading 105.5° (the great circle from Starbase through the islands), in that minute's archived winds. One number is fitted: where along the track it breaks up, which isn't public. It is set so the fragments come down on the Caicos Banks, where debris was found: 22.02°N 73.74°W, ~155 km west-northwest of Providenciales.
   - Against the record (Monte Carlo, default settings):

     | | Replay | Flight 7 |
     |---|---|---|
     | Where telemetry was lost | 1,030 km back along the track, ~180 km west-southwest of Key West | The FAA also closed a separate zone south of Key West |
     | Debris on the surface | 99% of touchdowns, and all six engines, inside a 12,000 km² hazard area covering Providenciales, West and South Caicos and Grand Turk | "An area nearly the size of New Jersey" (~22,600 km²) in FAA documents; on Turks and Caicos beaches and roads ([ProPublica](https://scheerpost.com/2026/01/08/were-too-close-to-the-debris/)), and reported on Puerto Rico and the British Virgin Islands ([Wikipedia](https://en.wikipedia.org/wiki/Starship_flight_test_7)) |
     | Debris in the air | FL360–FL450 reopens at `T+44`, FL280–FL360 at `T+52`; the two lower bands are still closed at `T+60` | Airspace closed ~86 min; SpaceX said the debris took hours to come down |
     | Closure | Static 53,903 km² (~410 × 170 km); the 4D plan keeps 64.6% of its airspace open | A ribbon of ocean over 1,000 km long, from the Bahamas to past St. Martin |
     | Flights | Scripted traffic, not that evening's: 19 blocked by the static closure, 17 of them kept flying, none above `10⁻⁷`; the independent check passes (99.4% inside) | At least 11 aircraft inside the zone; several ran low on fuel |

   - What it shows: once a breakup is seen, the airspace can be closed far tighter than the precautionary ribbon, and the model puts the debris where it was found and keeps it aloft for about as long. What it misses: the debris reported on Puerto Rico and the British Virgin Islands, 650–850 km further on. The six engines, the densest pieces (~430 kg/m²), come down 340–370 km downrange by `T+4`, 65–90 km past Grand Turk. Debris that far on would need pieces denser still, or shed earlier and higher than one breakup at the termination.
   - It runs Monte Carlo: 5.9 km/s is outside the surrogate's training range, and the app says so. The Monte Carlo margin is calibrated on launch breakups near 2 km/s, so its 95% coverage is not shown at this speed; the independent check is.
   - **What was closed vs what was needed**, on the map: the FAA's zones that evening, drawn in violet from ProPublica's map data for the article above (corners on whole arc-minutes, as in FAA documents): a 176,000 km² ribbon from the Bahamas to just east of St. Martin and a 17,700 km² triangle south of Key West, closed about 86 minutes ([`flight7Record.ts`](frontend/src/utils/flight7Record.ts)). A card sets the airspace each closed, as area × hours at every level to FL450: about 278,000 km²·h for the FAA, 54,000 for the replay's static closure and 19,000 for its 4D plan, 15 times less. 178 of the replay's 180 touchdowns fall inside the FAA's zone. The replay knows where the breakup was, fitted to where debris was found; the FAA drew its zone from the last known position and pre-launch calculations. So the ratio is what knowing the breakup is worth, not what the FAA could have closed that evening. "Show the whole FAA zone" frames both.

---

## Data Sources

Live feeds come from free public services. The debris comes from our own physics simulation: no one publishes fragment-by-fragment breakup data, so the ML surrogate is trained on that simulator and its coverage is measured on runs it never saw. Every live feed has a fallback, so the demo runs offline. The built-in scenarios use the fallbacks unless **Live wind** / **Live traffic** is switched on. Dropped pins and tracked reentries always take traffic from the worldwide OpenSky feed, and a dropped pin switches on live winds.

**Live feeds** (snapshots in [`backend/data/`](backend/data))

| Data | Source | Used for | Fallback |
|---|---|---|---|
| Air traffic | [OpenSky Network](https://opensky-network.org) ADS-B states near the breakup: from the worldwide feed, else a ±6.5° lat / ±8.5° lon query | Flights to plan around (Live traffic, pins, tracked reentries) | The scenario's scripted flights; a synthetic oceanic corridor for pins and tracked reentries |
| Worldwide aircraft | OpenSky, refreshed every 45 s | Background traffic on the map and globe | The last fetch, saved to `opensky_global_cache.json` at runtime (not in the repo: a fresh clone that has never been online shows no background traffic) |
| Upper winds | [Open-Meteo](https://open-meteo.com) forecast, 10 pressure levels from 1000 to 10 hPa (surface to ~31 km) | Debris drift (Live wind, pins) | The scenario's archived winds (below); Iberia's for pins |
| Satellites | [CelesTrak](https://celestrak.org) GP elements: stations, science, Starlink, Cosmos 1408 debris | Objects on the globe | A built-in list of named objects |
| Reentries, conjunctions | [SatNOGS DB](https://db.satnogs.org) element feed (elements from Space-Track), refreshed every 6 h | Reentry watchlist, close-approach screening | The last fetch, saved to `satnogs_tle_cache.json` at runtime (not in the repo), else the bundled `reentry_tle_snapshot.json` |
| Map | CARTO Dark Matter, Esri World Imagery / Topo, AWS terrain tiles (Terrarium) | Basemap and 3D terrain | none |

**Published models implemented here**
- US 1976 Standard Atmosphere (falling debris, [`physics.py`](backend/app/physics.py)); Vallado's exponential atmosphere, *Fundamentals of Astrodynamics and Applications* table 8-4 (orbital decay, [`reentry_watch.py`](backend/app/reentry_watch.py)).
- NASA Standard Breakup Model (Johnson et al. 2001): fragment counts, sizes, area-to-mass ratios and velocity kicks, for breakups in orbit and for launch breakups ([`breakup_model.py`](backend/app/breakup_model.py)).
- SGP4 propagation and the short-encounter collision probability ([`conjunctions.py`](backend/app/conjunctions.py)).
- Split conformal prediction for the 95% coverage margins; inverse-variance weighting for sensor fusion.

**Published safety criteria**
- Hazard to aircraft: a fragment over 1 g ([`physics.py`](backend/app/physics.py)). In the Range Commanders Council's aircraft vulnerability work (RCC 321-23), steel or aluminium pieces that small can critically damage a windshield or an engine ([Pardini & Anselmo 2025](https://conference.sdo.esoc.esa.int/proceedings/sdc9/paper/102/SDC9-paper102.pdf), section 4). We count every such fragment as able to bring the aircraft down. That is conservative: the RCC models take only fragments over 300 g as catastrophic wherever they hit ([Ailor 2020](https://csps.aerospace.org/sites/default/files/2021-08/Ailor_LgConstDisposal_20200113.pdf), p. 10). Of the launch fragments that reach FL000–450, 2–3% are over 300 g; for the Iberia reentry, 99%.
- Risk target: the FAA sets aircraft hazard areas so that the probability of impact with debris capable of causing a casualty stays under 10⁻⁶ ([14 CFR 450.101](https://www.law.cornell.edu/cfr/text/14/450.101)(a)(3), (b)(3)), and asks for the 10⁻⁷ contour as well ([450.133](https://www.law.cornell.edu/cfr/text/14/450.133)(e)(2)(v)). Our default target, 10⁻⁷, is ten times stricter than the rule.
- Surface hazard area: 15 J, the least impact energy that can injure an unprotected person (RCC 321-23, NASA-STD-8719.14, as cited by Pardini & Anselmo). It is a threshold for people on the ground, so the aircraft criterion does not use it; a 1 g fragment meets an aircraft at 235 m/s with at least 28 J anyway.

**Scenario dates and winds.** Each scenario's breakup is ours (the Flight 7 replay's comes from its telemetry, section 8), but it is set at the time and place of a real event and flies in that hour's winds: NOAA's GFS 0.25° model, as archived by Open-Meteo's [Historical Forecast API](https://open-meteo.com/en/docs/historical-forecast-api), at the live feed's 10 levels, each at its real height that hour ([`fetch_scenario_winds.py`](backend/scripts/fetch_scenario_winds.py), stored in `scenario_winds.json`). ECMWF's IFS model agrees to within 3 m/s at every level it archives for the two 2025 dates (it has no 2022 data).

| Scenario | Time (UTC) | The real event | Strongest wind |
|---|---|---|---|
| Caribbean | 16 Jan 2025, 22:45 | Starship Flight 7 lifted off at 22:37 and lost telemetry at T+8:27; debris fell over the Turks and Caicos ([Spaceflight Now](https://spaceflightnow.com/2025/01/17/spacex-successfully-catches-super-heavy-booster-loses-starship-upper-stage-during-flight-7/)) | 28 m/s from 250° at 12.4 km |
| Flight 7 replay | 16 Jan 2025, 22:48 | Starship Flight 7's flight termination at T+11:23 ([Wikipedia](https://en.wikipedia.org/wiki/Starship_flight_test_7)) | 26 m/s from 268° at 9.7 km |
| Iberia | 4 Nov 2022, 09:00 | Spain restricted airspace over Catalonia and three other regions, 08:38–09:18, as the Long March 5B core stage passed ([Euronews](https://www.euronews.com/2022/11/04/spain-closes-airspace-and-delays-300-flights-as-chinese-rocket-debris-plummets-to-earth)) | 52 m/s from 324° at 12.0 km |
| Cape Canaveral | 6 Mar 2025, 23:42 | Starship Flight 8 debris: ground stop at Miami from 23:42, Fort Lauderdale from 23:46 ([CBS Miami](https://www.cbsnews.com/miami/news/spacex-debris-grounds-flights-at-south-florida-airports)) | 59 m/s from 312° at 10.7 km |

**Generated by this project**
- Debris: the 3-DOF Monte Carlo, 2,400 fragments per run.
- `surrogate_model.joblib`: trained on 1,060 Monte Carlo runs (section 3), 95.7% coverage on 17,885 held-out slices.
- `mc_margin.json`: the Monte Carlo engine's margin, calibrated on 120 pairs of independent runs.

**Assumptions** (our values, not taken from a cited source)
- The three scenarios' breakups (point, altitude, speed, heading) are constructed; their dates, and so their winds, are real (above). The Flight 7 replay's breakup point along its track is fitted to where the debris was found (section 8).
- Scenario flights use real airlines, airports and aircraft types on a scripted schedule (departure times and levels).
- Reentry fragments: four mass classes (25–250, 2–25, 0.2–2, 0.02–0.25 kg) and their survival table (90 / 50 / 15 / 0%). Launch fragments come from the NASA breakup model instead; the Flight 7 replay's, breaking up at 5.9 km/s, use the same survival table by size (over 1 kg, 0.1–1 kg, 10–100 g, under 10 g).
- A launch breakup is a rocket-body explosion in the NASA model, which is fitted to explosions in orbit and has no intact heavy components. So each launch breakup also releases a Starship-class upper stage's six Raptor engines ([three sea-level, three vacuum](https://en.wikipedia.org/wiki/SpaceX_Starship_(spacecraft))) whole: 1,630 kg, 3.1 m long and 1.3 m across, Raptor 2's figures ([Wikipedia](https://en.wikipedia.org/wiki/SpaceX_Raptor); the vacuum engine's are not published there, so all six use them). Tumbling, an engine's mean cross-section is a quarter of its surface (Cauchy), ~3.8 m², so ~430 kg/m². They land 135–160 km downrange in the Caribbean and Cape scenarios, beyond 99% of the fragments. A tumbling fragment's drag coefficient is 1.0.
- An airliner exposes ~400 m² to the debris and flies at 235 m/s.
- A reentry forecast is good to ±20% of its lead time.
- Sensor accuracy (1σ): telemetry 1.5 km, radar 2.0 km, space IR 2.5 km; trajectory prior 2.5 km.
- Sensor sites on the map are representative, placed for the picture (the infrared satellite is the geostationary slot nearest in longitude). The fusion uses each sensor's accuracy, not where it is.
- Costs: $105 per minute of delay, $0.85 per kg of fuel, 3.16 kg CO₂ per kg of fuel.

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
# Backend physics, risk model, conformal surrogate, reentry window, safety check, reentry watchlist, orbital breakups, conjunctions, scenarios, reroute decisions & space endpoints (65 tests, 5 files)
backend/.venv/bin/python -m pytest backend/tests -v

# Refetch the scenarios' archived winds (network, a few seconds; then retrain and recalibrate)
backend/.venv/bin/python backend/scripts/fetch_scenario_winds.py

# Retrain the surrogate and re-measure held-out coverage (~6 min)
backend/.venv/bin/python backend/scripts/train_surrogate.py

# Recalibrate the Monte Carlo engine's margin against independent runs (~2 min)
backend/.venv/bin/python backend/scripts/calibrate_mc_margin.py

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
| `T` | Space-time view: height is time |
| `G` | Globe |
| `S` | Satellites and tracked debris |
| `A` | Require controller approval before a band reopens |
| `C` | Follow the selected flight |
| `D` | Spotlight the closures: hide traffic and labels, frame the static footprint |
| `F` | Hide panels |
| `?` | Keyboard shortcuts and a suggested walkthrough |

The **guided tour** (book icon, top right) runs the story in nine stops. The Iberia reentry goes from the static closure to the forecast plan, the re-plan once the breakup is seen, the reopening and the independent check. Then a Caribbean launch breakup: the climb into the breakup, the winds by height drifting the debris, the footprint and the surface hazard area for ships, and the same breakup in worse weather on the ML surrogate. Each stop reads its numbers from the plan on screen.
