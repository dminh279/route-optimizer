/* ============================================================================
   FILE: scripts/compare-engines.js         (a measuring tool, not part of the server)

   IN PLAIN ENGLISH
   Plans the same trips with both routing engines (the free OSRM server, and
   our own A* engine) and compares what the app would recommend. Results are
   written up in docs/ROUTING-ENGINES.md.

       node scripts/compare-engines.js --record   (save a live traffic picture first: needs the
                                                   DataMall key in .env, or --env-file path/.env)
       node scripts/compare-engines.js             (compare, using the newest saved picture)
       node scripts/compare-engines.js --jam       (the same, with a simulated rush-hour jam added)

   Fair comparison:
     - both engines go through the app's own planner (core/planner.js) with the SAME
       saved traffic picture (speed bands, incidents, floods, faulty lights, traffic
       lights), so "how long it takes" is the app's own estimate (core/scoring.js) for both;
     - every OSRM answer is saved to data/compare/osrm-answers.json, so the free OSRM
       server is asked each question ONCE, and at most one question per second (its rule);
       running the script again asks only new questions.
   All files go to data/compare/ (not saved in git).
   ============================================================================ */

import fs from 'node:fs';
import path from 'node:path';
import { createOsrmEngine, PUBLIC_OSRM_SERVER } from '../server/adapters/osrm.js';
import { createAstarEngine, loadRoadGraph } from '../server/adapters/astar.js';
import { createDataMallSource } from '../server/adapters/datamall.js';
import { createTrafficService } from '../server/services/trafficService.js';
import { collectHazards } from '../server/core/hazards.js';
import { planRoutes } from '../server/core/planner.js';
import { createRouter } from '../server/core/astar.js';
import { bearingDeg, toMetres, distanceM } from '../server/core/geo.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'data', 'compare');
const ANSWERS = path.join(DIR, 'osrm-answers.json');
const args = process.argv.slice(2);
fs.mkdirSync(DIR, { recursive: true });

