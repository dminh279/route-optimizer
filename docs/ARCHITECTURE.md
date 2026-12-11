# Reroute SG: Architecture

**In one sentence:** a small web server holds the "brain" that decides the fastest route using live LTA traffic. The browser (and later a phone app connected to the car's OBU) only shows things and asks the server questions.

---

## 1. The big picture

```
 ┌──────────────────────── BROWSER  (public/) ─────────────────────────┐
 │  SCREEN: map + sidebar + pretend drive                              │
 │  main.js ─ mapView.js ─ panel.js ─ drive.js ─ api.js                │
 └───────────────────────────────▲──────────┬──────────────────────────┘
                                 │  JSON    │  /api/routes, /api/reroute, ...
 ┌───────────────────────── SERVER  (server/) ─────────────────────────┐
 │  HTTP       the front door       app.js, http/api.js                │
 │  SERVICES   remember things      trafficService, reportStore, keys  │
 │  BRAIN      decide (pure logic)  core/: planner, scoring, speedIndex│
 │  ADAPTERS   talk to outside      adapters/: datamall, osrm,         │
 │                                  nominatim, demo                    │
 └────────▲────────────────────────▲─────────────────────▲─────────────┘
          │                        │                     │
   LTA DataMall API         OSRM routing engine    Nominatim place search
 (speed bands, incidents,  (roads, candidate       (name / postal code
  floods)                   routes)                 → position)
```

Think of a restaurant:
- **Screen (browser):** the waiter. Takes your order, brings the food, never cooks.
- **HTTP:** the counter between the dining room and the kitchen.
- **Services:** the fridge and the order board. They keep things fresh and remembered.
- **Brain:** the chef. Decides, using only the ingredients handed to them.
- **Adapters:** the suppliers' delivery doors. Each one knows one supplier (LTA, OSRM) and unpacks deliveries into the kitchen's standard containers.

---

## 2. The layers, and the one rule each must follow

| Layer | Folder | What it does | Its rule |
|---|---|---|---|
| **Screen** | `public/` | Draws the map and sidebar, runs the pretend drive | Never decides which route is best. It asks the server. |
| **HTTP** | `server/app.js`, `server/http/` | Turns web requests into calls and replies, checks input | Stays thin: check input → call Brain/Services → shape the reply |
| **Services** | `server/services/` | Keeps traffic fresh, stores reports, handles the key | The only place that holds state (memory, `.env`) |
| **Brain** | `server/core/` | Scores routes, picks the best, decides when to reroute | **Pure**: no internet, no files, no clock. Everything comes in as arguments. |
| **Adapters** | `server/adapters/` | Talks to DataMall and OSRM, converts their formats | The **only** place that knows an outside service's format |
| **Setup** | `server/index.js`, `server/config.js` | Builds the real parts and plugs them together | The only place that chooses real services vs fakes |

---

## 3. House rules (how we stick to this architecture)

1. **The browser only talks to our server.** It never calls DataMall or OSRM directly. This keeps the key private, and lets a future phone app reuse the same server.
2. **Outside services live in `adapters/` only.** An adapter converts the outside format into our own shapes (section 4), so nothing else ever sees LTA or OSRM field names.
3. **The Brain is pure.** Files in `core/` never fetch, read files or check the time. They get what they need as arguments, which is what makes them easy to test.
4. **All tunable numbers live in `core/settings.js`.** No magic numbers elsewhere.
5. **Parts are passed in, not created inside** ("dependency injection"). `index.js` passes the real parts; tests pass fakes.
6. **Every behaviour gets a test in `test/`.** `npm test` must pass before a change is done.
7. **Every file starts with an "IN PLAIN ENGLISH" header**, and long blocks get a short comment saying what they do and why.
8. **No build step and no npm packages** unless clearly needed. Plain JavaScript that runs as-is in Node and the browser.

---

## 4. The shared shapes (the "contract" between layers)

Everything passed between layers uses these simple objects:

| Shape | Fields | Made by |
|---|---|---|
| **RoadSpeed** | `id, roadName, category, band, speedKmh, startLat, startLon, endLat, endLon` | `adapters/datamall.js` |
| **Incident** | `type, lat, lon, message` | `adapters/datamall.js` |
| **Flood** | `lat, lon, radiusKm, headline, description, severity, expires` | `adapters/datamall.js` |
| **Report** | `id, kind ('jam' \| 'flood'), lat, lon, createdAt` | `services/reportStore.js` |
| **Hazard** | `source, type, label, lat, lon, radiusM, delayS, detail` | `core/hazards.js` (from incidents + floods + reports) |
| **FaultyLight** | `alarmId, nodeId, type ('Blackout' \| 'Flashing Yellow'), lat, lon, maintenance, message` | `adapters/datamall.js` |
| **SignalHead** | `lat, lon` (one traffic-light head) | `adapters/datamall.js` (from the TrafficLight map layer) |
| **Junction** | `lat, lon, heads` (signal heads grouped within 40 m) | `core/junctions.js` |
| **Place** | `name, address, lat, lon` | `adapters/nominatim.js` |
| **Route** | `coords [[lon,lat]…], dist [m per piece], dur [s per piece]` | `adapters/osrm.js` |
| **ScoredRoute** | Route + `segTimes, segWaits, segBands, signals, hits, summary {lengthM, freeFlowS, withTrafficS, signalCount, signalWaitS, hazardDelayS, totalS}` | `core/scoring.js` |

---

## 5. How a request flows

### Planning a trip (A → B)
1. You pick A and B. `public/js/main.js` calls `api.routes(A, B)` → `POST /api/routes`.
2. `server/http/api.js` checks both points are in Singapore, then gets the current traffic from `trafficService` (speed lookup grid + incidents + floods) and the reports from `reportStore`, and turns them into one hazard list (`core/hazards.js`).
3. `core/planner.js → planRoutes`:
   - asks the routing engine (`adapters/osrm.js`) for up to 3 alternatives
   - scores each one (`core/scoring.js`): every ~20 m piece is matched to an LTA link going the same direction (`core/speedIndex.js`); slow traffic makes the piece slower, and nearby hazards add minutes
   - if the best route still hits a costly hazard (5+ min), it asks for two detours, one passing on each side of it
   - removes duplicates and sorts fastest first
4. The server replies with the routes. The page lists them and draws them.

### Choosing A and B
- **Search:** type a name, address or postal code and press Enter → `GET /api/search` → `adapters/nominatim.js` (Singapore only, max 1 request/second, cached). Pick a result.
- **📍 or click on the map:** the point is named with `GET /api/place`. That uses the nearest LTA road link from the road-name directory (`core/linkGrid.js`), so no outside service is needed: "Near Burghley Drive".
- **Drag a pin:** same as a map click.

### Traffic shown: whole island vs nearby
- **Whole island** (`GET /api/traffic`): expressways and main roads that are much slower than usual, about 11,000 links. About 157 KB downloaded (736 KB unpacked).
- **Nearby only** (`GET /api/traffic?near=lat,lon&radiusKm=3`): every trusted road within 3 km of the car, or of A when not driving, at all speeds. Typically 7–20 KB. It re-centres when the car is 1.5 km from the centre.
- Either way, **route decisions use the whole island on the server**. Nearby only changes what the device downloads and draws.

### Traffic lights
- **Where they come from:** once a day, `datamall.js` downloads LTA's *TrafficLight* map layer. It asks DataMall for a 15-minute download link, fetches a ~1.6 MB zip, reads the shapefile with `lib/zip.js` + `lib/shapefile.js`, and converts SVY21 to lat/lon with `core/svy21.js`. That gives **45,093 signal heads**, which `core/junctions.js` groups into **~4,000 junctions**.
- **In route timing (`core/scoring.js`):** a junction counts if the route passes within 25 m, except on expressways (no lights there, and it avoids flyovers over junctions). Where the road has **no** live LTA speed, an expected **20 s wait** is added (Webster's average delay for a ~120 s cycle with ~40% green). Where it **has** live speed, the wait is already in the measured speed, so nothing is added: no double counting.
- **Faulty lights** (live, every 2 min) become hazards: a blackout costs 3 min, flashing yellow 2 min.
- **On the map:** junction dots in the nearby view, 🚦 dots along the chosen route, and framed 🚦 icons for faulty lights everywhere.
- **Not available from LTA:** live signal timing (when a light turns green). The 20 s is an average, not a prediction.

### Rerouting while driving
1. `public/js/drive.js` moves the car along the route at the chosen playback speed (1×–120×, changeable while driving), stopping for the expected wait at traffic lights. The map can **follow the car**; dragging the map pauses that. Every 3 simulated minutes (at most every 5 s and at least every 60 s of real time), and right away when traffic or reports change, it sends `POST /api/reroute` with the car's position and **the part of the route still ahead**.
2. `core/planner.js → decideReroute` re-scores that remaining part with the newest traffic, plans fresh routes from the car's position, and says **switch** only if the best new route saves at least 1 minute. It also gives the reason ("avoids Accident").
3. The page switches straight away (with "Auto-reroute" ticked) or asks you first.

---

## 6. Why this design fits our data

These choices come straight from the two LTA guides and from the live data we pulled with your key:

| What we found | Where it comes from | What the design does about it |
|---|---|---|
| Each DataMall call returns at most 500 records; use `$skip` for more | DataMall guide, "API Response Size" | `datamall.js` pages automatically, 8 pages at a time |
| Speed bands = **143,787 road links** (288 pages, ~4 s to download) | Live data | Downloaded once per 5 min **on the server**. The browser only gets ~11,000 links worth drawing, or just its 3 km area. |
| DataMall **ignores `$filter`**, so it cannot send "only nearby" or "only expressways" | Tested live | The server must download everything. Saving happens between server and device (nearby view + gzip). |
| DataMall replies are gzip-compressed: one page is 102.8 KB raw → 9.7 KB sent | Tested live | A full refresh costs ~2.8 MB, only while someone uses the app. Our own replies are gzip-compressed too. |
| Traffic lights: Faulty Traffic Lights (live, SVY21 X/Y) and the TrafficLight map layer (zipped shapefile, SVY21, 45,093 heads) | DataMall guide 2.14, 2.22, Annex E; tested live | Own zip/shapefile readers and SVY21 converter (no packages). Checked: converted junctions sit a median 2.5 m from LTA road links. |
| No live signal timing anywhere in DataMall | DataMall guide | Lights add an average expected wait, only where live speed is unknown |
| OneMap (Singapore's official map) search now needs an account token | Tested live (HTTP 401) | Place search uses Nominatim (OpenStreetMap) and follows its rules: ≤1 request/s, search on Enter (no search-as-you-type), results cached |
| Update frequency: speed bands 5 min, incidents 2 min, floods 3 min | DataMall guide | `trafficService` refreshes each feed on that schedule (`settings.refreshMinutes`) |
| LTA renames fields between versions (Band → SpeedBand, RoadID → EventID, v2/v3/v4 URLs) | DataMall guide, change log | All LTA field names are in one adapter file |
| Small roads (categories 4–5) read 0–29 km/h even at midnight; median link only 27 m | Live data | Only expressways, main/arterial roads, slip roads and tunnels are trusted for timing (`trustedRoadCategories`) |
| Each direction of a road is a separate link | Speed band start/end points | Matching checks direction, so a jam on the other side is ignored |
| PUB's flood `circle` radius is a broadcast radius, "NOT indicative of the extent of the flooding" | DataMall guide, Flood Alerts | A minimum 120 m avoid-zone, and a big (30 min) penalty |
| **ERP Rates API was removed** (now a static dataset on the DataMall portal) | DataMall guide, change log | ERP pricing would need a downloaded file, not a live feed. Listed as a future adapter. |
| The OBU SDK runs only inside **Android/iOS apps**, over Bluetooth, one connection per OBU, and the phone must be registered on LTA's e-Services portal | OBU SDK guide, sections 1–3 | The Brain lives on the **server**, not in the browser, so a future phone app can call the same `/api/routes` and `/api/reroute` |
| The OBU sends traffic messages (TDCID: jams ahead, travel times), speed every second, and ERP charges | OBU SDK guide, 1.10 and 3.8 | OBU traffic messages can become one more hazard source in `hazards.js`, and real OBU speed and GPS can replace the pretend drive |

---

## 7. Which algorithm finds the route?

Two parts work together:

1. **Path finding: OSRM.** OSRM does not use plain A*. It uses one of two Dijkstra-based methods with heavy pre-processing: **Contraction Hierarchies** (CH) or **Multi-Level Dijkstra** (MLD). The pre-processing makes each query take milliseconds, even for a whole continent. Which of the two the public demo server runs isn't documented. The catch: **OSRM's road weights are normal-traffic speeds**, fixed during pre-processing. It does not know about today's jam.
2. **Live traffic: our Brain (`core/planner.js`).**
   - **Generate:** take OSRM's 1–4 candidate routes.
   - **Re-score:** time every ~20 m piece with live LTA speeds, then add hazard delays.
   - **Perturb:** if the best route hits a big problem, force detours on each side of it and keep any that are better. This is a small **local-search** step: take the current best answer, nudge it, and keep the nudge if it improves.

**Limit of this approach:** the truly fastest route under today's traffic might not be among OSRM's candidates. Two ways to fix it:

| Option | How | Trade-off |
|---|---|---|
| **A. Our own road graph + A\*** | Download Singapore's roads from OpenStreetMap, build a graph in the server, and run A* with **live speeds as edge weights**. The heuristic is straight-line distance ÷ top speed. | Live traffic shapes the search itself. Singapore is small enough for fast queries. But we must handle turn restrictions and one-ways ourselves, and match LTA links to graph edges. |
| **B. Self-hosted OSRM with MLD** | Run OSRM yourself and feed it LTA speeds every 5 min (`osrm-customize` with a segment-speed file). MLD is designed for quick weight updates. | Battle-tested routing, but needs Docker and the same LTA-to-OSM matching. |

Either one would be a new adapter. The Brain's scoring and the rest of the app stay the same.

---

## 8. Where future features plug in

| Future feature | What to add or change | What stays the same |
|---|---|---|
| **Phone app with the OBU SDK** | A new Android/iOS app (Kotlin/Swift, LTA's sample apps are on GitHub) that calls `/api/routes` + `/api/reroute` with real GPS, and posts OBU traffic messages as hazards | All of the server |
| Routing with live traffic inside the search (A\*) | Option A or B in section 7, as a new adapter | Scoring, planner, Screen |
| OneMap place search (official SG addresses) | A `onemap.js` adapter with the same `search(query)`, plus the account token in `.env` | Everything else |
| Your own routing server (no rate limits) | Run OSRM with Singapore OpenStreetMap data, set `ROUTING_URL` in `.env` | Everything else |
| A different routing engine (Valhalla, GraphHopper) | A new file in `adapters/` with the same `route(points, options)` function | Brain, Services, Screen |
| ERP cost in route choice | An adapter that reads the ERP static dataset, plus a cost in `scoring.js` | Screen, HTTP |
| More DataMall feeds (road works, faulty traffic lights, VMS) | Converter in `datamall.js`, new source in `hazards.js`, a delay in `settings.js` | Planner, Screen |
| Saving reports in a database | Replace the inside of `reportStore.js` | Everything else |
| Real users / hosting online | HTTP layer (accounts, HTTPS), and the key moves to server environment settings | Brain, Adapters |

---

## 9. Known limits (honest list)

- **OSRM picks candidate routes using normal-traffic speeds.** Live traffic only re-ranks them (section 7).
- **The OSRM demo server is for testing only.** It is rate-limited and may be slow or refuse requests. Use your own for anything serious.
- **Traffic-light waits are averages.** A route through a junction on a non-expressway flyover may count a light it doesn't actually stop at.
- **Nominatim's free service allows about 1 search per second**, and its coverage of building names is less complete than OneMap's.
- **Incidents have no direction field.** An incident on the other side of an expressway (within 30 m) is still counted. The direction is only in the message text ("towards Tuas"), which we don't read yet.
- **Delay values are estimates** (`incidentDelayS` in `settings.js`), not measured.
- **Reports are kept in memory**, so restarting the server clears them.
- **The pretend drive runs 30x real time** and rechecks every 15 real seconds (about 7.5 simulated minutes).
