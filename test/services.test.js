// Tests for the Services and helpers: report store, key handling, cache, and which roads get drawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReportStore } from '../server/services/reportStore.js';
import { createKeyService } from '../server/services/keyService.js';
import { pickRoadsToDraw } from '../server/services/trafficService.js';
import { createCache } from '../server/lib/cache.js';
import { makeLink } from './helpers.js';

test('reports: valid ones are kept, bad ones rejected, old ones expire after an hour', () => {
  let clock = 0;
  const store = createReportStore({ now: () => clock });
  store.add({ kind: 'jam', lat: 1.30, lon: 103.80 });
  assert.throws(() => store.add({ kind: 'party', lat: 1.30, lon: 103.80 }), /Unknown report kind/);
  assert.throws(() => store.add({ kind: 'flood', lat: 48.85, lon: 2.35 }), /inside Singapore/);
  assert.equal(store.list().length, 1);
  clock += 61 * 60_000;
  assert.equal(store.list().length, 0);
});

test('key: quotes are removed, the key is checked, saved, and the traffic source switched', async () => {
  const config = { datamallKey: '' };
  const saved = [];
  let switched = 0;
  const keys = createKeyService({
    config, saveKeyToEnv: k => saved.push(k), onKeyChanged: () => switched++,
    checkKey: async k => k === 'AbC123+/=good',
  });
  await keys.setKey('  "AbC123+/=good"  ');
  assert.deepEqual(saved, ['AbC123+/=good']);
  assert.equal(config.datamallKey, 'AbC123+/=good');
  assert.equal(switched, 1);
  assert.equal(keys.hasKey(), true);
  await assert.rejects(keys.setKey('wrong-but-valid-looking'), /rejected/);
  await assert.rejects(keys.setKey('has spaces inside'), /does not look like/);
  assert.equal(saved.length, 1, 'nothing saved after a rejected key');
});

test('cache: one download shared by many requests, last good value kept on failure', async () => {
  let calls = 0, fail = false;
  const cache = createCache(0, async () => { calls++; if (fail) throw new Error('down'); return calls; });
  const [a, b] = await Promise.all([cache.get(), cache.get()]);
  assert.equal(a, 1); assert.equal(b, 1); assert.equal(calls, 1);
  fail = true;
  assert.equal(await cache.get(), 1, 'falls back to the last good value');
  cache.reset();
  await assert.rejects(cache.get(), /down/);
});

test('map drawing: expressways always, other main roads only when much slower than usual, small roads never', () => {
  const p = { from: [1.3, 103.8], to: [1.3, 103.801] };
  const rows = pickRoadsToDraw([
    makeLink({ ...p, band: 8, category: 1, roadName: 'PIE' }),          // expressway, flowing → drawn
    makeLink({ ...p, band: 5, category: 2, roadName: 'OK ROAD' }),       // major arterial, 1 band below normal → not drawn
    makeLink({ ...p, band: 2, category: 2, roadName: 'JAMMED ROAD' }),   // 4 bands below normal → drawn
    makeLink({ ...p, band: 1, category: 5, roadName: 'SMALL ROAD' }),    // small road → never drawn
  ]);
  assert.deepEqual(rows.map(r => r[6]), ['PIE', 'JAMMED ROAD']);
});

test('reports: a version number that changes whenever the list changes (so reroutes know to look again)', () => {
  let time = 0;
  const store = createReportStore({ now: () => time });
  const v0 = store.version();
  const r = store.add({ kind: 'jam', lat: 1.3, lon: 103.8 });
  const v1 = store.version();
  assert.notEqual(v1, v0);
  assert.equal(store.version(), v1, 'reading does not change it');
  store.remove(r.id);
  assert.notEqual(store.version(), v1);
  store.add({ kind: 'jam', lat: 1.3, lon: 103.8 });
  const v3 = store.version();
  time += 61 * 60_000; // the report expires
  assert.notEqual(store.version(), v3);
});
