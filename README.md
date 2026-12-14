# Reroute SG

Picks the fastest driving route in Singapore using **live LTA DataMall traffic** (speed bands, incidents, PUB flood alerts) plus jams and floods reported by drivers, and reroutes during a (simulated) drive.

How it is built, and the rules for changing it: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## Run it

You need **Node.js 21.7 or newer** (check with `node -v`). There is nothing to install: the app uses no npm packages.

```powershell
cd $HOME\Documents\route-optimizer
npm start
```

Then open **http://localhost:3000**. Stop the server with `Ctrl+C`.

While editing code, `npm run dev` restarts the server automatically whenever you save a file.

### Your DataMall key
Do either one:
- **In the app:** open the **DataMall key** box, paste the key and click **Save**. It is checked with DataMall first.
- **In `.env`** (not `.env.example`!): `DATAMALL_ACCOUNT_KEY=yourKeyHere`, with no quotes or spaces, then restart the server.

Without a key the app runs on a few demo items marked "(demo)".

### Our own routing engine (optional)
By default, routes come from the free public OSRM server, which only knows normal-traffic speeds and allows one request per second. The app can instead find routes **itself**: A* on Singapore's road graph, with **LTA's live speeds** shaping the search.
```powershell
npm run build-graph
```
This downloads Singapore's OpenStreetMap roads once (~38 MB, into `data/osm/`) and writes `data/sg-road-graph.bin.gz` (~5 MB, ~15 s). Then add `ROUTING_ENGINE=astar` to `.env` and restart. The terminal says **"Routing engine: A* on our own road graph (live speeds)"**. How it works and how it compares with OSRM, with measurements: **[docs/ROUTING-ENGINES.md](docs/ROUTING-ENGINES.md)**. To get newer roads later: `npm run build-graph -- --download`.

---

## Test it

### Automated tests (no internet or key needed)
```powershell
npm test
```
143 tests check, among other things:
- slow traffic makes a route slower
- a jam on the other side of the road is ignored
- small roads are not trusted
- accidents add delay
- a road block makes the app choose a clear route
- detours are tried
- the "switch route?" decision is right
- DataMall records are read correctly, including paging with `$skip`
- place search stays in Singapore, waits ≥1 s between requests, and uses its cache
- the nearby view only sends what is near the point
- clicked points are named after the nearest road
- big replies are compressed
- Singapore grid (SVY21) positions convert correctly, LTA's zipped traffic-light map is read, and signal heads group into junctions
- traffic lights add waiting time only where there is no live speed, and never on expressways; faulty lights become hazards
- simulated lights go green → amber → red with correct countdowns, crossing directions never both get green, and the average-wait formula matches random arrivals
- the car drives through on green, stops on red, waits exactly until green, and reports how far the next light is
- closures block routes, the planner searches around them, "no open route found" is reported when it can't (and says so when part of the search failed), a single closure can be lifted, and the car stops where the road enters the closure
- a car starting right next to a closure may drive away from it but not into it
- a hazard's queue that LTA's live speed already shows is not counted twice; live-speed coverage is reported per route
- a bad jam with no incident reported still triggers detours; optional requests share one time budget and are never sent twice
- a reported jam is a 500 m crawl at 8 km/h: the route time includes it, the car really crawls (and slows before it), two reports on one queue don't count twice, and the driver is rerouted only when going round is faster
- the routing adapter: "no route" (HTTP 400 from OSRM) is an answer, not a failure; broken replies become a clear error that says why (refused, unknown address, no answer in time) and is written to the server log; the same question is answered from memory
- the free routing server's rules are kept: every request says which app sends it, requests start at least 1 s apart and in order, a queue that is too long is refused at once, and your own routing server has no wait
- while driving, the server is asked for new routes only when traffic or reports changed, or on the 3 rechecks after the car takes a new route (a switch, or a drive starting on a detour); a switch takes over from where the car really is, and a switch that comes too late is refused
- driving physics: speed builds up gradually on straights, the car slows before sharp corners, never exceeds the top speed or traffic speed, and eases to a new top speed
- bad input is rejected, and `.env` can't be downloaded
- hosted mode: the key can't be changed, changes are only accepted from the app's own address, each visitor's reports are private, and request limits work per visitor and overall
- our own routing engine (`ROUTING_ENGINE=astar`):
  - **the road graph:** only roads a car may use; one-ways, roundabouts and expressways are driven one way; speed is 80% of the limit (small roads never faster than their type); bollards block; private roads are kept but marked; roads are cut at the border; only the main network is kept; turn restrictions become banned moves; the graph file packs and unpacks exactly; `.osm.pbf` map files are read correctly (big ids, both node formats)
  - **the search:** answers in the same route shape as OSRM; points snap onto the nearest road; one-ways and banned turns ("no left turn", "only straight on") are respected; U-turns only at dead ends; private roads only to reach a place on them; via points are passed in order; alternatives are all different
  - **live speeds:** a jammed road is avoided, a jam on the other side of the road is not; never faster than normal; light waits only where there is no live speed; the engine follows each traffic refresh, keeps routing when traffic fails, and works with the planner like OSRM

