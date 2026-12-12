// Tests for road closures as BARRIERS: blocked routes, the search around closures,
// "no way through", lifting a closure, and the car stopping in front of one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectHazards } from '../server/core/hazards.js';
import { SETTINGS } from '../server/core/settings.js';
import { scoreRoute } from '../server/core/scoring.js';
import { planRoutes, decideReroute } from '../server/core/planner.js';
import { createReportStore } from '../server/services/reportStore.js';
import { createMotion } from '../public/js/motion.js';
import { makeRoute, fakeEngine } from './helpers.js';

const A = { lat: 1.30, lon: 103.80 }, B = { lat: 1.30, lon: 103.82 };
const straight = makeRoute([[1.30, 103.80], [1.30, 103.82]], 60);            // through the middle
const northern = makeRoute([[1.30, 103.80], [1.306, 103.81], [1.30, 103.82]], 60); // swings ~650 m north
const closureAt = (lat, lon, id = 1) => collectHazards({ reports: [{ id, kind: 'closure', lat, lon }] });
const middleClosed = closureAt(1.30, 103.81);

test('a closure is a barrier: the route is blocked and the car must stop before it', () => {
  const [h] = middleClosed;
  assert.equal(h.blocking, true);
  const s = scoreRoute(straight, { hazards: middleClosed });
  assert.equal(s.summary.blocked, true);
  assert.equal(s.barriers.length, 1);
  assert.ok(s.barriers[0].segIndex > 0);
  assert.equal(scoreRoute(northern, { hazards: middleClosed }).summary.blocked, false);
});

test('starting right next to a closure: driving AWAY is allowed, driving INTO it is blocked on the spot', () => {
  // The straight route heads east. 11 m BEHIND the start (west): the car can drive away.
  assert.equal(scoreRoute(straight, { hazards: closureAt(1.30, 103.7999) }).summary.blocked, false);
  // 11 m AHEAD of the start (east): it used to be ignored, so the car drove straight through it.
  const ahead = scoreRoute(straight, { hazards: closureAt(1.30, 103.8001) });
  assert.equal(ahead.summary.blocked, true);
  assert.deepEqual([ahead.barriers[0].segIndex, ahead.barriers[0].alongM], [0, 0], 'the car must stay where it is');
});

test('a route that leaves a hazard and comes back into it later counts it', () => {
  // Starts 11 m from a closure, drives away east, then loops back west past it.
  const loop = makeRoute([[1.30, 103.80], [1.30, 103.803], [1.3002, 103.803], [1.3002, 103.7995]], 60);
  const s = scoreRoute(loop, { hazards: closureAt(1.30, 103.7999) });
  assert.equal(s.summary.blocked, true);
  assert.ok(s.barriers[0].segIndex > 10, 'blocked where it comes back, not at the start');
});

test('the barrier is where the route ENTERS the closure, even in the middle of a long piece', () => {
  // One straight 2.2 km piece (OSRM pieces on long straight roads can be hundreds of metres).
  const onePiece = makeRoute([[1.30, 103.80], [1.30, 103.82]], 60, 5000);
  assert.equal(onePiece.dist.length, 1);
  const s = scoreRoute(onePiece, { hazards: middleClosed });
  const closureAlongM = onePiece.dist[0] / 2;
  assert.ok(Math.abs(s.barriers[0].alongM - (closureAlongM - 40)) < 1, `barrier ${s.barriers[0].alongM.toFixed(0)} m in, closure at ${closureAlongM.toFixed(0)} m`);
  const car = createMotion(s, 0);
  car.advance(600);
  assert.ok(Math.abs(car.position().lon - 103.81) * 111000 < 45, 'the car waits about 41 m before the closure, not at the start of the piece');
});

test('when every candidate is closed, the planner searches around the closure and finds an open way', async () => {
  // Direct request → only the straight (closed) route. Via a point north of the closure → the northern route.
  const engine = fakeEngine(points => (points.length === 2 ? [straight] : points[1].lat > 1.30 ? [northern] : [straight]));
  const { routes } = await planRoutes({ from: A, to: B, engine, traffic: { hazards: middleClosed } });
  assert.equal(routes[0].summary.blocked, false, 'an open route comes first');
  assert.equal(routes[0].detour, true);
  assert.ok(engine.calls.some(c => c.points.length === 3), 'it asked for routes via side points');
});

