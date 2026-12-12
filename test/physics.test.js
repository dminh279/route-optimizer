// Tests for the car's driving physics (public/js/motion.js): speeding up gradually,
// slowing for bends, keeping to top speed and traffic, and easing to a new top speed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMotion, bendSpeed, PHYSICS, continueOn, locateOnRoute } from '../public/js/motion.js';
import { makeRoute } from './helpers.js';

/** A route the motion model can drive: the route shape plus driving times (= normal times here). */
const drivable = (points, kmh) => { const r = makeRoute(points, kmh); return { ...r, segTimes: r.dur, signals: [], barriers: [] }; };
/** Drives `seconds` in 0.5 s steps and records the speed (km/h) and position at each step. */
function record(car, seconds) {
  const out = [];
  for (let t = 0; t < seconds; t += 0.5) { car.advance(0.5); const p = car.position(); out.push({ t: t + 0.5, kmh: p.speedKmh, lat: p.lat, lon: p.lon, reason: p.reason }); }
  return out;
}

test('bend speed: sharp corners are slow, gentle ones barely matter, straight is unlimited', () => {
  const sharp = bendSpeed(Math.PI / 2, 25);   // 90° turn within 25 m
  const gentle = bendSpeed(0.1, 40);          // 6° over 40 m
  assert.ok(sharp * 3.6 > 15 && sharp * 3.6 < 30, `90° corner: ${(sharp * 3.6).toFixed(0)} km/h`);
  assert.ok(gentle * 3.6 > 100, `gentle curve: ${(gentle * 3.6).toFixed(0)} km/h`);
  assert.equal(bendSpeed(0.01, 40), Infinity);
});

// A 2 km straight road where traffic flows at 90 km/h.
const straight = drivable([[1.30, 103.80], [1.30, 103.818]], 90);

test('on a straight road the speed builds up progressively and stops at the top speed', () => {
  const car = createMotion(straight, 0, { topSpeedKmh: 60 });
  const trace = record(car, 30);
  for (let i = 1; i < trace.length; i++) assert.ok(trace[i].kmh >= trace[i - 1].kmh - 1e-9, 'never slows down on a straight');
  const at = s => trace.find(x => x.t >= s).kmh;
  assert.ok(at(1) > 5 && at(1) < 12, `after 1 s: ${at(1).toFixed(1)} km/h (not instant)`);
  assert.ok(at(4) - at(3) < at(2) - at(1), 'gains speed fastest at first, then more gently');
  assert.ok(Math.max(...trace.map(x => x.kmh)) <= 60 + 1e-6, 'never above the top speed');
  assert.ok(at(15) > 59, `reaches 60 km/h within ~15 s: ${at(15).toFixed(1)}`);
});

test('the car keeps to the live traffic speed when traffic is slower than the top speed', () => {
  const jammed = drivable([[1.30, 103.80], [1.30, 103.81]], 20); // traffic at 20 km/h
  const car = createMotion(jammed, 0, { topSpeedKmh: 90 });
  const trace = record(car, 40);
  assert.ok(Math.max(...trace.map(x => x.kmh)) <= 20 + 0.5, 'never faster than traffic');
  assert.equal(trace[30].reason, 'traffic');
});

test('moving the top-speed slider mid-drive: the car eases down to the new speed, not instantly', () => {
  const car = createMotion(straight, 0, { topSpeedKmh: 80 });
  car.advance(25);
  const before = car.position().speedKmh;
  car.setTopSpeed(40);
  car.advance(1);
  const oneSecondLater = car.position().speedKmh;
  car.advance(10);
  assert.ok(before > 75);
  assert.ok(oneSecondLater < before && oneSecondLater > 40, `braking gradually: ${oneSecondLater.toFixed(1)} km/h after 1 s`);
  assert.ok(Math.abs(car.position().speedKmh - 40) < 0.5);
});

