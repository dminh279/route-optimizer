// Tests for our own routing engine: the A* search (server/core/astar.js), live LTA speeds on
// its roads (server/core/liveWeights.js) and the drop-in adapter (server/adapters/astar.js),
// all on a pretend town of 3 × 3 junctions, 222 m apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildRoadGraph } from '../server/core/roadGraph.js';
import { createRouter } from '../server/core/astar.js';
import { startLiveMatch, continueLiveMatch, liveWeights } from '../server/core/liveWeights.js';
import { buildSpeedIndex } from '../server/core/speedIndex.js';
import { scoreRoute } from '../server/core/scoring.js';
import { planRoutes } from '../server/core/planner.js';
import { SETTINGS } from '../server/core/settings.js';
import { createAstarEngine, loadRoadGraph } from '../server/adapters/astar.js';
import { loadConfig } from '../server/config.js';
import { UpstreamError } from '../server/lib/errors.js';
import { distanceM } from '../server/core/geo.js';
import { makeOsm, makeLink, restriction } from './helpers.js';

//   A ── B ── C          north is up; every street is a two-way residential street
//   │    │    │          unless a test says otherwise. J is a dead end east of F.
//   D ── E ── F ── J
//   │    │    │
//   G ── H ── I
const at = {
  A: [1.304, 103.800], B: [1.304, 103.802], C: [1.304, 103.804],
  D: [1.302, 103.800], E: [1.302, 103.802], F: [1.302, 103.804], J: [1.302, 103.806],
  G: [1.300, 103.800], H: [1.300, 103.802], I: [1.300, 103.804],
};
const streets = { 1: 'AB', 2: 'BC', 3: 'DE', 4: 'EF', 5: 'GH', 6: 'HI', 7: 'AD', 8: 'DG', 9: 'BE', 10: 'EH', 11: 'CF', 12: 'FI', 13: 'FJ' };
function town({ tags = {}, relations = [], nodeTags = {} } = {}) {
  const nodes = Object.fromEntries(Object.entries(at).map(([n, p]) => [n, [...p, nodeTags[n] || {}]]));
  const ways = Object.entries(streets).map(([id, ab]) => ({ id: Number(id), nodes: [...ab], tags: tags[id] || { highway: 'residential' } }));
  return buildRoadGraph(makeOsm({ nodes, ways, relations }));
}
const pt = (lat, lon) => ({ lat, lon });
const P = name => pt(...at[name]);
const between = (a, b, f) => pt(at[a][0] + (at[b][0] - at[a][0]) * f, at[a][1] + (at[b][1] - at[a][1]) * f);
const lengthM = r => r.dist.reduce((a, b) => a + b, 0);
const closestM = (r, p) => Math.min(...r.coords.map(([lon, lat]) => distanceM({ lat, lon }, p)));
// The middle row D–E–F as a main road (LTA live speeds are matched only to main roads).
const mainMiddle = { 3: { highway: 'primary', maxspeed: '50' }, 4: { highway: 'primary', maxspeed: '50' } };

test('the answer has the same shape as the OSRM adapter\'s: { coords: [[lon, lat]…], dist: [m], dur: [s] }', () => {
  const [r] = createRouter(town()).route([P('A'), P('C')]);
  assert.deepEqual(Object.keys(r), ['coords', 'dist', 'dur']);
  assert.equal(r.dist.length, r.coords.length - 1);
  assert.equal(r.dur.length, r.coords.length - 1);
  for (const [lon, lat] of r.coords) assert.ok(lon > 103 && lon < 104 && lat > 1 && lat < 2, 'longitude first, like OSRM');
  assert.ok(Math.abs(lengthM(r) - 444) < 2);
  // dur = NORMAL-traffic driving time (residential: 25 km/h), so scoring.js adds live traffic as for OSRM.
  r.dist.forEach((m, i) => assert.ok(Math.abs(r.dur[i] - m / (25 / 3.6)) < 1e-6));
  const scored = scoreRoute(r, { speedIndex: null });
  assert.ok(Math.abs(scored.summary.lengthM - lengthM(r)) < 1e-6);
});