### Try it by hand (about 10 minutes)
1. `npm start`. The terminal should say **"Using LIVE LTA DataMall data"** and **"Traffic loaded: …143,000 road links…"**.
2. Open http://localhost:3000/api/status. You should see `"mode":"live"` and `"errors":[]`. If you see an error like `HTTP 401`, the key is wrong.
3. Open http://localhost:3000. The status box should say **Live · Whole island: … roads drawn · … incidents**. Under **Traffic shown** it says about **150 KB downloaded**.
4. **Search:** type `Changi Airport` in **From** and press **Enter**, then pick a result. Type the postal code `238801` in **To**, press Enter, and pick it. Routes appear with times and any hazards passed.
5. **Pick on the map:** click **📍** next to **To**, then click anywhere on the map. The field changes to "Near <road name>" and the routes update. You can also drag the A or B pin.
6. **Nearby only:** choose **Nearby only, 3 km**. A dashed circle appears around A, and the download drops to about **5–20 KB**.
7. **Drive:** click **▶ Simulate drive**. With **Follow car** ticked, the map keeps the car in the middle. The circle follows it, and the status box's road count changes. Each route card shows how many traffic lights it passes, and the chosen route has 🚦 dots.
   - **Playback** (1× = real time … 120×) changes how fast the *simulation* runs.
   - **Top speed** (the slider, 20–110 km/h) changes how fast the *driver* is willing to go. Move it while driving and the car eases to the new speed.
   - Watch the **speedometer** under the drive buttons. The car pulls away gradually ("Speeding up"), slows down *before* sharp turns ("Slowing for a bend"), keeps to the traffic ("Keeping to the traffic speed"), and brakes smoothly to a stop at red lights.
   - Drag the map: **Follow car** unticks itself. Tick it again to jump back to the car.
8. **Traffic lights (simulated timings):**
   - As the car nears a light, a coloured bubble with a countdown appears on it, and a big panel in the bottom-left of the map shows e.g. **"Red light in 120 m · turns green in 23 s"**.
   - On green the car drives through. On red or amber it stops ("🔴 stopped at a light"), counts down, and goes when the light turns green.
   - In **⚙ Settings**, choose **Every light on my route** to see a countdown on all of them. This also works before you start driving, in real time.
   - On arrival you get a summary, e.g. "stopped at 6 red lights (2 min waiting)".
9. **Breakdown / closures:**
   - While driving, click **⛔ Close the road ahead**. A ⛔ appears ahead on your route, and within seconds you should see **"↪ Rerouted: the road ahead is closed, taking another way…"**.
   - Click it several times, or place **⛔ Closure**s by hand, to block every way.
   - When no open way is found, you get **"⛔ No open route found"**, and the car stops in front of the closure ("⛔ stopped: road closed ahead"). When not driving, the route cards show **⛔ Closed**. ("Found", not "impossible": the search tries a limited number of detours. It says so if part of the search could not be done.)
   - Click a ⛔ → **Lift this closure**. The car finds the reopened road and drives on.
10. **Sudden jam:** while driving, click **🚗 Jam ahead**. The 500 m of road before a spot ahead now crawl at 8 km/h (shown red on the route).
    - If going round is faster you get **"↪ Rerouted: saves … min, avoids Reported jam"**.
    - If not, the car stays: the speedometer says **"Slowing down: jam ahead"**, then **"Crawling: reported jam"** at 8 km/h, then speeds up again after it.