test('when no open way exists, routes come back blocked, and a driver gets "no way through"', async () => {
  const engine = fakeEngine(() => [straight]); // every route goes through the closure
  const { routes, incomplete } = await planRoutes({ from: A, to: B, engine, traffic: { hazards: middleClosed } });
  assert.ok(routes.length > 0 && routes.every(r => r.summary.blocked));
  assert.equal(incomplete, false, 'every request was answered, so this is a real "none found"');
  assert.ok(engine.calls.length <= 1 + 8, 'the search is limited');
  const asked = engine.calls.map(c => JSON.stringify(c.points));
  assert.equal(new Set(asked).size, asked.length, 'no request is sent twice');
  const d = await decideReroute({ position: A, to: B, current: straight, engine, traffic: { hazards: middleClosed } });
  assert.equal(d.noWayThrough, true);
  assert.equal(d.shouldSwitch, false);
});

test('if the road ahead is closed and an open way exists, the driver switches (even if it is slower)', async () => {
  const engine = fakeEngine(points => (points.length === 2 ? [straight] : points[1].lat > 1.30 ? [northern] : [straight]));
  const d = await decideReroute({ position: A, to: B, current: straight, engine, traffic: { hazards: middleClosed } });
  assert.equal(d.shouldSwitch, true);
  assert.equal(d.best.summary.blocked, false);
  assert.match(d.reason, /road closure/i);
});

test('lifting one closure removes only that one', () => {
  const store = createReportStore();
  const a = store.add({ kind: 'closure', lat: 1.30, lon: 103.81 });
  store.add({ kind: 'closure', lat: 1.31, lon: 103.81 });
  assert.equal(store.remove(a.id), true);
  assert.equal(store.remove(a.id), false, 'already gone');
  assert.equal(store.list().length, 1);
});

test('the car stops in front of a closure and stays there; it tells how far the closure is', () => {
  const scored = scoreRoute(straight, { hazards: middleClosed });
  const car = createMotion(scored, 0);
  car.advance(5);
  const ahead = car.barrierAhead();
  assert.ok(ahead.distanceM > 0 && ahead.distanceM < 1112, `closure ${ahead.distanceM} m ahead`);
  car.advance(3600); // an hour later
  assert.equal(car.position().blocked, true);
  assert.equal(car.atEnd(), false);
  assert.equal(car.barrierAhead().distanceM, 0);
  assert.equal(car.secondsLeft(), Infinity);
});

test('if the routing service FAILS during the search, the answer says the search was incomplete', async () => {
  // The first request works (the straight, closed route); every detour request fails.
  const engine = fakeEngine(points => { if (points.length === 2) return [straight]; throw new Error('HTTP 503'); });
  const { routes, incomplete } = await planRoutes({ from: A, to: B, engine, traffic: { hazards: middleClosed } });
  assert.ok(routes.every(r => r.summary.blocked));
  assert.equal(incomplete, true, 'not a proven "no way through"');
  const d = await decideReroute({ position: A, to: B, current: straight, engine, traffic: { hazards: middleClosed } });
  assert.equal(d.noWayThrough, true);
  assert.equal(d.incomplete, true);
});

test('optional requests share one time budget: a hanging routing service cannot stall planning', async () => {
  const saved = SETTINGS.optionalRequestsBudgetMs;
  SETTINGS.optionalRequestsBudgetMs = 150;
  try {
    // Detour requests hang until they are abandoned (like a request that never gets an answer).
    const engine = fakeEngine((points, { signal } = {}) => (points.length === 2 ? [straight]
      : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))));
    const started = Date.now();
    const { incomplete } = await planRoutes({ from: A, to: B, engine, traffic: { hazards: middleClosed } });
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    assert.equal(incomplete, true);
  } finally {
    SETTINGS.optionalRequestsBudgetMs = saved;
  }
});