test('points are moved onto the nearest road and the route starts and ends part-way along it', () => {
  const start = pt(1.30409, 103.801), end = pt(1.29991, 103.803); // ~10 m off the middle of A–B and H–I
  const [r] = createRouter(town()).route([start, end]);
  const [[lon0, lat0], [lonN, latN]] = [r.coords[0], r.coords.at(-1)];
  assert.ok(Math.abs(lat0 - 1.304) < 1e-6 && Math.abs(lon0 - 103.801) < 1e-6);
  assert.ok(Math.abs(latN - 1.300) < 1e-6 && Math.abs(lonN - 103.803) < 1e-6);
  assert.ok(Math.abs(lengthM(r) - (111 + 444 + 111)) < 3);
  assert.deepEqual(createRouter(town()).route([start, pt(1.35, 103.85)]), [], 'no road within reach: no route (an answer, not an error)');
});

test('one-way streets are only driven the allowed way', () => {
  const router = createRouter(town({ tags: { 2: { highway: 'residential', oneway: '-1' } } })); // B–C: only from C to B
  const [backwards] = router.route([P('B'), P('C')]);
  assert.ok(lengthM(backwards) > 600, 'B to C goes round: B–E–F–C');
  const [allowed] = router.route([P('C'), P('B')]);
  assert.ok(Math.abs(lengthM(allowed) - 222) < 2);
});

test('banned turns are respected: "no left turn", and "only straight on"', () => {
  const nearE = between('E', 'B', 0.25); // just north of E, on E–B
  const free = createRouter(town()).route([P('D'), nearE])[0];
  assert.ok(lengthM(free) < 300, 'normally: D east to E, then left');
  const noLeft = createRouter(town({ relations: [restriction(100, 'no_left_turn', 3, 'E', 9)] })).route([P('D'), nearE])[0];
  assert.ok(lengthM(noLeft) > 500, 'no left turn at E: goes round by A and B');
  const onlyStraight = createRouter(town({ relations: [restriction(101, 'only_straight_on', 3, 'E', 4)] })).route([P('D'), nearE])[0];
  assert.ok(lengthM(onlyStraight) > 500);
});

test('U-turns: never where the road goes on, only at a dead end', () => {
  const router = createRouter(town());
  const snapAt = p => router.snap(p);
  const forwardOnly = p => ({ ...snapAt(p), extra: [0, Infinity] }); // set off the way the road is drawn (west → east)
  const reversals = path => path.edges.filter((d, k) => k > 0 && d === (path.edges[k - 1] ^ 1)).length;
  // Heading east just past D, to a spot just behind: no U-turn at E, so round a block.
  const round = router.search(forwardOnly(between('D', 'E', 0.6)), snapAt(between('D', 'E', 0.3)), router.baseWeights);
  assert.equal(reversals(round), 0);
  assert.ok(round.edges.length >= 5);
  // Heading east into the dead end F–J, to a spot behind: turn round at J.
  const deadEnd = router.search(forwardOnly(between('F', 'J', 0.5)), snapAt(between('F', 'J', 0.2)), router.baseWeights);
  assert.equal(reversals(deadEnd), 1);
  assert.equal(deadEnd.edges.length, 2);
});

test('private roads: used to reach a place on them, never as a shortcut', () => {
  // A private diagonal from A to E would save ~130 m: not taken. A place on it can still be reached.
  const at2 = { ...at, X: [1.303, 103.801] };
  const nodes = Object.fromEntries(Object.entries(at2).map(([n, p]) => [n, p]));
  const ways = [...Object.entries(streets).map(([id, ab]) => ({ id: Number(id), nodes: [...ab] })),
    { id: 50, nodes: ['A', 'X', 'E'], tags: { highway: 'service', access: 'private' } }];
  const router = createRouter(buildRoadGraph(makeOsm({ nodes, ways })));
  assert.ok(Math.abs(lengthM(router.route([P('A'), P('E')])[0]) - 444) < 2, 'round by the public streets');
  const [toX] = router.route([P('A'), pt(...at2.X)]);
  assert.ok(Math.abs(lengthM(toX) - 157) < 2, 'straight down the private road to a place on it');
});

