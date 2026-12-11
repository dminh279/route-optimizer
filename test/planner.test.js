// Tests for core/planner.js: choosing routes, detours, and the "should I switch?" decision.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRoutes, rankRoutes, decideReroute } from '../server/core/planner.js';
import { collectHazards } from '../server/core/hazards.js';
import { scoreRoute } from '../server/core/scoring.js';
import { makeRoute, fakeEngine } from './helpers.js';

const A = { lat: 1.30, lon: 103.80 }, B = { lat: 1.30, lon: 103.82 };
// Short route: straight east (2.2 km). Long route: bends north and back (~2.4 km).
const short = makeRoute([[1.30, 103.80], [1.30, 103.82]], 60);
const long = makeRoute([[1.30, 103.80], [1.304, 103.81], [1.30, 103.82]], 60);
const roadBlockOnShort = collectHazards({ incidents: [{ type: 'Road Block', lat: 1.30, lon: 103.81, message: '' }] });

test('the route through a road block loses to a longer clear route', async () => {
  const engine = fakeEngine(points => (points.length === 2 ? [short, long] : []));
  const routes = await planRoutes({ from: A, to: B, engine, traffic: { speedIndex: null, hazards: roadBlockOnShort } });
  assert.equal(routes[0].hits.length, 0, 'fastest route avoids the road block');
  assert.ok(routes[0].summary.lengthM > routes[1].summary.lengthM);
  assert.equal(routes[1].hits[0].label, 'Road Block');
});

test('a costly hazard on the best route triggers two detour requests (one each side)', async () => {
  const engine = fakeEngine(points => (points.length === 2 ? [short] : [long]));
  const routes = await planRoutes({ from: A, to: B, engine, traffic: { speedIndex: null, hazards: roadBlockOnShort } });
  const viaCalls = engine.calls.filter(c => c.points.length === 3);
  assert.equal(viaCalls.length, 2);
  assert.ok(viaCalls[0].points[1].lat > 1.30 !== viaCalls[1].points[1].lat > 1.30, 'via points on opposite sides');
  assert.equal(routes[0].detour, true);
});

test('no detours are requested when the best route is clear', async () => {
  const engine = fakeEngine(() => [short]);
  await planRoutes({ from: A, to: B, engine, traffic: { speedIndex: null, hazards: [] } });
  assert.equal(engine.calls.length, 1);
});

test('rankRoutes removes duplicates and sorts fastest first', () => {
  const t = { speedIndex: null, hazards: [] };
  const ranked = rankRoutes([scoreRoute(long, t), scoreRoute(short, t), scoreRoute(short, t)]);
  assert.equal(ranked.length, 2);
  assert.ok(ranked[0].summary.totalS <= ranked[1].summary.totalS);
});

test('reroute: switch away from an accident when the alternative is clearly faster', async () => {
  const accident = collectHazards({ incidents: [{ type: 'Accident', lat: 1.30, lon: 103.81, message: '' }] });
  const engine = fakeEngine(points => (points.length === 2 ? [long] : []));
  const d = await decideReroute({ position: A, to: B, current: short, engine, traffic: { speedIndex: null, hazards: accident } });
  assert.equal(d.shouldSwitch, true);
  assert.ok(d.savingS > 60);
  assert.match(d.reason, /Accident/);
});

test('reroute: stay when nothing is faster', async () => {
  const engine = fakeEngine(() => [short]);
  const d = await decideReroute({ position: A, to: B, current: short, engine, traffic: { speedIndex: null, hazards: [] } });
  assert.equal(d.shouldSwitch, false);
});