// --- 1. A saved traffic picture ---------------------------------------------------------------
if (args.includes('--record')) {
  const envFile = args[args.indexOf('--env-file') + 1];
  try { process.loadEnvFile(args.includes('--env-file') ? envFile : path.join(ROOT, '.env')); } catch { /* use the environment */ }
  const key = (process.env.DATAMALL_ACCOUNT_KEY || '').trim();
  if (!key) throw new Error('--record needs DATAMALL_ACCOUNT_KEY (in .env)');
  const live = createDataMallSource({ key });
  const picture = { recordedAt: new Date().toISOString() };
  for (const feed of ['speedBands', 'incidents', 'floods', 'faultyLights', 'signalHeads']) picture[feed] = await live[feed]();
  const file = path.join(DIR, `traffic-${picture.recordedAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(picture));
  console.log(`Saved ${path.relative(ROOT, file)}: ${picture.speedBands.length} speed links, ${picture.incidents.length} incidents.`);
  process.exit(0);
}
const pictures = fs.readdirSync(DIR).filter(f => /^traffic-.*\.json$/.test(f)).sort();
if (!pictures.length) throw new Error('No saved traffic picture: run with --record first.');
const picture = JSON.parse(fs.readFileSync(path.join(DIR, pictures.at(-1)), 'utf8'));
const jam = args.includes('--jam');
if (jam) simulateJam(picture.speedBands);
const recorded = { mode: 'recorded' };
for (const feed of ['speedBands', 'incidents', 'floods', 'faultyLights', 'signalHeads']) recorded[feed] = async () => picture[feed];
const traffic = createTrafficService({ getSource: () => recorded });
const snap = await traffic.snapshot();
const trafficNow = {
  speedIndex: snap.speed.index, junctions: snap.signals.index,
  hazards: collectHazards({ incidents: snap.incidents, floods: snap.floods, faultyLights: snap.faultyLights }),
};

// --- 2. The two engines -------------------------------------------------------------------------
const answers = fs.existsSync(ANSWERS) ? JSON.parse(fs.readFileSync(ANSWERS, 'utf8')) : {};
const osrmLog = { asked: 0, fromDisk: 0, latenciesMs: [] };
let lastAsked = 0;
/** fetch for the OSRM adapter: answers from disk when we have them; else asks (≥ 1 s apart) and saves. */
async function savedFetch(url, options) {
  if (answers[url]) { osrmLog.fromDisk++; return new Response(JSON.stringify(answers[url].body), { status: answers[url].status }); }
  const wait = lastAsked + 1000 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastAsked = Date.now();
  const res = await fetch(url, options);
  const ms = Date.now() - lastAsked;
  const body = await res.json().catch(() => null);
  if (body?.code === 'Ok' || body?.code === 'NoRoute' || body?.code === 'NoSegment') {
    answers[url] = { status: res.status, body, ms };
    fs.writeFileSync(ANSWERS, JSON.stringify(answers));
  }
  osrmLog.asked++;
  osrmLog.latenciesMs.push(ms);
  return new Response(JSON.stringify(body), { status: res.status });
}
const osrm = createOsrmEngine({ fetchImpl: savedFetch, minGapMs: 0, userAgent: 'RerouteSG/1.0 (engine comparison; local development)' });

const memBefore = process.memoryUsage().rss;
let t = performance.now();
const graph = loadRoadGraph(path.join(ROOT, 'data', 'sg-road-graph.bin.gz'));
const astar = createAstarEngine({ graph, getSpeedIndex: async () => snap.speed.index });
const startMs = performance.now() - t;
const normalRouter = createRouter(graph); // our search with normal-traffic speeds only
t = performance.now();
await astar.warmUp();
const warmMs = performance.now() - t;
const memAfter = process.memoryUsage().rss;

// --- 3. The trips -------------------------------------------------------------------------------
const named = [
  ['Orchard Road → Changi Airport', [1.3048, 103.8318], [1.3555, 103.9864]],
  ['Jurong East → Tampines', [1.3331, 103.7422], [1.3526, 103.9448]],
  ['Woodlands → Marina Bay', [1.4360, 103.7865], [1.2834, 103.8607]],
  ['Tuas → Punggol', [1.3200, 103.6500], [1.4053, 103.9022]],
  ['Bishan → HarbourFront', [1.3508, 103.8485], [1.2653, 103.8220]],
  ['Yishun → Bedok', [1.4294, 103.8354], [1.3240, 103.9300]],
  ['Clementi → Toa Payoh', [1.3150, 103.7650], [1.3343, 103.8563]],
  ['Ang Mo Kio → Jurong West', [1.3691, 103.8454], [1.3404, 103.7090]],
  ['Sengkang → Raffles Place', [1.3917, 103.8950], [1.2840, 103.8515]],
  ['Pasir Ris → Bukit Timah', [1.3721, 103.9474], [1.3294, 103.8021]],
  ['Changi Business Park → one-north', [1.3343, 103.9625], [1.2995, 103.7875]],
  ['Sembawang → Queenstown', [1.4491, 103.8185], [1.2942, 103.7861]],
  ['Bukit Panjang → Geylang', [1.3786, 103.7620], [1.3201, 103.8918]],
  ['Choa Chu Kang → Paya Lebar', [1.3840, 103.7470], [1.3177, 103.8927]],
  ['Novena → Kallang', [1.3204, 103.8438], [1.3023, 103.8710]],
  ['Tiong Bahru → Bugis', [1.2862, 103.8270], [1.3008, 103.8559]],
  ['Serangoon → Hougang', [1.3554, 103.8679], [1.3712, 103.8925]],
  ['Boon Lay → Woodlands', [1.3388, 103.7059], [1.4360, 103.7865]],
  ['Sentosa → Changi Village', [1.2494, 103.8303], [1.3893, 103.9876]],
  ['Marine Parade → Bukit Batok', [1.3020, 103.9070], [1.3496, 103.7499]],
];
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const randomTrips = [];
while (randomTrips.length < 20) {
  const a = [1.29 + rnd() * 0.14, 103.70 + rnd() * 0.26], b = [1.29 + rnd() * 0.14, 103.70 + rnd() * 0.26];
  if (Math.hypot(...toMetres(a[0] - b[0], a[1] - b[1])) > 3000) randomTrips.push([`random ${randomTrips.length + 1}`, a, b]);
}
const trips = [...named, ...randomTrips].map(([name, a, b]) => ({ name, from: { lat: a[0], lon: a[1] }, to: { lat: b[0], lon: b[1] } }));

// --- 4. Plan every trip with both engines --------------------------------------------------------
const rows = [];
for (const trip of trips) {
  const row = { trip: trip.name };
  for (const [name, engine] of [['osrm', osrm], ['astar', astar]]) {
    const started = performance.now();
    try {
      const { routes } = await planRoutes({ from: trip.from, to: trip.to, engine, traffic: trafficNow });
      const best = routes.find(r => !r.summary.blocked) || routes[0];
      row[name] = best && {
        ms: performance.now() - started, options: routes.length,
        lengthM: best.summary.lengthM, normalS: best.summary.freeFlowS, totalS: best.summary.totalS,
        liveCoverage: best.summary.liveCoverage, detour: Boolean(best.detour),
        start: best.coords[0], end: best.coords.at(-1),
      };
    } catch (e) { row[name] = { error: e.message }; }
  }
  // Did both engines start and end at the same place? (They put a clicked point on the nearest
  // road they know; if their maps differ there, they compare different trips.)
  if (row.osrm?.start && row.astar?.start) {
    const apart = (p, q) => distanceM({ lat: p[1], lon: p[0] }, { lat: q[1], lon: q[0] });
    row.endsApartM = Math.max(apart(row.osrm.start, row.astar.start), apart(row.osrm.end, row.astar.end));
  }
  // Normal-traffic calibration: each engine's OWN quickest route, timed by its own normal speeds.
  const [o] = await osrm.route([trip.from, trip.to]).catch(() => []);
  const t0 = performance.now();
  const [a] = normalRouter.route([trip.from, trip.to]); // one search, no alternatives, normal speeds
  row.astarOneSearchMs = performance.now() - t0;
  row.normal = o && a && { osrmS: sum(o.dur), astarS: sum(a.dur), osrmM: sum(o.dist), astarM: sum(a.dist) };
  rows.push(row);
  process.stdout.write('.');
}
console.log();

// --- 5. Summary --------------------------------------------------------------------------------
const planned = rows.filter(r => r.osrm?.totalS && r.astar?.totalS);
const both = planned.filter(r => r.endsApartM <= 50); // compared only where both drive the same trip
const diff = both.map(r => r.astar.totalS - r.osrm.totalS);
const better = diff.filter(d => d < -60).length, worse = diff.filter(d => d > 60).length;
const summary = {
  trafficRecordedAt: picture.recordedAt, simulatedJam: jam, trips: trips.length, plannedByBoth: planned.length,
  sameStartAndEnd: both.length,
  differentEnds: planned.filter(r => !(r.endsApartM <= 50)).map(r => `${r.trip} (${Math.round(r.endsApartM)} m)`),
  noRoute: { osrm: rows.filter(r => !r.osrm?.totalS).map(r => r.trip), astar: rows.filter(r => !r.astar?.totalS).map(r => r.trip) },
  appEstimateMin: { osrmMean: mean(both.map(r => r.osrm.totalS)) / 60, astarMean: mean(both.map(r => r.astar.totalS)) / 60 },
  astarMinusOsrmS: { mean: mean(diff), median: median(diff), min: Math.min(...diff), max: Math.max(...diff) },
  tripsAstarFasterBy60sPlus: better, tripsOsrmFasterBy60sPlus: worse, tripsWithin60s: both.length - better - worse,
  lengthKm: { osrmMean: mean(both.map(r => r.osrm.lengthM)) / 1000, astarMean: mean(both.map(r => r.astar.lengthM)) / 1000 },
  liveCoverage: { osrm: mean(both.map(r => r.osrm.liveCoverage)), astar: mean(both.map(r => r.astar.liveCoverage)) },
  normalTrafficOwnRoutes: (() => {
    const n = rows.filter(r => r.normal);
    return { trips: n.length, osrmMin: mean(n.map(r => r.normal.osrmS)) / 60, astarMin: mean(n.map(r => r.normal.astarS)) / 60,
      osrmKm: mean(n.map(r => r.normal.osrmM)) / 1000, astarKm: mean(n.map(r => r.normal.astarM)) / 1000 };
  })(),
  astarPlanMs: { mean: mean(both.map(r => r.astar.ms)), p95: percentile(both.map(r => r.astar.ms), 0.95) },
  astarOneSearchMs: { mean: mean(rows.map(r => r.astarOneSearchMs)), p95: percentile(rows.map(r => r.astarOneSearchMs), 0.95) },
  osrmRequests: { askedThisRun: osrmLog.asked, fromDisk: osrmLog.fromDisk, savedLatencyMsMean: mean(Object.values(answers).map(a => a.ms).filter(Number.isFinite)) },
  astarEngine: { loadMs: startMs, liveMatchWarmUpMs: warmMs, rssGrowthMB: (memAfter - memBefore) / 1e6, ...astar.status },
};
const out = path.join(DIR, `results-${jam ? 'jam-' : ''}${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(out, JSON.stringify({ summary, rows }, null, 1));
console.log(JSON.stringify(summary, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v), 1));
console.log(`Details: ${path.relative(ROOT, out)}`);

// ------------------------------------------------------------------------------------------------
/** A SIMULATED rush-hour jam: the PIE eastbound between Jurong and Toa Payoh crawls (band 1, ~5 km/h). */
function simulateJam(links) {
  let n = 0;
  for (const l of links) {
    const heading = bearingDeg(toMetres(l.startLat, l.startLon), toMetres(l.endLat, l.endLon));
    if (l.roadName === 'PAN ISLAND EXPRESSWAY' && heading > 30 && heading < 150 && l.startLon > 103.74 && l.startLon < 103.85) {
      l.band = 1; l.speedKmh = 5; n++;
    }
  }
  console.log(`Simulated jam: ${n} PIE eastbound links set to band 1.`);
}

function sum(a) { return a.reduce((x, y) => x + y, 0); }
function mean(a) { return a.length ? sum(a) / a.length : NaN; }
function median(a) { return percentile(a, 0.5); }
function percentile(a, p) { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; }
