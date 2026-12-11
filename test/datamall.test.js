// Tests for server/adapters/datamall.js: converting LTA records, and paging with $skip.
// The sample records are copied from real DataMall replies and from the DataMall guide's examples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpeedBand, parseIncident, parseFloodAlerts, createDataMallSource } from '../server/adapters/datamall.js';

test('speed band record: text numbers become numbers, speed is the middle of min/max', () => {
  const row = { LinkID: '2', RoadName: 'NARAYANAN CHETTY ROAD', RoadCategory: '5', SpeedBand: 4, MinimumSpeed: '30', MaximumSpeed: '39',
    StartLon: '103.838305', StartLat: '1.29206', EndLon: '103.838331', EndLat: '1.292044' };
  const s = parseSpeedBand(row);
  assert.deepEqual(s, { id: '2', roadName: 'NARAYANAN CHETTY ROAD', category: 5, band: 4, speedKmh: 34.5,
    startLat: 1.29206, startLon: 103.838305, endLat: 1.292044, endLon: 103.838331 });
});

test('band 8 (70+ km/h) has no fixed speed; records without coordinates are dropped', () => {
  const base = { LinkID: '9', RoadName: 'PIE', RoadCategory: '1', StartLon: '103.9', StartLat: '1.33', EndLon: '103.91', EndLat: '1.33' };
  assert.equal(parseSpeedBand({ ...base, SpeedBand: 8, MinimumSpeed: '70' }).speedKmh, null);
  assert.equal(parseSpeedBand({ ...base, SpeedBand: 3, StartLat: '' }), null);
});

test('incident record', () => {
  const i = parseIncident({ Type: 'Roadwork', Latitude: 1.3401201328421621, Longitude: 103.7510637799734,
    Message: '(12/12)00:19 Road Works on PIE (towards Tuas) at Toh Guan Rd Exit.' });
  assert.equal(i.type, 'Roadwork');
  assert.equal(i.lat, 1.3401201328421621);
  assert.equal(parseIncident({ Type: 'Accident' }), null);
});

test('flood alerts: reads the "circle" field, skips cancelled and expired alerts', () => {
  const now = Date.parse('2026-12-12T00:00:00+08:00');
  const reply = { value: [
    { alertId: 'a1', msgType: 'Alert', circle: '1.35479,103.88611 0.05', headline: 'Flash Flood Alert',
      description: 'Flash flood at Bt Timah Rd from Wilby Rd to Blackmore Dr.', severity: 'Minor', expires: '2026-12-12T10:00:00+08:00' },
    { alertId: 'a2', msgType: 'Cancel', circle: '1.30,103.80 0.05' },
    { alertId: 'a3', msgType: 'Alert', circle: '1.31,103.81 0.05', expires: '2026-12-11T10:00:00+08:00' },
  ] };
  const floods = parseFloodAlerts(reply, now);
  assert.equal(floods.length, 1);
  assert.deepEqual([floods[0].lat, floods[0].lon, floods[0].radiusKm], [1.35479, 103.88611, 0.05]);
  assert.deepEqual(parseFloodAlerts({ value: [] }), []); // what DataMall sends when there are no floods
});

test('paging: keeps asking with $skip until a page has fewer than 500 records, always sending the key', async () => {
  const requests = [];
  const sizes = { 0: 500, 500: 500, 1000: 123 }; // 1123 incidents in total
  const fakeFetch = async (url, options) => {
    requests.push({ url, key: options.headers.AccountKey });
    const skip = Number(new URL(url).searchParams.get('$skip') || 0);
    const n = sizes[skip] ?? 0;
    const value = Array.from({ length: n }, (_, k) => ({ Type: 'Accident', Latitude: 1.3, Longitude: 103.8, Message: `#${skip + k}` }));
    return { ok: true, json: async () => ({ value }) };
  };
  const source = createDataMallSource({ key: 'TEST-KEY-123', fetchImpl: fakeFetch, parallelPages: 2 });
  const incidents = await source.incidents();
  assert.equal(incidents.length, 1123);
  assert.ok(requests.every(r => r.key === 'TEST-KEY-123'));
  assert.ok(requests.some(r => r.url.includes('$skip=1000')));
});

test('a DataMall error (e.g. wrong key) is reported clearly', async () => {
  const source = createDataMallSource({ key: 'bad', fetchImpl: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(source.floods(), /HTTP 401/);
});
