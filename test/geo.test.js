// Tests for server/core/geo.js: distances, bearings and the Singapore box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distanceM, toMetres, distanceToSegmentM, bearingDeg, angleBetweenDeg, inSingapore } from '../server/core/geo.js';

test('0.01° of longitude in Singapore is about 1.11 km', () => {
  const d = distanceM({ lat: 1.35, lon: 103.80 }, { lat: 1.35, lon: 103.81 });
  assert.ok(d > 1100 && d < 1125, `got ${d}`);
});

test('distance from a point to a road piece', () => {
  const a = [0, 0], b = [100, 0];
  assert.equal(distanceToSegmentM([50, 30], a, b), 30);   // beside the middle
  assert.equal(distanceToSegmentM([130, 40], a, b), 50);  // past the end → distance to the end point
});

test('bearings: east is 90°, north is 0°, and angles wrap around', () => {
  const origin = toMetres(1.3, 103.8);
  assert.ok(Math.abs(bearingDeg(origin, toMetres(1.3, 103.81)) - 90) < 0.01);
  assert.ok(Math.abs(bearingDeg(origin, toMetres(1.31, 103.8))) < 0.01);
  assert.equal(angleBetweenDeg(350, 10), 20);
  assert.equal(angleBetweenDeg(90, -90), 180);
});

test('inSingapore accepts Singapore and rejects elsewhere', () => {
  assert.equal(inSingapore({ lat: 1.3521, lon: 103.8198 }), true);
  assert.equal(inSingapore({ lat: 10.77, lon: 106.70 }), false); // Ho Chi Minh City
  assert.equal(inSingapore({ lat: NaN, lon: 103.8 }), false);
});
