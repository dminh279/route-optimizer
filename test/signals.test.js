// Tests for SIMULATED traffic-light phases (shared/signalTiming.js, server/core/signalPlan.js)
// and for how the pretend car behaves at them (public/js/motion.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signalState, approachAxis, expectedWaitS } from '../shared/signalTiming.js';
import { signalPlan } from '../server/core/signalPlan.js';
import { createMotion } from '../public/js/motion.js';

const crossroads = { cycleS: 100, greenS: 40, amberS: 3, offsetS: 0, axes: 2 };

test('a light goes green → amber → red, counting down to each change', () => {
  assert.deepEqual(signalState(crossroads, 0, 10), { color: 'green', secondsLeft: 30, secondsToGreen: 0 });
  assert.equal(signalState(crossroads, 0, 41).color, 'amber');
  const red = signalState(crossroads, 0, 60);
  assert.equal(red.color, 'red');
  assert.equal(red.secondsToGreen, 40);
  assert.equal(signalState(crossroads, 0, 100).color, 'green', 'a new round starts');
});

test('at a crossroads, north-south and east-west never have green at the same time', () => {
  for (let t = 0; t < 100; t += 0.5) {
    const ns = signalState(crossroads, 0, t).color, ew = signalState(crossroads, 1, t).color;
    assert.ok(!(ns === 'green' && ew === 'green'), `both green at t=${t}`);
  }
  assert.equal(approachAxis(5), 0);    // heading north
  assert.equal(approachAxis(185), 0);  // heading south
  assert.equal(approachAxis(92), 1);   // heading east
  assert.equal(approachAxis(-80), 1);  // heading west
});

test('the average-wait formula matches cars arriving at random moments', () => {
  let total = 0, n = 0;
  for (let t = 0; t < 100; t += 0.01, n++) total += signalState(crossroads, 0, t).secondsToGreen;
  assert.ok(Math.abs(total / n - expectedWaitS(crossroads)) < 0.1, `${total / n} vs ${expectedWaitS(crossroads)}`);
});

test('timetables are fixed per junction, realistic, and fit both directions in one round', () => {
  const j = { lat: 1.3293, lon: 103.9309, heads: 10 };
  assert.deepEqual(signalPlan(j), signalPlan({ ...j }), 'same junction, same timetable');
  for (const heads of [2, 8, 20]) {
    const p = signalPlan({ ...j, heads });
    assert.ok(p.cycleS >= 60 && p.cycleS <= 150);
    if (p.axes === 2) assert.ok(2 * (p.greenS + p.amberS) <= p.cycleS, 'both directions fit in one round');
  }
  assert.equal(signalPlan({ ...j, heads: 3 }).axes, 1, 'few heads = pedestrian crossing');
});

// --- The pretend car ---------------------------------------------------------------
// A straight 200 m road in 4 pieces of 50 m, 5 s each (36 km/h), with one light at 100 m.
const route = {
  coords: [[103.800, 1.30], [103.8005, 1.30], [103.801, 1.30], [103.8015, 1.30], [103.802, 1.30]],
  dist: [50, 50, 50, 50], dur: [5, 5, 5, 5], segTimes: [5, 5, 5, 5],
  signals: [{ segIndex: 2, alongM: 0, lat: 1.30, lon: 103.801, axis: 0, plan: crossroads, expectedWaitS: expectedWaitS(crossroads) }],
};

// The car starts standing still, speeds up to the traffic speed (36 km/h) and reaches the
// light (stop line at 99 m) after roughly 12 s.

test('on GREEN the car drives straight through the light without stopping', () => {
  const car = createMotion(route, 0, { topSpeedKmh: 100 }); // arrives ~12 s: green (0–40 s)
  car.advance(60);
  assert.ok(car.atEnd());
  assert.equal(car.stats.stopsMade, 0);
});

test('on RED the car brakes, stops AT the line, waits until green, then pulls away', () => {
  const car = createMotion(route, 45, { topSpeedKmh: 100 }); // arrives ~clock 57: red until 100
  car.advance(25);                                           // clock 70: stopped, still red
  const here = car.currentLight();
  assert.equal(car.position().waiting, true);
  assert.equal(here.state.color, 'red');
  assert.ok(here.distanceM < 0.2, `stopped ${here.distanceM} m before the line`);
  const stoppedAt = car.position();
  car.advance(25);                                           // clock 95: still red, hasn't moved
  assert.deepEqual(car.position(), stoppedAt);
  car.advance(6);                                            // green at clock 100: moving again
  assert.equal(car.position().waiting, false);
  assert.ok(car.position().speedKmh > 0);
  car.advance(40);
  assert.ok(car.atEnd());
  assert.equal(car.stats.stopsMade, 1);
  assert.ok(car.stats.waitedS > 35 && car.stats.waitedS < 50, `waited ${car.stats.waitedS} s`);
});

test('the car tells how far the next light is, and where a point ahead is', () => {
  const car = createMotion(route, 0, { topSpeedKmh: 100 });
  assert.ok(Math.abs(car.currentLight().distanceM - 99) < 1e-6); // the stop line is 1 m before the light
  car.advance(5);
  const left = car.currentLight().distanceM;
  const travelled = 99 - left;
  assert.ok(travelled > 15 && travelled < 40, `travelled ${travelled} m in 5 s from standstill`);
  const here = car.pointAhead(0);
  assert.ok(Math.abs(here.lon - (103.800 + travelled * 0.00001)) < 1e-7); // 50 m per 0.0005° in this test road
});
