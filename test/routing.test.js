// Tests for the routing adapter (server/adapters/osrm.js), with a pretend OSRM server:
// how replies are understood, and that the same question is not sent twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOsrmEngine } from '../server/adapters/osrm.js';
import { UpstreamError } from '../server/lib/errors.js';

const A = { lat: 1.30, lon: 103.80 }, B = { lat: 1.31, lon: 103.81 };
const okReply = {
  code: 'Ok',
  routes: [{ geometry: { coordinates: [[103.80, 1.30], [103.81, 1.31]] }, legs: [{ annotation: { distance: [1570], duration: [95] } }] }],
};

/** A pretend fetch that answers with `status` and `body` (an object → JSON, a string → as is), and counts calls. */
function fakeFetch(status, body) {
  const f = async () => {
    f.calls++;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(text, { status, headers: { 'content-type': 'application/json' } });
  };
  f.calls = 0;
  return f;
}

test('an OK reply becomes routes in the app shape', async () => {
  const engine = createOsrmEngine({ fetchImpl: fakeFetch(200, okReply) });
  const [r] = await engine.route([A, B]);
  assert.deepEqual(r, { coords: [[103.80, 1.30], [103.81, 1.31]], dist: [1570], dur: [95] });
});

test('"no route" arrives as HTTP 400 from OSRM: it is an answer (no routes), not a server failure', async () => {
  for (const code of ['NoRoute', 'NoSegment']) {
    const engine = createOsrmEngine({ fetchImpl: fakeFetch(400, { code, message: 'Impossible route between points' }) });
    assert.deepEqual(await engine.route([A, B]), [], code);
  }
});

test('real failures are reported as an outside-service problem (HTTP 502), never as a bug here', async () => {
  const cases = [
    [500, { code: 'InternalError', message: 'boom' }],
    [502, '<html>Bad Gateway</html>'],        // a proxy's error page, not JSON
    [200, 'this is not JSON'],
    [200, { code: 'TooBig' }],
  ];
  for (const [status, body] of cases) {
    const engine = createOsrmEngine({ fetchImpl: fakeFetch(status, body) });
    await assert.rejects(engine.route([A, B]), e => e instanceof UpstreamError && e.status === 502, `${status} ${JSON.stringify(body)}`);
  }
  const unreachable = createOsrmEngine({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  await assert.rejects(unreachable.route([A, B]), /not reachable/);
});

test('the same question is answered from memory (OSRM answers never change); failures are not remembered', async () => {
  let time = 0;
  const fetchImpl = fakeFetch(200, okReply);
  const engine = createOsrmEngine({ fetchImpl, now: () => time, cacheMinutes: 60 });
  await engine.route([A, B]);
  await engine.route([A, B]);
  assert.equal(fetchImpl.calls, 1, 'the second identical request was not sent');
  await engine.route([B, A]);
  assert.equal(fetchImpl.calls, 2, 'a different question is sent');
  time += 61 * 60_000;
  await engine.route([A, B]);
  assert.equal(fetchImpl.calls, 3, 'after an hour it asks again (the map may have been updated)');

  const failing = fakeFetch(503, 'down');
  const engine2 = createOsrmEngine({ fetchImpl: failing });
  await assert.rejects(engine2.route([A, B]));
  await assert.rejects(engine2.route([A, B]));
  assert.equal(failing.calls, 2);
});

test('memory is limited: the oldest answers are forgotten first', async () => {
  const fetchImpl = fakeFetch(200, okReply);
  const engine = createOsrmEngine({ fetchImpl, cacheSize: 2 });
  const p = i => ({ lat: 1.30 + i / 1000, lon: 103.80 });
  await engine.route([p(1), B]);
  await engine.route([p(2), B]);
  await engine.route([p(3), B]); // forgets p(1)
  await engine.route([p(3), B]);
  assert.equal(fetchImpl.calls, 3);
  await engine.route([p(1), B]);
  assert.equal(fetchImpl.calls, 4);
});

test('a request is abandoned when the caller\'s time budget runs out', async () => {
  const hanging = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const engine = createOsrmEngine({ fetchImpl: hanging, timeoutMs: 60_000 });
  const started = Date.now();
  await assert.rejects(engine.route([A, B], { signal: AbortSignal.timeout(50) }), UpstreamError);
  assert.ok(Date.now() - started < 1000);
});