test('via points: the route goes through each one, in order', () => {
  const via = between('B', 'C', 0.5);
  const routes = createRouter(town()).route([P('G'), via, P('I')], { alternatives: 3 });
  assert.equal(routes.length, 1, 'no alternatives with via points (like OSRM)');
  const [r] = routes;
  assert.ok(closestM(r, via) < 1);
  assert.ok(distanceM(pt(r.coords[0][1], r.coords[0][0]), P('G')) < 1);
  assert.ok(distanceM(pt(r.coords.at(-1)[1], r.coords.at(-1)[0]), P('I')) < 1);
  assert.ok(lengthM(r) > 1000, 'up to B–C and back down');
});

test('alternatives: different routes, the quickest first; none asked, one route', () => {
  const router = createRouter(town());
  assert.equal(router.route([P('A'), P('I')]).length, 1);
  const routes = router.route([P('A'), P('I')], { alternatives: 2 });
  assert.ok(routes.length >= 2 && routes.length <= 3);
  const keys = routes.map(r => JSON.stringify(r.coords));
  assert.equal(new Set(keys).size, routes.length, 'all different');
  assert.ok(lengthM(routes[0]) <= Math.min(...routes.map(lengthM)) + 1);
});

test('start and end at the same spot: a route of length 0', () => {
  const [r] = createRouter(town()).route([P('E'), P('E')]);
  assert.equal(r.coords.length, 2);
  assert.deepEqual(r.dist, [0]);
});

// --- Live LTA speeds on the graph ----------------------------------------------------------

/** The directed edge driving from junction a to junction b. */
function edgeBetween(router, a, b) {
  const { nodeLat, nodeLon, pieceFrom, pieceTo } = router.graph;
  const node = name => [...nodeLat].findIndex((lat, i) => lat === Math.round(at[name][0] * 1e7) && nodeLon[i] === Math.round(at[name][1] * 1e7));
  const [u, v] = [node(a), node(b)];
  for (let p = 0; p < pieceFrom.length; p++) {
    if (pieceFrom[p] === u && pieceTo[p] === v) return 2 * p;
    if (pieceFrom[p] === v && pieceTo[p] === u) return 2 * p + 1;
  }
  throw new Error(`no road ${a}–${b}`);
}

const eastbound = band => makeLink({ from: at.D, to: at.F, band, category: 2 });
const westbound = band => makeLink({ from: at.F, to: at.D, band, category: 2 });
function liveRouter(links, options) {
  const router = createRouter(town({ tags: mainMiddle, ...options }));
  const index = buildSpeedIndex(links);
  const job = startLiveMatch(router);
  while (!continueLiveMatch(router, index, job, 1)) { /* one piece at a time, like the server */ }
  return { router, job, index, ...liveWeights(router, job, index) };
}

test('live speeds: a jammed road is avoided; a jam on the OTHER side of the road is not', () => {
  const { router, weights } = liveRouter([eastbound(1)]);
  const [normal] = router.route([P('D'), P('F')]);
  assert.ok(Math.abs(lengthM(normal) - 444) < 2, 'with normal speeds: straight along D–E–F');
  const [live] = router.route([P('D'), P('F')], { weights });
  assert.ok(lengthM(live) > 800, 'LTA says D→F crawls at 5 km/h: round by A–B–C or G–H–I');
  const other = liveRouter([westbound(1)]);
  assert.ok(Math.abs(lengthM(other.router.route([P('D'), P('F')], { weights: other.weights })[0]) - 444) < 2, 'eastbound: not slowed');
  assert.ok(lengthM(other.router.route([P('F'), P('D')], { weights: other.weights })[0]) > 800, 'westbound: avoided');
});

