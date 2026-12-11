// Tests for core/linkGrid.js (the "street directory") and selectNearby (the "Nearby only" view).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLinkGrid } from '../server/core/linkGrid.js';
import { buildSpeedIndex } from '../server/core/speedIndex.js';
import { selectNearby } from '../server/services/trafficService.js';
import { buildJunctionIndex } from '../server/core/junctions.js';
import { makeLink } from './helpers.js';

// Three east-west roads: one at the centre, one ~1.1 km north, one ~11 km north.
const centre = makeLink({ from: [1.30, 103.800], to: [1.30, 103.801], band: 3, category: 2, roadName: 'CENTRE ROAD' });
const north1k = makeLink({ from: [1.31, 103.800], to: [1.31, 103.801], band: 8, category: 1, roadName: 'NORTH EXPRESSWAY' });
const far = makeLink({ from: [1.40, 103.800], to: [1.40, 103.801], band: 5, category: 2, roadName: 'FAR ROAD' });
const small = makeLink({ from: [1.3002, 103.8005], to: [1.3002, 103.8006], band: 2, category: 5, roadName: 'LITTLE LANE' });

test('within(): finds every road in a radius, each once', () => {
  const grid = buildLinkGrid([centre, north1k, far]);
  assert.deepEqual(grid.within(1.30, 103.8005, 500).map(l => l.roadName), ['CENTRE ROAD']);
  assert.deepEqual(grid.within(1.30, 103.8005, 3000).map(l => l.roadName).sort(), ['CENTRE ROAD', 'NORTH EXPRESSWAY']);
});

test('nearest(): names the closest road, small roads included, or nothing if too far', () => {
  const grid = buildLinkGrid([centre, small]);
  assert.equal(grid.nearest(1.30025, 103.80055, 200).link.roadName, 'LITTLE LANE');
  assert.equal(grid.nearest(1.35, 103.9, 200), null);
});

test('selectNearby(): only roads, incidents and reports near the centre are sent', () => {
  const snap = {
    speed: { index: buildSpeedIndex([centre, north1k, far, small]) },
    incidents: [{ type: 'Accident', lat: 1.3001, lon: 103.8, message: 'near' }, { type: 'Accident', lat: 1.40, lon: 103.8, message: 'far' }],
    floods: [{ lat: 1.4, lon: 103.8, radiusKm: 0.05 }],
    faultyLights: [{ type: 'Blackout', lat: 1.3002, lon: 103.8, message: 'near' }, { type: 'Blackout', lat: 1.41, lon: 103.8, message: 'far' }],
    signals: { index: buildJunctionIndex([{ lat: 1.3003, lon: 103.8004, heads: 6 }, { lat: 1.38, lon: 103.8, heads: 4 }]) },
  };
  const reports = [{ kind: 'jam', lat: 1.301, lon: 103.8 }, { kind: 'jam', lat: 1.42, lon: 103.8 }];
  const n = selectNearby({ snap, reports, center: { lat: 1.30, lon: 103.8005 }, radiusM: 3000 });
  assert.deepEqual(n.roads.map(r => r[6]).sort(), ['CENTRE ROAD', 'NORTH EXPRESSWAY']); // small road and far road left out
  assert.deepEqual(n.incidents.map(i => i.message), ['near']);
  assert.equal(n.floods.length, 0);
  assert.equal(n.reports.length, 1);
  assert.deepEqual(n.faultyLights.map(l => l.message), ['near']);
  assert.deepEqual(n.junctions, [[1.3003, 103.8004, 6]]); // [lat, lon, signal heads]
});
