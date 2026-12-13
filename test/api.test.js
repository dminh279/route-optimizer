// End-to-end tests of the web server (server/app.js + http/api.js), built with demo data
// and a fake routing engine, so no internet or DataMall key is needed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { createApp } from '../server/app.js';
import { createTrafficService } from '../server/services/trafficService.js';
import { createReportBook } from '../server/services/reportStore.js';
import { createDemoSource } from '../server/adapters/demoData.js';
import { makeRoute, makeLink, fakeEngine } from './helpers.js';

let server, base, engine;
const from = { lat: 1.3530, lon: 103.9450 }, to = { lat: 1.3040, lon: 103.8318 };

// Demo data plus two pretend LTA road links near Tampines, so road names and "nearby" can be tested.
const source = {
  ...createDemoSource(),
  speedBands: async () => [
    makeLink({ from: [1.3530, 103.9440], to: [1.3530, 103.9460], band: 3, category: 2, roadName: 'TAMPINES AVENUE 5' }),
    makeLink({ from: [1.2900, 103.8500], to: [1.2900, 103.8520], band: 2, category: 2, roadName: 'CITY ROAD' }),
  ],
  // Three signal heads of one junction, halfway along the straight test route (fakeEngine draws straight lines).
  signalHeads: async () => [{ lat: 1.32850, lon: 103.88840 }, { lat: 1.32855, lon: 103.88845 }, { lat: 1.32845, lon: 103.88835 }],
  // 10% of the way along the straight test route (hazards right at the start are ignored on purpose).
  faultyLights: async () => [{ alarmId: 'A1', nodeId: '1', type: 'Blackout', lat: 1.3481, lon: 103.93368, maintenance: false, message: 'Blackout near Tampines' }],
};
const fakeGeocoder = {
  name: 'fake search',
  search: async q => (q.includes('changi') ? [{ name: 'Changi Airport', address: 'Changi', lat: 1.35, lon: 103.99 }] : []),
};

