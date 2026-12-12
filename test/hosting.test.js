// Tests for HOSTED mode (putting the app online, e.g. on Render): settings, the key box being
// locked, which pages may make changes, private reports per visitor, and request limits.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { createTrafficService } from '../server/services/trafficService.js';
import { createReportBook } from '../server/services/reportStore.js';
import { createDemoSource } from '../server/adapters/demoData.js';
import { createRateLimiter } from '../server/lib/rateLimit.js';
import { makeRoute, fakeEngine } from './helpers.js';

const from = { lat: 1.3530, lon: 103.9450 }, to = { lat: 1.3040, lon: 103.8318 };
const middle = { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 }; // on the straight test route
const roomy = { perVisitorPerMinute: { routing: 100, search: 100, reports: 100, other: 1000 }, allVisitorsPerMinute: { routing: 1000, search: 1000 } };

const servers = [];
after(() => servers.forEach(s => s.close()));

/** Starts an app (hosted unless told otherwise) on a free port; returns helpers to call it. */
async function start({ hosted = true, limits = roomy, publicUrls = ['https://reroute.example'] } = {}) {
  const server = createApp({
    traffic: createTrafficService({ getSource: () => createDemoSource() }),
    reports: createReportBook({ privatePerVisitor: hosted }),
    engine: fakeEngine(points => [makeRoute(points.map(p => [p.lat, p.lon]), 60)]),
    keys: { hasKey: () => true, setKey: async () => ({ hasKey: true }) },
    geocoder: { name: 'fake', search: async () => [] },
    publicDir: path.resolve(import.meta.dirname, '../public'),
    hosted, publicUrls, limits,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, url, { body, visitor = 'visitor-aaaa', origin = base, ip } = {}) => fetch(base + url, {
    method,
    headers: {
      'content-type': 'application/json', 'x-visitor-id': visitor,
      ...(method !== 'GET' && origin ? { origin } : {}), ...(ip ? { 'x-forwarded-for': `${ip}, 10.0.0.1` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { base, call };
}

test('settings: hosted mode turns on with HOSTED=true or on Render, and then listens for other computers', () => {
  const saved = { ...process.env };
  const noEnvFile = path.join(import.meta.dirname, 'no-such.env');
  try {
    for (const k of ['HOSTED', 'RENDER', 'HOST', 'RENDER_EXTERNAL_URL', 'PUBLIC_URL']) delete process.env[k];
    const local = loadConfig(noEnvFile);
    assert.equal(local.hosted, false);
    assert.equal(local.host, '127.0.0.1', 'on your computer only your computer can open it');

    process.env.RENDER = 'true';
    process.env.RENDER_EXTERNAL_URL = 'https://reroute-sg.onrender.com/';
    const render = loadConfig(noEnvFile);
    assert.equal(render.hosted, true, 'Render sets RENDER=true by itself');
    assert.equal(render.host, '0.0.0.0', 'Render requires 0.0.0.0');
    assert.deepEqual(render.publicUrls, ['https://reroute-sg.onrender.com']);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('hosted: the health check answers at once, and the key cannot be changed by visitors', async () => {
  const { call } = await start();
  assert.deepEqual(await (await call('GET', '/api/health')).json(), { ok: true });
  assert.deepEqual(await (await call('GET', '/api/key')).json(), { hasKey: true, canChange: false });
  const res = await call('POST', '/api/key', { body: { key: 'abcdefghijkl' } });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /host's settings/);
  const status = await (await call('GET', '/api/status')).json();
  assert.equal(status.hosted, true);
  assert.equal(status.reportsArePrivate, true);
});

test('hosted: changes are accepted from the app\'s own address only (not from other sites, not from a localhost page)', async () => {
  const { base, call } = await start();
  const report = { kind: 'jam', lat: 1.33, lon: 103.9 };
  assert.equal((await call('POST', '/api/reports', { body: report, origin: base })).status, 200, 'same address as the request');
  assert.equal((await call('POST', '/api/reports', { body: report, origin: 'https://reroute.example' })).status, 200, 'its public address');
  assert.equal((await call('POST', '/api/reports', { body: report, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/reports', { body: report, origin: 'http://localhost:3000' })).status, 403);
});

test('hosted: each visitor\'s reports are private: one visitor\'s closure never blocks another visitor\'s route', async () => {
  const { call } = await start();
  await call('POST', '/api/reports', { visitor: 'visitor-alice', body: { kind: 'closure', ...middle } });
  const aliceReports = (await (await call('GET', '/api/reports', { visitor: 'visitor-alice' })).json()).reports;
  const bobReports = (await (await call('GET', '/api/reports', { visitor: 'visitor-bob' })).json()).reports;
  assert.equal(aliceReports.length, 1);
  assert.equal(bobReports.length, 0);
  const alice = await (await call('POST', '/api/routes', { visitor: 'visitor-alice', body: { from, to } })).json();
  const bob = await (await call('POST', '/api/routes', { visitor: 'visitor-bob', body: { from, to } })).json();
  assert.ok(alice.routes.some(r => r.summary.blocked), "Alice's own closure blocks her direct route...");
  assert.equal(alice.routes[0].detour, true, '...so she is sent round it');
  assert.ok(bob.routes.every(r => !r.summary.blocked), 'Bob is not affected');
  assert.equal(bob.routes[0].detour, false, 'Bob keeps the direct route');
  // "Clear reports" only clears your own.
  await call('DELETE', '/api/reports', { visitor: 'visitor-bob' });
  assert.equal((await (await call('GET', '/api/reports', { visitor: 'visitor-alice' })).json()).reports.length, 1);
});

test('on your own computer, reports stay shared by everyone (as before)', async () => {
  const { call } = await start({ hosted: false });
  await call('POST', '/api/reports', { visitor: 'visitor-alice', body: { kind: 'jam', lat: 1.33, lon: 103.9 } });
  assert.equal((await (await call('GET', '/api/reports', { visitor: 'visitor-bob' })).json()).reports.length, 1);
  assert.equal((await (await call('GET', '/api/key')).json()).canChange, true);
});

test('hosted: request limits per visitor, and for all visitors together', async () => {
  const limits = { perVisitorPerMinute: { routing: 3, other: 1000 }, allVisitorsPerMinute: { routing: 5 } };
  const { call } = await start({ limits });
  const plan = ip => call('POST', '/api/routes', { body: { from, to }, ip });
  for (let i = 0; i < 3; i++) assert.equal((await plan('203.0.113.1')).status, 200);
  const blocked = await plan('203.0.113.1');
  assert.equal(blocked.status, 429, 'a 4th plan in a minute from the same visitor');
  assert.match((await blocked.json()).error, /Too many requests from you/);
  assert.equal((await plan('203.0.113.2')).status, 200, 'another visitor is not affected...');
  assert.equal((await plan('203.0.113.3')).status, 200);
  const busy = await plan('203.0.113.4');
  assert.equal(busy.status, 429, '...until everyone together reaches the overall limit');
  assert.match((await busy.json()).error, /busy/);
  assert.equal((await call('GET', '/api/health')).status, 200, 'health checks are never limited');
});

test('rate limiter: counts per name, starts again every minute, forgets old names', () => {
  let t = 0;
  const limit = createRateLimiter({ perMinute: 2, now: () => t, maxNames: 2 });
  assert.deepEqual([limit.allow('a'), limit.allow('a'), limit.allow('a')], [true, true, false]);
  assert.equal(limit.allow('b'), true);
  t += 60_000;
  assert.equal(limit.allow('a'), true, 'a new minute');
  limit.allow('c'); // a third name: old counters are tidied away
  assert.equal(limit.allow('b'), true);
});

test('private report lists: the one used longest ago is forgotten when there are too many visitors', () => {
  const book = createReportBook({ privatePerVisitor: true, maxVisitors: 2 });
  book.forVisitor('one-aaaa').add({ kind: 'jam', lat: 1.3, lon: 103.8 });
  book.forVisitor('two-aaaa');
  book.forVisitor('one-aaaa');   // used again: now the most recent
  book.forVisitor('three-aaa');  // forgets "two"
  assert.equal(book.forVisitor('one-aaaa').list().length, 1);
});