test('live speeds never make a road faster than normal; lights are counted only where there is no live speed', () => {
  const lights = { nodeTags: { E: { highway: 'traffic_signals' } } };
  const { router, job, weights, linksRead } = liveRouter([eastbound(8)], lights); // band 8: 70+ km/h
  assert.equal(linksRead, 1);
  const dToE = edgeBetween(router, 'D', 'E');
  assert.equal(job.hasLive[dToE], 1);
  assert.equal(router.baseWeights[dToE], router.normalS[dToE] + SETTINGS.roadGraph.signalWaitS, 'normal: driving + waiting at the light at E');
  assert.equal(weights[dToE], router.normalS[dToE], 'live: the measured speed already includes the wait, and is not faster than normal');
});

// --- The adapter: same interface as OSRM -----------------------------------------------------

test('the engine answers route(points, options) like OSRM; live speeds are used once matched, and follow each traffic refresh', async () => {
  let current = buildSpeedIndex([eastbound(1)]);
  const messages = [];
  const engine = createAstarEngine({ graph: town({ tags: mainMiddle }), getSpeedIndex: async () => current, log: m => messages.push(m) });
  assert.equal(typeof engine.name, 'string');
  const first = await engine.route([P('D'), P('F')], { alternatives: 3 });
  assert.ok(Math.abs(lengthM(first[0]) - 444) < 2, 'before the LTA links are matched: normal speeds');
  await engine.warmUp();
  assert.match(messages.join('\n'), /1 LTA links matched/);
  const jammed = await engine.route([P('D'), P('F')], { alternatives: 3 });
  assert.ok(lengthM(jammed[0]) > 800, 'jam avoided');
  current = buildSpeedIndex([eastbound(8)]); // the next download: traffic flows again
  const cleared = await engine.route([P('D'), P('F')]);
  assert.ok(Math.abs(lengthM(cleared[0]) - 444) < 2, 'straight again');
  assert.equal(engine.status.live, true);
});

test('the engine: no traffic (demo data) means normal speeds; an out-of-time request is abandoned', async () => {
  const engine = createAstarEngine({ graph: town(), getSpeedIndex: async () => buildSpeedIndex([]) });
  assert.equal((await engine.route([P('A'), P('I')])).length, 1);
  const failing = createAstarEngine({ graph: town(), getSpeedIndex: async () => { throw new Error('DataMall down'); } });
  assert.equal((await failing.route([P('A'), P('I')])).length, 1, 'a traffic failure never stops routing');
  await assert.rejects(engine.route([P('A'), P('I')], { signal: AbortSignal.abort() }), UpstreamError);
});

test('the planner and scoring work with our engine exactly as with OSRM', async () => {
  const engine = createAstarEngine({ graph: town() });
  const { routes } = await planRoutes({ from: P('A'), to: P('I'), engine, traffic: { speedIndex: buildSpeedIndex([]), hazards: [] } });
  assert.ok(routes.length >= 1);
  assert.ok(routes.every(r => r.summary.totalS > 0 && r.segTimes.length === r.dist.length));
});

test('settings: ROUTING_ENGINE=astar picks our own engine; OSRM stays the default; a missing graph file says how to build it', () => {
  const saved = { ...process.env };
  const noEnvFile = path.join(import.meta.dirname, 'no-such.env');
  try {
    delete process.env.ROUTING_ENGINE;
    assert.equal(loadConfig(noEnvFile).routingEngine, 'osrm');
    process.env.ROUTING_ENGINE = 'AStar ';
    assert.equal(loadConfig(noEnvFile).routingEngine, 'astar');
    process.env.ROUTING_ENGINE = 'valhalla';
    assert.equal(loadConfig(noEnvFile).routingEngine, 'osrm');
    assert.match(loadConfig(noEnvFile).roadGraphFile, /sg-road-graph\.bin\.gz$/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.throws(() => loadRoadGraph(path.join(import.meta.dirname, 'no-such-graph.bin.gz')), /npm run build-graph/);
});