before(async () => {
  engine = fakeEngine(points => [makeRoute(points.map(p => [p.lat, p.lon]), 60)]);
  server = createApp({
    traffic: createTrafficService({ getSource: () => source }),
    reports: createReportBook(),
    engine,
    keys: { hasKey: () => false, setKey: async () => ({ hasKey: false }) },
    geocoder: fakeGeocoder,
    publicDir: path.resolve(import.meta.dirname, '../public'),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (url, body, headers = {}) =>
  fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('GET /api/status reports demo mode and counts', async () => {
  const s = await (await fetch(`${base}/api/status`)).json();
  assert.equal(s.mode, 'demo');
  assert.equal(s.counts.incidents, 4);
  assert.deepEqual(s.errors, []);
});

test('POST /api/routes returns scored routes', async () => {
  const res = await post('/api/routes', { from, to });
  assert.equal(res.status, 200);
  const { routes } = await res.json();
  assert.ok(routes.length >= 1);
  assert.ok(routes[0].summary.totalS > 0);
  assert.equal(routes[0].segTimes.length, routes[0].coords.length - 1);
});

test('routes count the traffic lights they pass and pass faulty lights as hazards', async () => {
  const { routes } = await (await post('/api/routes', { from, to })).json();
  const r = routes[0];
  assert.equal(r.summary.signalCount, 1);
  const light = r.signals[0];
  assert.equal(light.plan.axes, 1, '3 signal heads = a pedestrian crossing');
  assert.equal(r.summary.signalWaitS, Math.round(light.expectedWaitS));
  for (const field of ['cycleS', 'greenS', 'amberS', 'offsetS']) assert.ok(Number.isFinite(light.plan[field]), field);
  assert.ok(r.hits.some(h => h.label === 'Traffic light blackout'));
  const s = await (await fetch(`${base}/api/status`)).json();
  assert.equal(s.counts.trafficLightHeads, 3);
  assert.equal(s.counts.trafficLightJunctions, 1);
  assert.equal(s.counts.faultyTrafficLights, 1);
});

test('POST /api/routes rejects points outside Singapore (400)', async () => {
  const res = await post('/api/routes', { from: { lat: 0, lon: 0 }, to });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /inside Singapore/);
});

test('reports: added from the app, refused from another website', async () => {
  assert.equal((await post('/api/reports', { kind: 'jam', lat: 1.33, lon: 103.9 }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/reports', { kind: 'jam', lat: 1.33, lon: 103.9 }, { origin: base })).status, 200);
  const { reports } = await (await fetch(`${base}/api/reports`)).json();
  assert.equal(reports.length, 1);
});

test('DELETE /api/reports?id=… lifts one closure; an unknown id is a clear error', async () => {
  const add = await post('/api/reports', { kind: 'closure', lat: 1.32, lon: 103.9 }, { origin: base });
  const { report } = await add.json();
  const before = (await (await fetch(`${base}/api/reports`)).json()).reports.length;
  assert.equal((await fetch(`${base}/api/reports?id=${report.id}`, { method: 'DELETE' })).status, 200);
  const after = (await (await fetch(`${base}/api/reports`)).json()).reports.length;
  assert.equal(after, before - 1);
  assert.equal((await fetch(`${base}/api/reports?id=99999`, { method: 'DELETE' })).status, 400);
});

test('POST /api/reroute answers with a decision', async () => {
  const current = makeRoute([[from.lat, from.lon], [to.lat, to.lon]], 60);
  const res = await post('/api/reroute', { position: from, to, current });
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(typeof d.shouldSwitch, 'boolean');
  assert.ok(d.current.summary.totalS > 0);
});

test('POST /api/reroute asks the routing engine again only when traffic or reports have changed', async () => {
  const current = makeRoute([[from.lat, from.lon], [to.lat, to.lon]], 60);
  const first = await (await post('/api/reroute', { position: from, to, current })).json();
  assert.equal(first.explored, true);
  assert.equal(typeof first.trafficVersion, 'string');

  const callsBefore = engine.calls.length;
  const same = await (await post('/api/reroute', { position: from, to, current, trafficVersion: first.trafficVersion })).json();
  assert.equal(same.explored, false, 'nothing changed: no new routes looked for');
  assert.equal(engine.calls.length, callsBefore, 'the routing engine was not asked');
  assert.ok(same.current.summary.totalS > 0, 'but the road ahead is still re-timed');

  await post('/api/reports', { kind: 'jam', lat: 1.29, lon: 103.70 }, { origin: base }); // a new report changes the picture
  const changed = await (await post('/api/reroute', { position: from, to, current, trafficVersion: first.trafficVersion })).json();
  assert.equal(changed.explored, true);
  assert.notEqual(changed.trafficVersion, first.trafficVersion);
  const plan = await (await post('/api/routes', { from, to })).json();
  assert.equal(plan.trafficVersion, changed.trafficVersion, '/api/routes says which traffic picture it planned with');
});

test('GET /api/search finds places, and rejects too-short text', async () => {
  const { results } = await (await fetch(`${base}/api/search?q=changi`)).json();
  assert.equal(results[0].name, 'Changi Airport');
  assert.equal((await fetch(`${base}/api/search?q=a`)).status, 400);
});

test('GET /api/place names a clicked point after the nearest road', async () => {
  const p = await (await fetch(`${base}/api/place?lat=1.35305&lon=103.9450`)).json();
  assert.equal(p.label, 'Near Tampines Avenue 5');
  const nowhere = await (await fetch(`${base}/api/place?lat=1.45&lon=103.70`)).json();
  assert.equal(nowhere.label, '1.45000, 103.70000');
});

test('GET /api/traffic?near=… sends only the area around a point', async () => {
  const all = await (await fetch(`${base}/api/traffic`)).json();
  const near = await (await fetch(`${base}/api/traffic?near=1.3530,103.9450&radiusKm=3`)).json();
  assert.equal(near.area.type, 'nearby');
  assert.deepEqual(near.roads.map(r => r[6]), ['TAMPINES AVENUE 5']);
  assert.ok(near.incidents.length < all.incidents.length);
  assert.equal((await fetch(`${base}/api/traffic?near=1.3530,103.9450&radiusKm=50`)).status, 400);
});

test('big replies are gzip-compressed when the client allows it', async () => {
  // A raw request (fetch would unpack the reply and hide the header). Route replies are several KB.
  const { headers, body } = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/routes`, { method: 'POST', headers: { 'accept-encoding': 'gzip', 'content-type': 'application/json' } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ from, to }));
  });
  assert.equal(headers['content-encoding'], 'gzip');
  const unpacked = zlib.gunzipSync(body);
  assert.ok(JSON.parse(unpacked).routes.length >= 1, 'still readable after unpacking');
  assert.ok(body.length < unpacked.length / 2, `compressed ${body.length} vs ${unpacked.length} bytes`);
});

test('the web page is served, but files outside public/ (like .env) are not', async () => {
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/js/main.js`)).status, 200);
  assert.notEqual((await fetch(`${base}/..%2f.env`)).status, 200);
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
});

test('when the routing engine fails, the page gets HTTP 502 with the reason, and the server log says why', async () => {
  const { UpstreamError } = await import('../server/lib/errors.js');
  const realRoute = engine.route, realWarn = console.warn, logged = [];
  engine.route = async () => { throw new UpstreamError('Routing engine not reachable (fetch failed: ECONNREFUSED)'); };
  console.warn = (...args) => logged.push(args.join(' '));
  try {
    const res = await post('/api/routes', { from: { lat: 1.36, lon: 103.95 }, to: { lat: 1.30, lon: 103.83 } });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /ECONNREFUSED/);
    assert.ok(logged.some(l => l.includes('POST /api/routes') && l.includes('ECONNREFUSED')), 'logged for the host\'s logs');
  } finally {
    engine.route = realRoute;
    console.warn = realWarn;
  }
});
