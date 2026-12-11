// Tests for traffic lights: SVY21 conversion, reading LTA's zipped map layer,
// grouping signal heads into junctions, waiting at lights, and faulty lights.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { svy21ToLatLon } from '../server/core/svy21.js';
import { groupIntoJunctions, buildJunctionIndex } from '../server/core/junctions.js';
import { buildSpeedIndex } from '../server/core/speedIndex.js';
import { scoreRoute } from '../server/core/scoring.js';
import { collectHazards } from '../server/core/hazards.js';
import { readZip } from '../server/lib/zip.js';
import { readShapefilePoints } from '../server/lib/shapefile.js';
import { parseFaultyLight, createDataMallSource } from '../server/adapters/datamall.js';
import { makeRoute, makeLink, makeShapefile, makeZip } from './helpers.js';

test('SVY21: the grid origin is 1°22′N 103°50′E, and 1 km east/north moves the right amount', () => {
  const origin = svy21ToLatLon(28001.642, 38744.572);
  assert.ok(Math.abs(origin.lat - 1.366666667) < 1e-8 && Math.abs(origin.lon - 103.833333333) < 1e-8);
  const east = svy21ToLatLon(29001.642, 38744.572), north = svy21ToLatLon(28001.642, 39744.572);
  assert.ok(Math.abs(east.lon - origin.lon - 0.0089857) < 1e-5, `east: ${east.lon - origin.lon}`);  // 1 km ≈ 0.00899° of longitude
  assert.ok(Math.abs(north.lat - origin.lat - 0.0090437) < 1e-5, `north: ${north.lat - origin.lat}`); // 1 km ≈ 0.00904° of latitude
});

test('reading a zipped shapefile gives back the exact points', () => {
  const points = [[38860.22, 34612.92], [34851.74, 33093.63]];
  const zip = makeZip({ 'TrafficLight/Lights.prj': Buffer.from('SVY21'), 'TrafficLight/Lights.shp': makeShapefile(points) });
  const entries = readZip(zip);
  assert.deepEqual(entries.map(e => e.name), ['TrafficLight/Lights.prj', 'TrafficLight/Lights.shp']);
  const read = readShapefilePoints(entries[1].read());
  assert.deepEqual(read.map(p => [p.x, p.y]), points);
});

test('DataMall traffic-light layer: follows the download link, unzips, converts to lat/lon', async () => {
  const zip = makeZip({ 'TrafficLight_Sep2026/TrafficSignalAspect.shp': makeShapefile([[38860.22, 34612.92]]) });
  const calls = [];
  const fakeFetch = async url => {
    calls.push(url);
    if (url.includes('GeospatialWholeIsland')) return { ok: true, json: async () => ({ value: [{ Link: 'https://example.test/TrafficLight.zip' }] }) };
    return { ok: true, arrayBuffer: async () => zip };
  };
  const heads = await createDataMallSource({ key: 'k', fetchImpl: fakeFetch }).signalHeads();
  assert.equal(heads.length, 1);
  // This real LTA point is at Bedok North Avenue 2 (checked against live road data).
  assert.ok(Math.abs(heads[0].lat - 1.3293) < 0.0005 && Math.abs(heads[0].lon - 103.9309) < 0.0005, JSON.stringify(heads[0]));
  assert.ok(calls[0].includes('ID=TrafficLight'));
});

test('signal heads close together become one junction; far ones stay separate', () => {
  const heads = [
    { lat: 1.30000, lon: 103.80000 }, { lat: 1.30010, lon: 103.80010 }, { lat: 1.30020, lon: 103.79990 }, { lat: 1.29990, lon: 103.80015 },
    { lat: 1.30500, lon: 103.80000 }, // ~550 m north
  ];
  const junctions = groupIntoJunctions(heads);
  assert.equal(junctions.length, 2);
  assert.equal(junctions[0].heads, 4);
  assert.ok(Math.abs(junctions[0].lat - 1.30005) < 0.0001);
});

// A 1.1 km road heading east with a traffic-light junction in the middle.
const WEST = [1.30, 103.80], EAST = [1.30, 103.81];
const route = makeRoute([WEST, EAST], 50);
const junctions = buildJunctionIndex([{ lat: 1.30005, lon: 103.805, heads: 8 }]);

test('a light on a road WITHOUT live LTA speed adds the expected wait, and the car stops there', () => {
  const s = scoreRoute(route, { speedIndex: buildSpeedIndex([]), junctions, hazards: [] });
  assert.equal(s.summary.signalCount, 1);
  assert.equal(s.summary.signalWaitS, 20);
  assert.equal(s.summary.totalS, s.summary.withTrafficS + 20);
  assert.equal(s.segWaits.reduce((a, b) => a + b, 0), 20, 'the wait sits on one piece, so the simulated car stops there');
});

test('a light on a road WITH live LTA speed is counted but adds no extra wait (no double counting)', () => {
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 4, category: 2 })]);
  const s = scoreRoute(route, { speedIndex: index, junctions, hazards: [] });
  assert.equal(s.summary.signalCount, 1);
  assert.equal(s.summary.signalWaitS, 0);
});

test('expressways have no traffic lights (a junction under a flyover is ignored)', () => {
  const index = buildSpeedIndex([makeLink({ from: WEST, to: EAST, band: 8, category: 1 })]);
  const s = scoreRoute(route, { speedIndex: index, junctions, hazards: [] });
  assert.equal(s.summary.signalCount, 0);
});

test('faulty lights: LTA records are converted, and become hazards with a delay', () => {
  const row = { AlarmID: 'GL703034136', NodeID: '703034136', Type: '2', StartDate: '2026-12-12 08:58:00.0', EndDate: '',
    XCoordinate: '38860.22', YCoordinate: '34612.92', Message: '(12/12) 8:58 Blackout at Bedok North Ave 2' };
  const light = parseFaultyLight(row);
  assert.equal(light.type, 'Blackout');
  assert.equal(light.maintenance, false);
  assert.equal(parseFaultyLight({ ...row, XCoordinate: '' }), null);
  const [h] = collectHazards({ faultyLights: [light] });
  assert.equal(h.label, 'Traffic light blackout');
  assert.equal(h.delayS, 180);
});
