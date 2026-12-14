# Our own routing engine (A*) vs the free OSRM server

**In one sentence:** with `ROUTING_ENGINE=astar`, the server finds routes itself, with A* on a road graph of Singapore built from OpenStreetMap and **LTA's live speeds as the road times**. On an ordinary weekday afternoon it is about level with OSRM. When a big jam blocks the usual road, it is far better. It costs ~50 MB of memory and ~0.2 s of CPU per trip planned. OSRM stays the default until it has run for a while.

How it fits into the app: [ARCHITECTURE.md, section 7](ARCHITECTURE.md#7-which-algorithm-finds-the-route) (option A).

---

## 1. Turning it on

```powershell
npm run build-graph
```
This downloads Singapore's OpenStreetMap extract once (~38 MB, into `data/osm/`, not saved in git) and writes `data/sg-road-graph.bin.gz` (~5.4 MB, ~14 s). Then put `ROUTING_ENGINE=astar` in `.env` and restart. The server log says:
```
Road graph loaded: 146879 junctions, 178048 road pieces, map data as of 2026-12-09T00:30:03.000Z (510 ms).
Routing engine: A* on our own road graph (live speeds)
Routing engine: 33009 LTA links matched to road graph (917 ms of CPU).
```
If the graph file is missing, the server says so and uses OSRM. Run `npm run build-graph -- --download` again whenever you want newer roads.

## 2. How it works

| Step | File | What happens |
|---|---|---|
| Map data | `scripts/build-road-graph.js`, `server/lib/osmPbf.js` | Reads the Singapore extract from OpenStreetMap France (a `.osm.pbf` file) in three passes: turn restrictions and the border, then roads, then only the nodes those roads use. |
| Road graph | `server/core/roadGraph.js` | Keeps roads a car may use and which way (one-ways, roundabouts, expressways). Each road's normal speed is 80% of its speed limit, or its road type's speed. Junctions become nodes, and the road between two junctions is one piece with its full shape. Traffic lights are counted. Bollards block. Turn restrictions become banned moves. Roads are cut at the Malaysian border, and only the main network is kept (every road reachable from every other). Private roads are kept but marked: only for reaching a place on them. |
| Live road times | `server/core/liveWeights.js` | **Once:** every stretch of a main road, each way, is matched to the LTA speed-band link under it. This is the same rule `scoring.js` uses (within 25 m, same direction within 40°), checked in 25 m slices. **Every speed-band download:** each road's live time = its normal time, made slower where LTA says traffic is slower (never faster), plus 15 s per traffic light only where there is no live speed. |
| Search | `server/core/astar.js` | A* over *directed edges* (a road driven one way), so banned turns, U-turns (dead ends only) and turn costs are exact. Right turns cost a bit more: Singapore drives on the left. The estimate of time still needed is straight-line distance ÷ top speed. Points snap to the nearest road (within 2 km). **Alternatives:** after each route, its roads are made 1.5× slower and the search runs again; a new route is kept if ≤ 75% of it is shared and it is ≤ 1.5× slower. **Via points:** each leg sets off the way the last one arrived. |
| Drop-in adapter | `server/adapters/astar.js` | The same `route(points, { alternatives, signal })` and route shape as `osrm.js`. `dur` is the normal-traffic time, as with OSRM, so `scoring.js` judges both engines the same way. Matching runs in small steps in the background; until it is done, normal speeds are used. |

## 3. Measurements

Measured on 14 Dec 2026 on a Windows PC (Node 24). Render's free plan gets 0.1 CPU, so its CPU times will be roughly **10× longer**: those are estimates, not measured on Render. Reproduce with `node scripts/compare-engines.js --record`, then `node scripts/compare-engines.js` (and `--jam`).

### The graph

| | |
|---|---|
| Source | OpenStreetMap France Singapore extract, data as of 9 Dec 2026 (38.3 MB `.osm.pbf`) |
| Build | 14 s, `data/sg-road-graph.bin.gz` = **5.4 MB** |
| Roads | 174,732 OSM ways usable by cars. Cut at the border in 8 places (the Causeway and Second Link). 42,934 road nodes outside the main network dropped: the Johor Bahru side of the extract, islands without a road link, roads you can drive into but not out of. |
| Graph | **146,879 junctions, 178,048 road pieces, 620,368 shape points** |
| Turn restrictions | 91,034 used → 91,046 banned moves. Skipped: 8,693 "via a road" (not supported yet), 9,114 at junctions not on our roads (mostly in Johor Bahru), 2,884 + 779 where the move cannot happen anyway, 565 not for cars. |
| Coverage checked | Sentosa, Jurong Island, Changi Airport, Tuas and Woodlands checkpoints have roads; Pulau Ubin (no car link) does not. |

### Memory and CPU

| | Measured (PC) | Render free (estimate) |
|---|---|---|
| Memory, whole app with live traffic loaded | OSRM 333 MB → A* **382 MB RSS (+49 MB**: 44 MB typed arrays, 7 MB heap) | ~300–360 MB of 512 MB (the app already uses ~250–310) |
| Start: read and prepare the graph | 0.3–0.75 s | ~5 s |
| Once: match LTA links to roads | 0.8–2.0 s CPU, varying between runs (in small steps, the server keeps answering) | ~10–20 s, in the background |
| LTA links matched | 33,009 of 42,904 trusted links (77%), expressways ~96% | |
| Each speed-band download (every 5 min): new road times | **~20 ms** (15–45 ms over runs; the app's own speed index for the same download: 47 ms) | ~0.2–0.5 s |
| One search (no alternatives) | mean 25–30 ms, 95% under 70–90 ms | ~0.3 s, p95 ~0.9 s |
| A whole plan (3 alternatives, detours, scoring) | mean 200–250 ms, 95% under 500–580 ms; ~90% of it is the 4 searches for alternatives | ~2–2.5 s, p95 ~5–6 s |
| OSRM, for comparison | 202 ms median, 876 ms p95 per request (94 requests); plus **at least 1 s between requests** (its rule), for all visitors together | the same, plus the shared queue |

### Route quality: 40 trips, both engines through the app's own planner

A live traffic picture was saved once (Monday 14 Dec 2026, 14:56 Singapore time; 143,787 speed links, 25 incidents). Both engines planned the same 40 trips with it: 20 named trips across the island and 20 random ones. The judge for both is the app's own estimate (`scoring.js`: live speeds, traffic lights, incidents). OSRM was asked each question once, at most one per second, and every answer was saved to disk (94 requests).

- **1 trip** ("random 7") starts in the sea off Punggol, more than 2 km from any road. OSRM routed it; A* refused (no road within 2 km).
- **5 trips** started or ended 66–450 m apart in the two engines: their maps differ there, so a clicked point lands on a different road. They are left out of the head-to-head below.
- That leaves **34 trips** where both drive the same trip.

| | Ordinary afternoon traffic | With a **simulated** rush-hour jam (PIE eastbound, Jurong–Toa Payoh, 149 links at ~5 km/h) |
|---|---|---|
| Mean trip time (app's estimate), OSRM → A* | 26.1 → **25.6 min** | 33.3 → **26.1 min** |
| Median difference (A* − OSRM) | +11 s (A* slightly slower) | +6 s |
| A* faster by over 1 min | 6 trips (up to 10.3 min) | 10 trips (up to **92 min**) |
| OSRM faster by over 1 min | 6 trips (up to 2.2 min) | 4 trips (up to 2.2 min) |
| Within 1 min | 22 trips | 20 trips |
| Mean length, OSRM → A* | 18.8 → 19.1 km | 19.0 → 19.4 km |
| Share of the route with a live LTA speed | 92% → 93% | 91% → 93% |

The biggest differences (minutes, app's estimate; "–" = same as without the jam):

| Trip | OSRM | A* | A* − OSRM | With PIE jam: OSRM | A* | A* − OSRM |
|---|---|---|---|---|---|---|
| Jurong East → Tampines | 35.1 | 36.5 | +1.4 | 133.1 | 40.8 | **−92.4** |
| Bukit Panjang → Geylang | 28.3 | 26.1 | −2.2 | 87.2 | 27.7 | **−59.4** |
| Choa Chu Kang → Paya Lebar | 27.8 | 27.1 | −0.7 | 87.3 | 31.3 | **−56.1** |
| Clementi → Toa Payoh | 20.1 | 17.3 | −2.8 | 38.0 | 21.6 | −16.4 |
| Boon Lay → Woodlands | 39.7 | 29.4 | **−10.3** | – | 29.0 | −10.7 |
| Tuas → Punggol | 56.6 | 49.1 | **−7.5** | – | 49.3 | −7.3 |
| random 6 | 13.0 | 15.2 | +2.2 | – | – | +2.2 |
| Woodlands → Marina Bay | 36.5 | 37.7 | +1.1 | – | – | +1.1 |
| random 11 | 23.9 | 24.9 | +1.0 | – | – | +1.0 |

Normal traffic only, each engine timing its own quickest route with its own speeds (39 trips): OSRM 20.3 min / 18.6 km, A* 21.7 min / 19.5 km. A* takes slightly longer roads because it counts waiting at lights and turning, which OSRM's `dur` leaves out.

## 4. What this means

**Where A* is better**
- **Live traffic shapes the search.** When the usual road is jammed, OSRM's normal-traffic candidates and the planner's two detours (1.2 km to the side) can all stay in the jam: Jurong East → Tampines stays at 133 min. A* simply finds the way round.
- Even on an ordinary afternoon it found clearly faster routes on some long trips: 10 min on Boon Lay → Woodlands, 7.5 min on Tuas → Punggol.
- **No outside service:** no one-request-per-second queue, no "busy" or "refused" errors, no rationing of rechecks while driving. A recheck costs ~0.2 s of our CPU.

**Where OSRM is still better (honest list)**
- **Most ordinary trips are a tie, and the median trip is 11 s slower with A*.** A* ranks routes with its own times. Those count lights from OpenStreetMap tags (15 s each) and turn costs; the app's judge counts LTA's traffic-light junctions instead. Where the two disagree, OSRM's pick sometimes scores up to 2.2 min better. Giving the search the same light data as the judge should close this gap (a follow-up).
- **CPU on our server.** OSRM costs our server nothing. A* costs ~0.2 s per plan on a PC, probably ~2 s on Render's free 0.1 CPU, and visitors share it. A rush of visitors will queue for CPU instead of for OSRM's 1-second turns.
- **Memory:** +49 MB, leaving ~150 MB of the free plan's 512 MB.
- **Map freshness and coverage.** OSRM's server keeps its map up to date; ours is as new as the last `npm run build-graph`. OSRM snaps a point to a road at any distance (we stop at 2 km). In 5 of 39 trips a clicked point landed on a different road.
- **Maturity.** OSRM handles turn restrictions "via a road" (we skip 8,693 of them), time-dependent restrictions and much more, and is used by many apps. Ours has 25 tests and one day of measurements.
- 23% of LTA's trusted links are not matched to any graph road: mostly ones that line up only with small roads (deliberately excluded) or very short links. Those stretches use normal speeds in the search; the judge still sees them.

## 5. Choices made, and things tried

| Choice | Why |
|---|---|
| **Map data from a ready-made extract (`.osm.pbf`), not Overpass** | Overpass returns just the roads as JSON, with no file reader to write. But on 13 Dec 2026 every public Overpass server was full for over 10 minutes. A plain file download always works; the price is a ~220-line `.pbf` reader (no packages). |
| **Search over directed edges, not junctions** | The only way to get banned turns right: whether a turn is allowed depends on where you came from. |
| **Every move's cost worked out once at start** (turn, U-turn, banned) | Made searches ~1.5× faster. |
| **No "landmarks" (ALT)** | The usual way to make A* faster. Measured on 40 random trips: only ~20% faster single searches and no faster alternatives, for +0.5–0.8 s start-up and 8–16 MB. Singapore's roads are dense and short, so straight-line distance is already a fair estimate. |
| **Matching in 25 m slices** | `speedIndex.find` measures from the middle of what it is given, so short LTA links next to long straight roads were missed. Slices raised matched links from 71% to 76% (expressways 84% → 96%) for 0.3 s more one-off CPU. |
| **Private roads kept, with a 10-minute cost to drive onto one** | Dropping them cut off public roads reached only through them. Example: public Sime Road could only be reached over a 2-node private stretch, so a destination there snapped 365 m away onto a slip road. OSRM keeps such roads too. |
| **Cut at the border, keep the main network** | The extract reaches into Johor Bahru via the Causeway and Second Link. Routes must not cross a checkpoint, and a point must never snap onto a road that leads nowhere. |
| **Normal speed = 80% of the limit** | Same idea as OSRM. Live LTA speeds can only make a road slower, so normal speeds must not be optimistic. |

## 6. Follow-ups worth doing
- Use the app's LTA traffic-light junctions (the judge's data) for waiting time in the search, instead of OpenStreetMap's light tags.
- Closures: remove closed roads from the graph instead of steering OSRM with via points. Then "no open route" becomes a proof.
- Turn restrictions "via a road" (8,693 skipped).
- If Render CPU is too tight: fewer alternatives for A*, or bidirectional search.
