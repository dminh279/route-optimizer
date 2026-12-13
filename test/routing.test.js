// Tests for the routing adapter (server/adapters/osrm.js), with a pretend OSRM server:
// how replies are understood, and that the same question is not sent twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOsrmEngine, PUBLIC_OSRM_SERVER } from '../server/adapters/osrm.js';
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

test('"not reachable" says WHY (Node\'s fetch hides it in e.cause): refused, unknown name, time-out', async () => {
  const failWith = cause => async () => { throw Object.assign(new TypeError('fetch failed'), { cause }); };
  const refused = createOsrmEngine({ fetchImpl: failWith({ code: 'ECONNREFUSED' }) });
  await assert.rejects(refused.route([A, B]), /not reachable \(fetch failed: ECONNREFUSED\)/);
  const unknown = createOsrmEngine({ fetchImpl: failWith(new Error('getaddrinfo ENOTFOUND example.invalid')) });
  await assert.rejects(unknown.route([A, B]), /fetch failed: getaddrinfo ENOTFOUND/);
  const slow = createOsrmEngine({ fetchImpl: async () => { throw new DOMException('timed out', 'TimeoutError'); } });
  await assert.rejects(slow.route([A, B]), /not reachable \(no answer in time\)/);
});

test('the free public server\'s rules: every request says which app sends it', async () => {
  let headers;
  const fetchImpl = async (url, opts) => { headers = opts.headers; return new Response(JSON.stringify(okReply)); };
  await createOsrmEngine({ fetchImpl, userAgent: 'RerouteSG/1.0 (+https://example.test)' }).route([A, B]);
  assert.equal(headers['user-agent'], 'RerouteSG/1.0 (+https://example.test)');
  await createOsrmEngine({ fetchImpl }).route([A, B]);
  assert.match(headers['user-agent'], /^RerouteSG\//, 'never Node\'s default "node"');
});

test('the free public server\'s rules: at most one request per second, in order; too long a queue is refused at once', async () => {
  let time = 0;
  const waits = [], started = [];
  const fetchImpl = async url => { started.push(url); return new Response(JSON.stringify(okReply)); };
  const sleep = async ms => { waits.push(ms); };
  const engine = createOsrmEngine({ fetchImpl, now: () => time, sleep, maxWaitMs: 2500 });
  const p = i => ({ lat: 1.30 + i / 1000, lon: 103.80 });
  // Four different questions at the same moment: they get turns 0 s, 1 s and 2 s from now;
  // the fourth would wait 3 s (over maxWaitMs) and is refused with a clear "busy" error.
  const answers = await Promise.allSettled([1, 2, 3, 4].map(i => engine.route([p(i), B])));
  assert.deepEqual(waits, [0, 1000, 2000]);
  assert.deepEqual(answers.map(a => a.status), ['fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
  assert.match(answers[3].reason.message, /busy/);
  assert.equal(started.length, 3);
  // Remembered answers need no turn; once time has passed, a new question goes at once.
  await engine.route([p(1), B]);
  time += 5000;
  await engine.route([p(9), B]);
  assert.deepEqual(waits, [0, 1000, 2000, 0]);
});

test('own routing server (ROUTING_URL): no waiting between requests', async () => {
  const waits = [];
  const engine = createOsrmEngine({
    baseUrl: 'http://localhost:5000', fetchImpl: async () => new Response(JSON.stringify(okReply)), sleep: async ms => { waits.push(ms); },
  });
  await Promise.all([1, 2, 3].map(i => engine.route([{ lat: 1.30 + i / 1000, lon: 103.80 }, B])));
  assert.deepEqual(waits, []);
  assert.equal(PUBLIC_OSRM_SERVER, 'https://router.project-osrm.org');
});

test('a request waiting for its turn gives up when the caller\'s time budget runs out', async () => {
  const engine = createOsrmEngine({ fetchImpl: async () => new Response(JSON.stringify(okReply)), minGapMs: 5000 });
  await engine.route([A, B]);                          // takes the first turn
  const started = Date.now();
  await assert.rejects(engine.route([B, A], { signal: AbortSignal.timeout(50) }), /out of time/);
  assert.ok(Date.now() - started < 1000, 'did not wait the full 5 s');
});

test('the same question is answered from memory (OSRM answers never change); failures are not remembered', async () => {
  let time = 0;
  const fetchImpl = fakeFetch(200, okReply);
  const engine = createOsrmEngine({ fetchImpl, now: () => time, cacheMinutes: 60, minGapMs: 0 });
  await engine.route([A, B]);
  await engine.route([A, B]);
  assert.equal(fetchImpl.calls, 1, 'the second identical request was not sent');
  await engine.route([B, A]);
  assert.equal(fetchImpl.calls, 2, 'a different question is sent');
  time += 61 * 60_000;
  await engine.route([A, B]);
  assert.equal(fetchImpl.calls, 3, 'after an hour it asks again (the map may have been updated)');

  const failing = fakeFetch(503, 'down');
  const engine2 = createOsrmEngine({ fetchImpl: failing, minGapMs: 0 });
  await assert.rejects(engine2.route([A, B]));
  await assert.rejects(engine2.route([A, B]));
  assert.equal(failing.calls, 2);
});

test('memory is limited: the oldest answers are forgotten first', async () => {
  const fetchImpl = fakeFetch(200, okReply);
  const engine = createOsrmEngine({ fetchImpl, cacheSize: 2, minGapMs: 0 });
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
