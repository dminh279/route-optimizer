# Reroute SG: Architecture

**In one sentence:** a small web server holds the "brain" that decides the fastest route using live LTA traffic. The browser (and later a phone app connected to the car's OBU) only shows things and asks the server questions.

---

## 1. The big picture

```
 ┌──────────────────────── BROWSER  (public/) ─────────────────────────┐
 │  SCREEN: map + sidebar + pretend drive                              │
 │  main.js ─ mapView.js ─ panel.js ─ drive.js ─ motion.js ─ api.js    │
 └───────────────────────────────▲──────────┬──────────────────────────┘
              SHARED (shared/): signalTiming.js (traffic-light rules), geo.js (map maths)
              used by BOTH the browser (countdowns, car) and the server (route timing)
                                 │  JSON    │  /api/routes, /api/reroute, ...
 ┌───────────────────────── SERVER  (server/) ─────────────────────────┐
 │  HTTP       the front door       app.js, http/api.js                │
 │  SERVICES   remember things      trafficService, reportStore, keys  │
 │  BRAIN      decide (pure logic)  core/: planner, scoring, speedIndex│
 │  ADAPTERS   talk to outside      adapters/: datamall, osrm, astar,  │
 │                                  nominatim, demo                    │
 └────────▲────────────────────────▲─────────────────────▲─────────────┘
          │                        │                     │
   LTA DataMall API         OSRM routing engine    Nominatim place search
 (speed bands, incidents,  (roads, candidate       (name / postal code
  floods)                   routes), OR our own     → position)
                            A* on a road graph file
                            (ROUTING_ENGINE=astar)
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
| **Shared** | `shared/` | Rules and maths both sides must agree on (when a simulated light is red/green; distances and bearings) | Pure, **no imports at all**, so it runs unchanged in Node and the browser (served at `/shared/…`) |
| **Adapters** | `server/adapters/` | Talks to DataMall and OSRM, converts their formats; loads our own road graph file (`astar.js`) | The **only** place that knows an outside service's format, or reads a data file |
| **Setup** | `server/index.js`, `server/config.js` | Builds the real parts and plugs them together | The only place that chooses real services vs fakes |

---

## 3. House rules (how we stick to this architecture)

1. **The browser only talks to our server.** It never calls DataMall or OSRM directly. This keeps the key private, and lets a future phone app reuse the same server.
2. **Outside services live in `adapters/` only.** An adapter converts the outside format into our own shapes (section 4), so nothing else ever sees LTA or OSRM field names.
3. **The Brain is pure.** Files in `core/` never fetch, read files or check the time. They get what they need as arguments, which is what makes them easy to test.
4. **All tunable numbers live in `core/settings.js`.** No magic numbers elsewhere. (Browser-only display knobs, like the drive's recheck timing, sit at the top of their own file.)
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
| **Report** | `id, kind ('jam' \| 'flood' \| 'closure'), lat, lon, createdAt` | `services/reportStore.js` |
| **Hazard** | `source, type, label, lat, lon, radiusM, delayS, detail` | `core/hazards.js` (from incidents + floods + reports) |
| **FaultyLight** | `alarmId, nodeId, type ('Blackout' \| 'Flashing Yellow'), lat, lon, maintenance, message` | `adapters/datamall.js` |
| **SignalHead** | `lat, lon` (one traffic-light head) | `adapters/datamall.js` (from the TrafficLight map layer) |
| **Junction** | `lat, lon, heads` (signal heads grouped within 40 m) | `core/junctions.js` |
| **Place** | `name, address, lat, lon` | `adapters/nominatim.js` |
| **Route** | `coords [[lon,lat]…], dist [m per piece], dur [s per piece]` (`dur` = normal-traffic time) | `adapters/osrm.js`, or `adapters/astar.js` |
| **ScoredRoute** | Route + `segTimes` (driving only, no light stops), `segBands, signals [{segIndex, alongM, axis, plan, expectedWaitS, liveSpeed, …}], hits, summary {lengthM, freeFlowS, withTrafficS, signalCount, signalWaitS, hazardDelayS, totalS}` | `core/scoring.js` |
| **SignalPlan** | `cycleS, greenS, amberS, offsetS, axes` (a simulated light timetable) | `core/signalPlan.js` |

---

## 5. How a request flows

### Planning a trip (A → B)
1. You pick A and B. `public/js/main.js` calls `api.routes(A, B)` → `POST /api/routes`.
2. `server/http/api.js` checks both points are in Singapore, then gets the current traffic from `trafficService` (speed lookup grid + incidents + floods) and the reports from `reportStore`, and turns them into one hazard list (`core/hazards.js`).
3. `core/planner.js → planRoutes`:
   - asks the routing engine for up to 3 alternatives: `adapters/osrm.js` by default, or our own `adapters/astar.js` with `ROUTING_ENGINE=astar` (section 7). OSRM's answers never change (normal-traffic weights), so the OSRM adapter **remembers** them for an hour: re-planning the same trip when traffic refreshes sends no request. Our own engine searches with live speeds, so it searches again (~0.2 s of CPU).
   - scores each one (`core/scoring.js`): every ~20 m piece is matched to an LTA link going the same direction (`core/speedIndex.js`); slow traffic makes the piece slower, and hazards the route runs into add minutes
     - **no double counting:** a slow-traffic hazard (accident, breakdown, faulty light) adds only the part of its estimated delay that LTA's live speed does *not* already show on the 1 km before it. "Avoid" hazards (floods, road blocks, closures) always count in full.
     - **reported jams are slow stretches**, not a fixed penalty (see "Jams" below).
     - **live coverage:** each route says what share of it has a live LTA speed (the rest uses normal-traffic times, so its estimate is less certain). The route cards show it.
   - if the best route still has a big problem, either a costly hazard (5+ min) **or a bad jam with no incident reported** (a 1.5 km stretch taking 3+ min longer than normal), it asks for two detours around the worst one, one on each side, **both at once**
   - detours and the closure search are **optional** requests: they share one 8 s time budget, and the same request is never sent twice in one round. If one fails or runs out of time, the answer says the search was incomplete.
   - removes duplicates and sorts fastest first
4. The server replies with the routes and `trafficVersion` (which traffic picture they were planned with). The page lists them and draws them. If you change A or B again before the answer comes, only the newest answer is shown.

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
- **Simulated phases.** LTA publishes **no live signal timings**, and Singapore's lights adapt to traffic (LTA's GLIDE system), so nobody outside LTA knows the real countdown. Each junction therefore gets a **simulated timetable** (`core/signalPlan.js`):
  - The timetable is "random but fixed": worked out from the junction's position, so it's the same every time, for everyone.
  - Round length depends on size: pedestrian crossings 60–90 s with cars green ~65% of the time; crossroads 90–120 s; big junctions 120–150 s.
  - Each crossroads direction gets 35–45% green. North–south and east–west alternate, with amber and all-red between them.
- **Shared rules (`shared/signalTiming.js`).** "Is this light red or green at time *t*, and for how long?" is one small pure file, used by both the server and the browser.
- **In route planning (`core/scoring.js`):**
  - Each junction within 25 m of the route gets a stop line (12 m before it) and the direction group you approach from. Expressways are skipped, since they have no lights; this also ignores junctions under flyovers.
  - The plan adds each light's **average** wait (R²/2C, which is ≈20 s at a normal crossroads), but only where the road has **no** live LTA speed. Live speed already includes waiting.
- **In the simulated drive (`public/js/motion.js`):**
  - The car drives up to each stop line and looks at the light. **Green → it drives through. Red or amber → it stops and waits until green.**
  - LTA's live speed on roads with lights already includes the *average* wait, so the server removes that average from the 300 m before each such light. The car then adds its own real stop.
  - The result: on average, the drive takes as long as the plan says.
- **Countdowns.** A coloured bubble with the seconds left sits on the current light (or every light on the route; see **⚙ Settings**), and a big panel in the map's corner shows the current light. They run on the car's clock: at 30× playback they count 30× faster, and when not driving they count in real time.
- **Faulty lights** (live, every 2 min) become hazards: a blackout costs 3 min, flashing yellow 2 min.
- **On the map:** junction dots in the nearby view, 🚦 dots along the chosen route, and framed 🚦 icons for faulty lights everywhere.

### Road closures (simulating a breakdown)
- **Placing them:**
  - While driving, **⛔ Close the road ahead** puts a closure on your route in front of the car: at least 1.5 km ahead, further at high playback speed. It then rechecks straight away.
  - **⛔ Closure** places one anywhere by hand. You can place as many as you like.
- **Closures are barriers, not delays.** A route through one is **blocked** (`summary.blocked`, with `barriers` saying where).
  - Route cards show **⛔ Closed**, and the car stops in front of a closure it can't get around.
  - LTA's own "Road Block" incidents are *not* barriers: they are often only some lanes, so they stay a big delay.
- **Searching around closures** (`planner.js → searchAroundClosures`). The public routing server can't be told "avoid this road", so when every candidate is closed the planner *steers* it:
  - It asks for routes passing 900 m to each side of the first closure.
  - Any that hit another closure get steered around that one too: up to 3 steps deep, at most 8 requests.
  - The first open route wins. Both sides are asked at the same time, and the whole search shares the 8 s budget for optional requests.
- **No open route found:** if no open route is found, the app says so, both when planning and while driving, and the car waits at the closure.
  - It's "we couldn't find one", not a proof, and the wording says so. If some of the search could not be done (the routing server failed or was too slow), the message says that too, instead of pretending the roads are all closed. Our own A* engine (section 7) could simply remove closed roads from its graph, which would make "no way" certain; that is not built yet.
- **Lifting a closure:** click a ⛔ and choose **Lift this closure** (`DELETE /api/reports?id=…`). The trip is re-planned, or a waiting car rechecks at once and drives on if the road is open.
- **Where the car stops:** where the route *enters* the closure's 40 m circle, worked out exactly, even in the middle of a long piece of road (OSRM pieces on straight roads can be hundreds of metres).
- **Starting inside a hazard's circle** (a car right next to a closure, or already in a jam): the route may drive **away** from it freely, but if it heads further **in** (≥ 10 m closer to the centre than the start), the closure blocks it right there, so the car stays put. Leaving the circle and coming back later counts as running into it.

### Jams (a road suddenly getting slow)
- **Real jams** come from LTA's live speeds (updated every 5 min). They slow the car down on that road, and when the data changes, a driving car looks for a faster way.
- **Reported jams** (🚗 Jam, or **🚗 Jam ahead** while driving) are **slow stretches of road**, much as Google treats a jam as slow road rather than a fixed penalty: the 500 m before the reported spot crawl at 8 km/h (`settings.reports.jam.crawl`). `scoring.js → crawlThroughJams`:
  - finds where the route passes the spot, and gives every piece of road in the 500 m before it a crawling driving time. Never faster than it already was, so a road LTA already shows crawling adds nothing extra, and two reports on one queue don't count twice;
  - the jam's delay is the extra time that adds (≈ 3 min on a 60 km/h road), shown on the route card ("Passes: Reported jam (+3 min)"), and the stretch is drawn red;
  - the route also lists where the car crawls (`jams: [{ fromM, toM }]`), so the speedometer can say **"Slowing down: jam ahead"** and **"Crawling: reported jam"**.
- Because the planner and the car use the same slow times, the car really crawls, and the drive takes as long as the plan says (tested: within 15%).
- **Rerouting:** a new jam changes the traffic picture, so a driving car looks for a faster way at once. It switches only if going round saves at least 1 minute; otherwise it stays and crawls through. When a switch is offered (Auto-reroute off), the car already uses the fresh timings, so **Keep** means it really drives into the jam.
- Limit: a long piece of road that is only partly in the queue is slowed as a whole, in proportion. So at the queue's two ends the car may move a little faster than 8 km/h.

### Driving physics (the simulated car, `public/js/motion.js`)
Every 0.1 s of simulated time the car works out the speed it **may** go, then speeds up or slows towards it, never faster than a real car can.
- **The allowed speed is the lowest of:**
  - your **Top speed** slider (20–110 km/h, remembered in the browser);
  - the **live traffic speed** on this stretch (from LTA, via the server's driving times);
  - the **safe speed for the next bend**: v = √(3 m/s² × radius). The radius comes from how sharply the road turns at each corner point, and a turn is assumed to happen within at most 40 m. A 90° junction turn comes out at ≈ 20–30 km/h, while gentle curves don't matter;
  - **zero at a stop point**: a red/amber light's stop line or a closed road, approached with smooth braking.
- **Speed plan for bends.** A backwards pass over the route works out how fast the car may be at each corner so it can still brake in time for every bend after it. This is why it slows *before* a bend, not in it.
- **Speeding up:** 2.5 m/s² from standstill, fading as speed rises (a = 2.5 × (1 − v / 180 km/h)), so speed builds up progressively on a straight.
- **Slowing down:** planned at a comfortable 2.5 m/s². Up to 6 m/s² only if something appears suddenly, like a closure placed just ahead.
- **Traffic lights:** if the light ahead is red or amber, the car plans to stop at the line. If it turns green first, it carries on. On green, once the car is too close to stop comfortably, it **commits** and drives through, as a real driver would at amber.
- **Speedometer:** the sidebar shows the speed, a bar up to your top speed, and **why**: "Speeding up", "Slowing for a bend", "Keeping to the traffic speed", "Slowing down: jam ahead", "Crawling: reported jam", "Braking for a red light", etc.
- **Playback vs top speed:** *Playback* (1×–120×) makes the simulation run faster; *Top speed* is how fast the driver is willing to go.
- **Planned vs simulated time:** the server's route time uses traffic speeds and average light waits. The simulated drive adds the time spent speeding up and braking, so it usually takes a little longer than planned.

### Rerouting while driving
1. `public/js/drive.js` moves the car along the route (via `motion.js`) at the chosen playback speed (1×–120×, changeable while driving), with the driving physics above. The map can **follow the car**; dragging the map pauses that. Every 3 simulated minutes (at most every 5 s and at least every 60 s of real time), and right away when traffic or reports change, it sends `POST /api/reroute` with the car's position, **the part of the route still ahead**, and the `trafficVersion` it last looked with.
2. `core/planner.js → decideReroute` re-scores that remaining part with the newest traffic.
   - It plans fresh routes from the car's position **only if something changed** since the last look (a feed was re-downloaded, or a report was added, lifted or expired), **or just after the car took a new route**: for 3 rechecks after a switch, or after starting on a planned detour, the page sends no traffic version, which means "look anyway". Otherwise it only re-times the road ahead: ~2 ms, nothing sent to OSRM.
   - **Why this rule (measured).** 8 trips across the island, each driven 5 ways on the same frozen live traffic and the same OSRM answers, timed with the current scoring (accidents not counted twice). Night-time traffic, so few natural jams.

     | Rule | Traffic unchanged: searches / OSRM requests / better routes found | Accident reported 3 min in: searches / requests / total trip time |
     |---|---|---|
     | Look at every recheck (before the review fixes) | 83 / 91 / **0** | 94 / 122 / 298.0 min |
     | Look only when traffic changed | 0 / 8 / 0 | 8 / 32 / 303.4 min (2 trips 2.5–3 min slower) |
     | Changed, or a problem still ahead | 0 / 8 / 0 | 18 / 44 / 303.4 min |
     | **Changed, or 3 rechecks after taking a new route** (used) | 0 / 8 / 0 | 26 / 52 / **298.0 min** |

     With quiet traffic, looking again found nothing better in 83 rechecks. With an accident, the only extra wins came 1–2 rechecks after the car switched onto a detour: a detour is forced through a point ~1.2 km beside the problem, and once the car is past the problem, a fresh look finds a straighter road (3.4 and 4.5 min saved). So the rule looks again exactly then. Server CPU is not the cost (1–7 ms per recheck either way); the cost is requests to the free OSRM server, which allows one per second.
   - The old version's "stricter" feeling at high playback speed came from the first rule: at 120×, a whole drive fits inside one 2–5 minute traffic refresh, so traffic "never changes" during it. The scoring changes (no double counting) did not make it switch less in these tests: with the same looking rule, old and new scoring made the same switches.
   - It says **switch** only if the best new route saves at least 1 minute (or the current one is closed). It also gives the reason ("avoids Accident").
3. The page switches straight away (with "Auto-reroute" ticked) or asks you first.
4. **Taking over a new route** (`motion.js → continueOn`): the car keeps driving while the server thinks (at 120×, 2 s of waiting is 4 simulated minutes). So the new route takes over from where the car **really** is when the answer arrives, at its real speed and clock: nothing is replayed, it doesn't jump, and its red-light stops are not counted twice. If the car has already driven past the turn the new route takes (a slow answer, or **Switch** clicked long after it was offered), the switch is refused, and it looks again from the car's real position.

### Hosted online (Render)
`render.yaml` tells Render how to run the app. On Render (which always sets `RENDER=true`), or with `HOSTED=true`, the app switches to **hosted mode** (`server/config.js`):
- **Listens for everyone** (`0.0.0.0`, as Render requires) instead of only this computer.
- **Key box off.** The key comes from Render's secret settings; `POST /api/key` answers 403, and the page hides the box.
- **Changes only from the app's own address** (its Render address, `PUBLIC_URL`, or the address the request came to). A page on another site, even `localhost`, is refused.
- **Private reports** (`reportStore.js → createReportBook`). Each browser sends a random id (`x-visitor-id`, made in `public/js/api.js`) and gets its own report list, so a visitor trying closures only changes their own routes. On your own computer reports stay shared.
- **Request limits** (`lib/rateLimit.js`, numbers in `settings.hosted`): per visitor per minute (routing 30, search 10, reports 20, other 120), and for all visitors together (routing 150, search 40), so nobody can get the free OSRM and OpenStreetMap services to block the app. Too many → HTTP 429 with a clear message.
- **`GET /api/health`** answers at once and downloads nothing, for Render's health checks.
- `CONTACT_EMAIL` (optional) is added to place-search requests, as OpenStreetMap's rules ask.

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
| No live signal timing anywhere in DataMall, and Singapore's lights are adaptive | DataMall guide | Simulated, fixed timetables per junction. Planning uses their average wait; the drive uses their red/green phases. |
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

1. **Path finding: OSRM (default).** OSRM does not use plain A*. It uses one of two Dijkstra-based methods with heavy pre-processing: **Contraction Hierarchies** (CH) or **Multi-Level Dijkstra** (MLD). The pre-processing makes each query take milliseconds, even for a whole continent. Which of the two the public demo server runs isn't documented. The catch: **OSRM's road weights are normal-traffic speeds**, fixed during pre-processing. It does not know about today's jam.
2. **Live traffic: our Brain (`core/planner.js`).**
   - **Generate:** take OSRM's 1–4 candidate routes.
   - **Re-score:** time every ~20 m piece with live LTA speeds, then add hazard delays.
   - **Perturb:** if the best route hits a big problem (a costly hazard, or a bad jam that OSRM's normal-traffic alternatives didn't avoid), force detours on each side of the worst one and keep any that are better. This is a small **local-search** step: take the current best answer, nudge it, and keep the nudge if it improves.

**Limit of this approach:** the truly fastest route under today's traffic might not be among OSRM's candidates. Two ways to fix it:

| Option | How | Trade-off |
|---|---|---|
| **A. Our own road graph + A\*** (**built**: `ROUTING_ENGINE=astar`) | Singapore's roads from OpenStreetMap, built once into a graph file (`npm run build-graph`). The server runs A* with **live speeds as road times**. The estimate of time left is straight-line distance ÷ top speed. | Live traffic shapes the search itself, with no outside service and no 1-request-per-second rule. We handle one-ways, turn restrictions and matching LTA links to roads ourselves. It costs our own CPU and memory. |
| **B. Self-hosted OSRM with MLD** | Run OSRM yourself and feed it LTA speeds every 5 min (`osrm-customize` with a segment-speed file). MLD is designed for quick weight updates. | Battle-tested routing, but needs Docker and the same LTA-to-OSM matching. |

Either one is a new adapter with the same `route(points, options)`; the Brain's planner and scoring stay the same, and judge both engines' routes the same way.

### Option A in detail (`ROUTING_ENGINE=astar`)
| Part | File | What it does |
|---|---|---|
| Map file reader | `lib/osmPbf.js` | Reads OpenStreetMap's `.osm.pbf` extract format (protocol buffers + zlib; no packages) |
| Building the graph | `scripts/build-road-graph.js` → `core/roadGraph.js` | Car roads and their directions. Normal speed = 80% of the limit. Junctions become nodes; the road between two junctions is one piece with its full shape. Traffic lights are counted, bollards block. Turn restrictions become **banned moves**. Roads are cut at the Malaysian border, and only the main network is kept. Private roads are kept but cost 10 min to drive onto (only for reaching a place on them). Saved as typed arrays, gzipped: `data/sg-road-graph.bin.gz`, 5.4 MB. |
| Live road times | `core/liveWeights.js` | Once: every main-road stretch, each way, is matched to the LTA link under it. This is the same rule as `speedIndex.find`, checked in 25 m slices, and remembered by LTA link ID. Each speed-band download: road time = normal time made slower where LTA says so, plus 15 s per traffic light only where there is no live speed. About 20 ms. |
| The search | `core/astar.js` | A* over **directed edges** (a road driven one way), so banned turns, U-turns (dead ends only) and turn costs are exact. Right turns cost more: we drive on the left. Each move's cost is worked out once at start. Points snap to the nearest road (2 km max). Alternatives use the **penalty method** (re-search with the found route's roads made 1.5× slower). Via points: each leg sets off the way the last arrived. |
| The adapter | `adapters/astar.js` | The same interface and route shape as `osrm.js`. It asks for the current speed lookup on each request; matching runs in small background steps, with normal speeds until it is done. |

**Measured** (details in [ROUTING-ENGINES.md](ROUTING-ENGINES.md)). On 34 trips with a saved weekday-afternoon traffic picture, judged by the app's own scoring:
- **Ordinary traffic:** about level with OSRM: mean 25.6 vs 26.1 min. 6 trips were over a minute faster (up to 10 min), 6 over a minute slower (up to 2.2 min).
- **Simulated PIE jam:** mean 26.1 vs 33.3 min, up to 92 min faster.
- **Cost:** +49 MB memory, ~0.2 s CPU per plan on a PC (probably ~2 s on Render's free 0.1 CPU), 0.8–2 s one-off CPU to match LTA links.

OSRM stays the default until A* has been used for a while.

---

## 8. Where future features plug in

| Future feature | What to add or change | What stays the same |
|---|---|---|
| **Phone app with the OBU SDK** | A new Android/iOS app (Kotlin/Swift, LTA's sample apps are on GitHub) that calls `/api/routes` + `/api/reroute` with real GPS, and posts OBU traffic messages as hazards | All of the server |
| Routing with live traffic inside the search (A\*) | **Done** (option A, `ROUTING_ENGINE=astar`); option B is the alternative | Scoring, planner, Screen |
| Closed roads removed from the search | `adapters/astar.js` takes the closures and gives their roads Infinity time | Scoring, Screen |
| OneMap place search (official SG addresses) | A `onemap.js` adapter with the same `search(query)`, plus the account token in `.env` | Everything else |
| Your own routing server (no rate limits) | Run OSRM with Singapore OpenStreetMap data, set `ROUTING_URL` in `.env`, or use our own A* (`ROUTING_ENGINE=astar`) | Everything else |
| A different routing engine (Valhalla, GraphHopper) | A new file in `adapters/` with the same `route(points, options)` function | Brain, Services, Screen |
| ERP cost in route choice | An adapter that reads the ERP static dataset, plus a cost in `scoring.js` | Screen, HTTP |
| More DataMall feeds (road works, faulty traffic lights, VMS) | Converter in `datamall.js`, new source in `hazards.js`, a delay in `settings.js` | Planner, Screen |
| Saving reports in a database | Replace the inside of `reportStore.js` | Everything else |
| Real users / hosting online | **Done for a demo:** hosted mode (below). Still needed for SHARED reports online: accounts, and a database | Brain, Adapters |

---

## 9. Known limits (honest list)

- **OSRM (the default) picks candidate routes using normal-traffic speeds.** Live traffic only re-ranks them (section 7). With `ROUTING_ENGINE=astar` live speeds shape the search, but:
  - the search counts traffic lights from OpenStreetMap tags (15 s each), while the scoring that judges routes uses LTA's light junctions, so the two sometimes disagree (OSRM's pick scored up to 2.2 min better on some trips);
  - it costs our own CPU: ~0.2 s per plan on a PC, probably ~2 s on Render's free plan, and visitors share it;
  - its map is only as new as the last `npm run build-graph`. Points more than 2 km from a road get no route. Turn restrictions "via a road" (8,693 in Singapore) are not used yet;
  - 23% of LTA's trusted links match no road in the graph, so those stretches are searched with normal speeds.
- **The OSRM demo server is for testing only.** It is run by FOSSGIS volunteers (routing.openstreetmap.de), and its rules are: say which app you are (a real User-Agent), at most **one request per second**, show the map attribution with a "fix the map" link. The adapter follows all three: requests take turns at least 1 s apart (across all visitors; a queue longer than 10 s is refused with a "busy" message), every request carries `RerouteSG/1.0 (+contact or the app's web address)`, and the page footer has the links. It can still refuse us, for example when a cloud host's shared address has been blocked because of other apps. When a request fails, the error (and the server log) gives the real reason (`ECONNREFUSED`, `ENOTFOUND`, …). Use your own routing server for anything serious.
- **Traffic-light phases are simulated**, not real: the countdowns show a realistic timetable, not what the real light is doing. A route through a junction on a non-expressway flyover may count a light it doesn't actually stop at.
- **Nominatim's free service allows about 1 search per second**, and its coverage of building names is less complete than OneMap's.
- **Incidents have no direction field.** An incident on the other side of an expressway (within 30 m) is still counted. The direction is only in the message text ("towards Tuas"), which we don't read yet.
- **Delay values are estimates** (`incidentDelayS` in `settings.js`), not measured. They are not added on top of a queue LTA already measures, but they have never been checked against real trip times: that would need recorded traffic and recorded trips.
- **"No open route found" is not a proof.** The closure search tries at most 8 detours in 8 s.
- **Road matching is approximate:** an LTA link counts if it is within 25 m and points the same way (within 40°). Two parallel roads going the same way can be mixed up. Matching LTA links to OpenStreetMap roads once (needed for option A or B in section 7) would fix this.
- **Reports are kept in memory**, so restarting the server clears them.
- **On your own computer**, the server only listens on 127.0.0.1, changes (key, reports) are refused from other websites, and reports are shared by everyone using it.
- **Hosted online**, reports are private to each browser (no crowdsourcing yet: shared reports would need accounts so strangers can't close roads for everyone). Request limits count visitors by the first address in `X-Forwarded-For`, which Render does not document and a visitor could fake; the overall limit for all visitors together still protects the free outside services.
- **The free Render plan** sleeps after 15 minutes without visitors; the next visitor waits about a minute, plus the traffic load. It has 0.1 CPU: a full traffic load is ~2 s of CPU time on a PC (measured), so ~20–30 s there, and the app is sluggish for several seconds during each 5-minute refresh. Memory: ~250–310 MB of 512 MB. Reports and remembered routes are lost whenever it restarts.
- **Traffic refreshes pause while the tab is hidden**, so a forgotten tab doesn't keep the server downloading from DataMall. Coming back to the tab refreshes at once.
