// Tests for road closures as BARRIERS: blocked routes, the search around closures,
// "no way through", lifting a closure, and the car stopping in front of one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectHazards } from '../server/core/hazards.js';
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

test('a closure right where the route STARTS is ignored (a car stopped there can drive away)', () => {
  assert.equal(scoreRoute(straight, { hazards: closureAt(1.30, 103.8001) }).summary.blocked, false);
});

test('when every candidate is closed, the planner searches around the closure and finds an open way', async () => {
  // Direct request → only the straight (closed) route. Via a point north of the closure → the northern route.
  const engine = fakeEngine(points => (points.length === 2 ? [straight] : points[1].lat > 1.30 ? [northern] : [straight]));
  const routes = await planRoutes({ from: A, to: B, engine, traffic: { hazards: middleClosed } });
  assert.equal(routes[0].summary.blocked, false, 'an open route comes first');
  assert.equal(routes[0].detour, true);
  assert.ok(engine.calls.some(c => c.points.length === 3), 'it asked for routes via side points');
});

test('when no open way exists, routes come back blocked, and a driver gets "no way through"', async () => {
  const engine = fakeEngine(() => [straight]); // every route goes through the closure
  const routes = await planRoutes({ from: A, to: B, engine, traffic: { hazards: middleClosed } });
  assert.ok(routes.length > 0 && routes.every(r => r.summary.blocked));
  assert.ok(engine.calls.length <= 1 + 8, 'the search is limited');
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
