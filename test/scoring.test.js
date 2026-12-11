// Tests for the Brain's timing rules: speed-band matching (core/speedIndex.js),
// hazards (core/hazards.js) and route scoring (core/scoring.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpeedIndex } from '../server/core/speedIndex.js';
import { collectHazards } from '../server/core/hazards.js';
import { scoreRoute, liveSpeedKmh } from '../server/core/scoring.js';
import { makeRoute, makeLink } from './helpers.js';

// A 1.1 km road running east along latitude 1.30, normally driven at 60 km/h.
const WEST = [1.30, 103.80], EAST = [1.30, 103.81];
const eastbound = makeRoute([WEST, EAST], 60);
const noHazards = [];

test('a slow LTA link in the same direction makes the route slower', () => {
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 2, category: 2 })]); // 10-19 km/h
  const s = scoreRoute(eastbound, { speedIndex: index, hazards: noHazards });
  assert.ok(s.summary.withTrafficS > s.summary.freeFlowS * 3, `${s.summary.withTrafficS} vs ${s.summary.freeFlowS}`);
  assert.ok(s.segBands.every(b => b === 2));
});

test('a jam on the OTHER side of the road is ignored', () => {
  const index = buildSpeedIndex([makeLink({ from: EAST, to: WEST, band: 1, category: 1 })]); // westbound
  const s = scoreRoute(eastbound, { speedIndex: index, hazards: noHazards });
  assert.equal(s.summary.withTrafficS, s.summary.freeFlowS);
  assert.ok(s.segBands.every(b => b === 0));
});

test('small roads (category 5) are not trusted for timing', () => {
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 1, category: 5 })]);
  assert.equal(index.size, 0);
  const s = scoreRoute(eastbound, { speedIndex: index, hazards: noHazards });
  assert.equal(s.summary.withTrafficS, s.summary.freeFlowS);
});

test('free-flowing traffic (band 8) keeps the normal time', () => {
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 8, category: 1 })]);
  const s = scoreRoute(eastbound, { speedIndex: index, hazards: noHazards });
  assert.equal(s.summary.withTrafficS, s.summary.freeFlowS);
  assert.ok(s.segBands.every(b => b === 8));
});

test('speed never drops below the minimum (band 1 = 0-9 km/h)', () => {
  assert.equal(liveSpeedKmh({ band: 1, speedKmh: 2 }), 5);
  assert.equal(liveSpeedKmh({ band: 8, speedKmh: null }), null);
});

test('an accident right next to the route adds its delay; one 100 m away does not', () => {
  const near = collectHazards({ incidents: [{ type: 'Accident', lat: 1.30015, lon: 103.805, message: '' }] }); // ~17 m north
  const far = collectHazards({ incidents: [{ type: 'Accident', lat: 1.3009, lon: 103.805, message: '' }] });  // ~100 m north
  const sNear = scoreRoute(eastbound, { speedIndex: null, hazards: near });
  const sFar = scoreRoute(eastbound, { speedIndex: null, hazards: far });
  assert.equal(sNear.summary.hazardDelayS, 420);
  assert.equal(sNear.hits[0].label, 'Accident');
  assert.equal(sFar.summary.hazardDelayS, 0);
});

test('floods and driver reports become hazards with their own size and delay', () => {
  const h = collectHazards({
    floods: [{ lat: 1.3, lon: 103.8, radiusKm: 0.05, headline: 'Flash Flood Alert', description: '' }],
    reports: [{ kind: 'jam', lat: 1.3, lon: 103.8 }, { kind: 'nonsense', lat: 1.3, lon: 103.8 }],
  });
  assert.equal(h.length, 2); // the unknown report kind is dropped
  assert.equal(h[0].radiusM, 120); // PUB's 50 m broadcast radius is raised to the 120 m minimum
  assert.equal(h[0].delayS, 1800);
  assert.equal(h[1].label, 'Reported jam');
});