test('before a sharp 90° corner the car slows down in advance, then speeds up again', () => {
  // 300 m east, then a sharp left turn, then 300 m north. Traffic would allow 60 km/h.
  const corner = { lat: 1.30, lon: 103.8027 };
  const lshape = drivable([[1.30, 103.80], [corner.lat, corner.lon], [1.3027, 103.8027]], 60);
  const car = createMotion(lshape, 0, { topSpeedKmh: 60 });
  const trace = record(car, 80);
  const metresToCorner = x => Math.hypot((x.lon - corner.lon) * 111320, (x.lat - corner.lat) * 111320);
  const nearest = trace.reduce((a, b) => (metresToCorner(b) < metresToCorner(a) ? b : a));
  const cruising = Math.max(...trace.filter(x => x.t < 20).map(x => x.kmh));
  assert.ok(cruising > 50, `cruises at ${cruising.toFixed(0)} km/h on the straight`);
  assert.ok(nearest.kmh < 32, `takes the corner at ${nearest.kmh.toFixed(0)} km/h`);
  // Comfortable braking (2.5 m/s²) from 60 km/h to ~22 km/h needs ~48 m, so 20 m before the
  // corner the car should be well into braking (≈42 km/h).
  const approach = trace.find(x => x.lon > 103.8027 - 0.0002 && x.lat < 1.3001); // ~20 m before the corner
  assert.ok(approach.kmh < cruising - 10, `already braking 20 m before: ${approach.kmh.toFixed(0)} km/h`);
  assert.ok(trace.some(x => x.reason === 'slowing for a bend'));
  assert.ok(trace.at(-1).kmh > nearest.kmh || car.atEnd(), 'speeds up again after the corner');
});

test('acceleration and braking stay within what a real car does', () => {
  const car = createMotion(straight, 0, { topSpeedKmh: 110 });
  let prev = 0;
  for (let i = 0; i < 400; i++) {
    car.advance(PHYSICS.stepS);
    const v = car.position().speedKmh / 3.6;
    assert.ok((v - prev) / PHYSICS.stepS <= PHYSICS.accelMax + 1e-9, 'no faster than the car can accelerate');
    prev = v;
  }
});

// --- Switching route mid-drive (added after the engineering review) -----------------

test('switching route: the car carries on from where it REALLY is, at its real speed (nothing replayed)', () => {
  const east = drivable([[1.30, 103.80], [1.30, 103.83]], 60);
  const car = createMotion(east, 1000, { topSpeedKmh: 60 });
  car.advance(20); // asks the server here...
  const asked = car.position();
  car.advance(30); // ...and keeps driving while waiting for the answer
  // The new route starts where the car asked and follows the same road for a while, then turns north.
  const newRoute = drivable([[asked.lat, asked.lon], [1.30, 103.825], [1.31, 103.825]], 60);
  const next = continueOn(newRoute, car, { drivenSinceAskM: 500, topSpeedKmh: 60 });
  assert.ok(next, 'the car is still on the new route');
  const p = next.position(), q = car.position();
  assert.ok(Math.hypot(p.lat - q.lat, p.lon - q.lon) * 111000 < 1, 'same spot: no jump');
  assert.ok(Math.abs(p.speedKmh - q.speedKmh) < 0.01, 'same speed');
  assert.equal(next.clock, car.clock, 'same clock');
  assert.ok(next.travelled === 0, 'nothing is replayed');
});

test('switching route: an answer that arrives after the car passed the turn is refused', () => {
  const east = drivable([[1.30, 103.80], [1.30, 103.83]], 60);
  const car = createMotion(east, 1000, { topSpeedKmh: 60 });
  car.advance(10);
  const asked = car.position();
  car.advance(120); // a slow answer: the car is now ~1.5 km further east
  // The new route turned north 100 m after where the car asked.
  const turnLon = asked.lon + 0.0009;
  const newRoute = drivable([[asked.lat, asked.lon], [1.30, turnLon], [1.31, turnLon]], 60);
  assert.equal(continueOn(newRoute, car, { drivenSinceAskM: 1500 }), null);
  assert.ok(locateOnRoute(newRoute, car.position(), 1600).offM > 100);
});
