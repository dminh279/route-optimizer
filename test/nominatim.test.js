// Tests for server/adapters/nominatim.js (place search), with a fake internet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNominatimGeocoder, parsePlace } from '../server/adapters/nominatim.js';

const sample = [
  { lat: '1.3501573', lon: '103.9978328', name: 'Changi Airport', display_name: 'Changi Airport, Changi, East Region, Singapore' },
  { lat: '3.14', lon: '101.69', name: 'Kuala Lumpur', display_name: 'Kuala Lumpur, Malaysia' }, // outside Singapore
];

test('results are converted, and places outside Singapore are dropped', () => {
  assert.deepEqual(parsePlace(sample[0]), { name: 'Changi Airport', address: 'Changi Airport, Changi, East Region', lat: 1.3501573, lon: 103.9978328 });
  assert.equal(parsePlace(sample[1]), null);
});

test('searches are limited to Singapore, spaced ≥1 s apart, and repeated ones come from the cache', async () => {
  const requests = [];
  let clock = 0;
  const waits = [];
  const geocoder = createNominatimGeocoder({
    fetchImpl: async (url, options) => { requests.push({ url, ua: options.headers['user-agent'] }); return { ok: true, json: async () => sample }; },
    now: () => clock,
    sleep: async ms => { waits.push(ms); clock += ms; },
  });
  const first = await geocoder.search('changi airport');
  await geocoder.search('vivocity');
  await geocoder.search('Changi Airport'); // same text, different capitals → cache
  assert.equal(first.length, 1);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].url.includes('countrycodes=sg'));
  assert.match(requests[0].ua, /RerouteSG/);
  assert.ok(waits.length === 1 && waits[0] >= 1000, 'second request waited about a second');
});

test('a failing search service gives a clear error', async () => {
  const geocoder = createNominatimGeocoder({ fetchImpl: async () => ({ ok: false, status: 429 }), sleep: async () => {} });
  await assert.rejects(geocoder.search('anything'), /HTTP 429/);
});