11. Untick **Auto-reroute** and repeat step 9 or 10. This time it asks **Switch / Keep**. With **Keep**, the car drives into the jam and crawls through it.
12. Click **Clear reports** when done.

---

## How to read the code

Every file starts with an **"IN PLAIN ENGLISH"** box explaining what it does. Long blocks of code have a comment saying what they do. Suggested reading order:

| # | File | What it does |
|---|---|---|
| 1 | `docs/ARCHITECTURE.md` | The map of the whole project: start here |
| 2 | `server/index.js` | Starting point: builds all the parts and plugs them together |
| 3 | `server/core/settings.js` | All the "knobs": delays, distances, thresholds |
| 4 | `server/core/planner.js` | **The decision maker:** best routes, detours, "should I switch?" |
| 5 | `server/core/scoring.js` | How long a route really takes right now |
| 6 | `server/core/speedIndex.js` | Finds the LTA road link under each piece of a route |
| 6b | `server/core/linkGrid.js` | The "street directory" behind nearby lookups and road names |
| 7 | `server/core/hazards.js` | Turns incidents, floods, faulty lights and reports into "hazards" with a delay |
| 7b | `server/core/junctions.js` | Groups traffic-light heads into junctions |
| 7d | `server/core/signalPlan.js` | Gives each junction its simulated light timetable |
| 7e | `shared/signalTiming.js` | Is a light red or green right now? (used by server AND browser) |
| 7c | `server/core/svy21.js` | Converts Singapore's map grid (SVY21) to latitude/longitude |
| 8 | `shared/geo.js` (+ `server/core/geo.js`) | Distance and direction maths, used by server AND browser |
| 9 | `server/adapters/datamall.js` | Talks to LTA DataMall and converts its records |
| 10 | `server/adapters/osrm.js` | Talks to the routing engine (and remembers its answers) |
| 10b | `server/adapters/astar.js` | Our own routing engine (`ROUTING_ENGINE=astar`), same interface as `osrm.js` |
| 10c | `server/core/astar.js`, `roadGraph.js`, `liveWeights.js` | The A* search; building the road graph from OpenStreetMap; LTA live speeds on its roads |
| 10d | `server/lib/osmPbf.js`, `scripts/build-road-graph.js` | Reading OpenStreetMap map files; building `data/sg-road-graph.bin.gz` |
| 10e | `scripts/compare-engines.js`, `docs/ROUTING-ENGINES.md` | Comparing the two engines on the same trips, and the results |
| 11 | `server/adapters/demoData.js` | Pretend data when there's no key |
| 11b | `server/adapters/nominatim.js` | Place search by name or postal code (OpenStreetMap) |
| 12 | `server/services/trafficService.js` | Keeps traffic fresh, picks roads to draw |
| 13 | `server/services/reportStore.js` | Driver reports (shared, expire after 1 h) |
| 14 | `server/services/keyService.js` | Checks and saves your DataMall key |
| 15 | `server/http/api.js` | The list of things the page can ask the server |
| 16 | `server/app.js`, `server/http/*.js` | The web server, input checks, sending files |
| 17 | `server/config.js`, `server/lib/*.js` | Reading `.env`, the cache, error types, reading zip and shapefile (map) files |
| 18 | `public/js/main.js` | The page's conductor: connects clicks, server, map and sidebar |
| 19 | `public/js/mapView.js`, `panel.js` | Drawing the map / the sidebar |
| 20 | `public/js/drive.js` | The pretend drive: speed control, live rerouting |
| 20b | `public/js/motion.js` | The car's driving physics: speeding up, slowing for bends, braking for red lights and closures (its constants are in `PHYSICS` at the top) |
| 21 | `public/js/api.js`, `util.js` | Talking to the server; small helpers |
| 22 | `test/*.test.js` | The automated tests, each named in plain English |
| 23 | `render.yaml`, `.node-version` | How Render runs the app online (see "Put it online") |

---

