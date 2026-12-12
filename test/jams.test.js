// Tests for REPORTED JAMS as slow stretches of road: the route's time includes crawling
// through the jam, the simulated car really crawls (and says why), nothing is counted twice,
// and the driver is rerouted when going round the jam is faster.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectHazards } from '../server/core/hazards.js';
import { scoreRoute } from '../server/core/scoring.js';
import { buildSpeedIndex } from '../server/core/speedIndex.js';
import { decideReroute } from '../server/core/planner.js';
import { SETTINGS } from '../server/core/settings.js';
import { createMotion } from '../public/js/motion.js';
import { makeRoute, makeLink, fakeEngine } from './helpers.js';

const A = { lat: 1.30, lon: 103.80 }, B = { lat: 1.30, lon: 103.82 };
const straight = makeRoute([[1.30, 103.80], [1.30, 103.82]], 60);                  // 2.2 km east at 60 km/h
const northern = makeRoute([[1.30, 103.80], [1.306, 103.81], [1.30, 103.82]], 60); // swings ~650 m north
const jamAt = (lat, lon, id = 1) => collectHazards({ reports: [{ id, kind: 'jam', lat, lon }] });
const midJam = jamAt(1.30, 103.81); // halfway along the straight route
const { queueM, speedKmh } = SETTINGS.reports.jam.crawl;
const middleM = straight.dist.reduce((a, b) => a + b, 0) / 2;

test('a reported jam makes the 500 m before it crawl at 8 km/h, and the route time includes that crawl', () => {
  const clear = scoreRoute(straight, { hazards: [] });
  const jammed = scoreRoute(straight, { hazards: midJam });
  const [zone] = jammed.jams;
  assert.ok(Math.abs(zone.toM - middleM) < 5, `jam spot ${zone.toM.toFixed(0)} m along, expected ~${middleM.toFixed(0)}`);
  assert.ok(Math.abs(zone.toM - zone.fromM - queueM) < 1, 'the slow stretch is the queue before the spot');

  // Driving time of the slow stretch = its length at crawling speed.
  let cum = 0, crawlS = 0;
  jammed.dist.forEach((d, i) => { if (cum >= zone.fromM && cum + d <= zone.toM) crawlS += jammed.segTimes[i]; cum += d; });
  const expectedExtra = queueM / (speedKmh / 3.6) - queueM / (60 / 3.6); // 225 s - 30 s
  assert.ok(Math.abs(jammed.hits[0].delayS - expectedExtra) < 5, `jam adds ${jammed.hits[0].delayS.toFixed(0)} s, expected ~${expectedExtra.toFixed(0)}`);
  assert.ok(Math.abs(jammed.summary.totalS - clear.summary.totalS - jammed.hits[0].delayS) < 1e-6, 'the route time goes up by exactly that');
  assert.ok(crawlS > 200, 'the pieces in the queue really are slow');
  assert.ok(jammed.segBands.some(b => b === 1), 'the jam shows red on the route');
});

test('no double counting: on a road that LTA already shows crawling, a jam report adds (almost) nothing', () => {
  const crawling = buildSpeedIndex([makeLink({ from: [1.30, 103.80], to: [1.30, 103.82], band: 1, category: 2 })]); // ~5 km/h
  const s = scoreRoute(straight, { speedIndex: crawling, hazards: midJam });
  assert.ok(s.hits[0].delayS < 1, `adds ${s.hits[0].delayS.toFixed(1)} s`);
});

test('two jam reports on the same queue do not count it twice', () => {
  const one = scoreRoute(straight, { hazards: midJam });
  const two = scoreRoute(straight, { hazards: [...midJam, ...jamAt(1.30, 103.8101, 2)] });
  assert.ok(two.summary.totalS - one.summary.totalS < 10, `second report adds ${(two.summary.totalS - one.summary.totalS).toFixed(0)} s`);
});

test('the simulated car slows down before the jam, crawls through it, then speeds up again', () => {
  const car = createMotion(scoreRoute(straight, { hazards: midJam }), 0, { topSpeedKmh: 60 });
  const seen = [];
  let t = 0;
  while (!car.atEnd() && t < 2000) { car.advance(0.5); t += 0.5; seen.push(car.position()); }
  const crawling = seen.filter(p => p.reason === 'crawling in a jam');
  assert.ok(crawling.length > 100, 'it spends minutes crawling');
  // At the queue's two ends a piece of road is only partly in the jam, so it gets an average speed.
  const atCrawl = crawling.filter(p => p.speedKmh <= speedKmh + 0.1).length;
  assert.ok(atCrawl / crawling.length >= 0.9, `${atCrawl} of ${crawling.length} samples at crawling speed`);
  assert.ok(seen.some(p => p.reason === 'slowing for a jam ahead'), 'it brakes before the queue, not in it');
  const after = seen.slice(seen.lastIndexOf(crawling[crawling.length - 1]) + 1);
  assert.ok(after.some(p => p.speedKmh > 40), 'and speeds up again after it');
  const planned = scoreRoute(straight, { hazards: midJam }).summary.totalS;
  assert.ok(Math.abs(t - planned) / planned < 0.15, `drive took ${t.toFixed(0)} s, plan said ${planned.toFixed(0)} s`);
});

test('a jam ahead reroutes the driver when going round it is faster, and says why', async () => {
  const engine = fakeEngine(points => (points.length === 2 ? [straight, northern] : [northern]));
  const d = await decideReroute({ position: A, to: B, current: straight, engine, traffic: { hazards: midJam } });
  assert.equal(d.shouldSwitch, true);
  assert.match(d.reason, /Reported jam/);
  assert.ok(d.savingS >= 60);
});

test('if going round is even slower, the driver stays and crawls through', async () => {
  const farAround = makeRoute([[1.30, 103.80], [1.33, 103.81], [1.30, 103.82]], 60); // a ~7 km loop
  const engine = fakeEngine(points => (points.length === 2 ? [straight, farAround] : [farAround]));
  const d = await decideReroute({ position: A, to: B, current: straight, engine, traffic: { hazards: midJam } });
  assert.equal(d.shouldSwitch, false);
  assert.equal(d.current.jams.length, 1, 'the route kept includes the crawl');
});
