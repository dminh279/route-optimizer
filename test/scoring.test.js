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

// --- Added after the engineering review ---------------------------------------------

test('no double counting: an accident whose queue LTA already measures adds only what is not measured', () => {
  // The whole 1.1 km road crawls at band 2 (~15 km/h): live speed already adds ~3.4 min.
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 2, category: 2 })]);
  const accident = collectHazards({ incidents: [{ type: 'Accident', lat: 1.30015, lon: 103.809, message: '' }] }); // near the east end
  const s = scoreRoute(eastbound, { speedIndex: index, hazards: accident });
  const measured = s.summary.withTrafficS - s.summary.freeFlowS;
  assert.ok(measured > 150, `live speed adds ${measured.toFixed(0)} s`);
  assert.ok(Math.abs(s.hits[0].measuredS + s.hits[0].delayS - 420) < 1e-6, 'measured + still to add = the 7 min estimate');
  assert.ok(s.hits[0].delayS < 420 - 150, `adds only ${s.hits[0].delayS.toFixed(0)} s on top`);
  // Not the sum of both: the queue before the accident is counted once.
  assert.ok(s.summary.totalS < s.summary.freeFlowS + measured + 420 - 150, 'not counted twice');
  assert.ok(s.summary.totalS >= s.summary.freeFlowS + 420, 'still at least the 7 min estimate');
});

test('"avoid" hazards (floods, road blocks) always count in full, even on a slow road', () => {
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 2, category: 2 })]);
  const hazards = collectHazards({
    incidents: [{ type: 'Road Block', lat: 1.30015, lon: 103.809, message: '' }],
    floods: [{ lat: 1.3002, lon: 103.808, radiusKm: 0.05, headline: 'Flash Flood Alert', description: '' }],
  });
  const s = scoreRoute(eastbound, { speedIndex: index, hazards });
  assert.equal(s.summary.hazardDelayS, 1800 + 1800);
  assert.ok(s.hits.every(h => h.measuredS === 0));
});

test('live coverage: the share of the route that has a live LTA speed reading', () => {
  const half = buildSpeedIndex([makeLink({ from: WEST, to: [1.30, 103.805], band: 4, category: 2 })]);
  assert.ok(Math.abs(scoreRoute(eastbound, { speedIndex: half, hazards: noHazards }).summary.liveCoverage - 0.5) < 0.05);
  assert.equal(scoreRoute(eastbound, { speedIndex: null, hazards: noHazards }).summary.liveCoverage, 0);
});

test('hazards are listed in driving order (the search steers around the FIRST closure first)', () => {
  const two = collectHazards({ reports: [{ id: 1, kind: 'closure', lat: 1.30, lon: 103.808 }, { id: 2, kind: 'closure', lat: 1.30, lon: 103.802 }] });
  const s = scoreRoute(eastbound, { speedIndex: null, hazards: two });
  assert.deepEqual(s.hits.map(h => h.reportId), [2, 1]);
  assert.equal(s.barriers[0].reportId, 2);
});