## Settings (`.env`)
```
DATAMALL_ACCOUNT_KEY=...     your LTA DataMall AccountKey
PORT=3000                    optional: another port
ROUTING_URL=https://...      optional: your own OSRM server
ROUTING_ENGINE=astar         optional: our own routing engine (run `npm run build-graph` first; default: osrm)
ROAD_GRAPH_FILE=...          optional: another road graph file (default data/sg-road-graph.bin.gz)
HOSTED=true                  optional: hosted mode (automatic on Render), see below
PUBLIC_URL=https://...       hosted: the app's address, if you give it your own domain
CONTACT_EMAIL=...            hosted: your contact, sent with routing and place searches (the free OpenStreetMap services ask for one)
```
Behaviour settings (delays, distances, refresh times, request limits) are in `server/core/settings.js`.

## Put it online (Render)
The repo already contains `render.yaml`, which tells Render how to run the app (Singapore region, free plan).

1. Sign up at [render.com](https://render.com) with your GitHub account, and let it see the `route-optimizer` repository.
2. In Render: **New → Blueprint**, pick `route-optimizer`. Render reads `render.yaml`.
3. It asks for **`DATAMALL_ACCOUNT_KEY`**: paste your key there. It is stored in Render, never in the repo. (Render asks only this once; to change it later, use the service's **Environment** page.)
4. Optional, on the **Environment** page: add `CONTACT_EMAIL` (your contact for the free OpenStreetMap routing and search services; without it, the app's web address is sent).
5. Wait for the deploy, then open `https://<your-app>.onrender.com/api/status`. You should see `"mode":"live"` and `"hosted":true`.
6. Every push to `main` deploys again automatically.

On Render the app runs in **hosted mode**: the key box is hidden, each visitor's reports are private to their browser, and each visitor gets a fair share of requests. On the free plan it sleeps after 15 minutes without visitors; the first visit after that takes about a minute, plus the traffic load.

**Our own routing engine online:** commit `data/sg-road-graph.bin.gz` (Render builds from the repository) and add `ROUTING_ENGINE=astar` on the **Environment** page. It needs ~50 MB more memory and ~0.2 s of CPU per trip planned on a PC, so probably ~2 s on the free plan (see docs/ROUTING-ENGINES.md).

**Free plan speed:** it gets 0.1 of a CPU. Loading all traffic takes ~2 s of CPU time on a normal PC (measured), so on the free plan expect the first load to take ~20–30 s, and the app to feel slow for several seconds every 5 minutes while speed bands refresh. Fine for a demo; a paid plan with more CPU removes the pauses. It uses ~250–310 MB of the free plan's 512 MB memory.

## Troubleshooting
| Problem | Fix |
|---|---|
| Still shows **Demo data** | The key must be in `.env` (not `.env.example`). Restart the server after editing `.env`. |
| `Port 3000 is already in use` | Another copy is running. Close it, or set `PORT=3001` in `.env`. |
| `DataMall … HTTP 401` | The key is wrong or not active yet. |
| "Routing engine not reachable (fetch failed: …)" | The free public routing server did not answer. The word after `fetch failed:` says why: `ECONNREFUSED` / `ECONNRESET` = it refused us (it is down, or it has blocked this address: cloud hosts like Render share addresses with many other apps), `ENOTFOUND` = no internet, "no answer in time" = overloaded. On Render the reason is also in the **Logs** page. Wait and try again; if it keeps refusing only online, use your own routing server (`ROUTING_URL`). |
| `ROUTING_ENGINE=astar, but: Road graph file not found … Using OSRM instead.` | Build it: `npm run build-graph`, then restart. (Online: commit `data/sg-road-graph.bin.gz`.) |
| "Routing engine busy …" or `HTTP 429` from the routing engine | The free routing server allows one request per second, and the app keeps to that by queueing. Wait a few seconds. |
| "No open route found … part of the search could not be done" | The routing server did not answer every detour request in time (8 s budget). Try again: answers it did give are remembered, so the retry is quicker. |
| `Search failed: … HTTP 429` | Too many searches. Wait a little; Nominatim allows about 1 per second. |
| "Too many requests from you" / "The app is busy" (hosted) | The hosted app's request limits. Wait a minute. The numbers are in `settings.hosted`. |
| Hosted app shows **Demo data** | `DATAMALL_ACCOUNT_KEY` is missing on Render's **Environment** page. Add it; Render redeploys. |
| A new feature doesn't work after updating code | Restart the server (`Ctrl+C`, then `npm start`), or use `npm run dev`, which restarts automatically. |
