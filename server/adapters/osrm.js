/* ============================================================================
   FILE: server/adapters/osrm.js            LAYER: Adapters (talk to the outside world)

   IN PLAIN ENGLISH
   The only file that knows how to ask a routing engine for driving routes.
   We use OSRM (Open Source Routing Machine), which works on OpenStreetMap
   road data. By default we use OSRM's free public demo server. It is fine
   for testing but rate-limited. Set ROUTING_URL in .env to use your own
   OSRM server later.

   It returns routes in the app's ROUTE SHAPE (see core/scoring.js):
     { coords: [[lon, lat], ...], dist: [metres per piece], dur: [seconds per piece] }

   SAVING REQUESTS: OSRM plans with fixed "normal traffic" speeds, so the
   same question always gets the same answer. We remember recent answers
   (up to `cacheSize`, for `cacheMinutes`). Re-planning the same trip when
   traffic refreshes, or retrying the same detour, then sends no request at
   all: live traffic is added afterwards by core/scoring.js anyway.

   ANSWERS: "Ok" → routes. "NoRoute" (no road connects the points) and
   "NoSegment" (a point is nowhere near a road) → an empty list: that is an
   answer, not a failure. OSRM sends those with HTTP 400, so we read the
   reply BEFORE judging the HTTP status. Anything else (server down, timeout,
   a reply that is not OSRM's JSON) → UpstreamError (HTTP 502 to the browser).

   To switch to another engine (Valhalla, GraphHopper…), write a new file
   with the same `route(points, options)` function. Nothing else changes.
   ============================================================================ */

import { UpstreamError } from '../lib/errors.js';

export function createOsrmEngine({
  baseUrl = 'https://router.project-osrm.org',
  fetchImpl = fetch,
  timeoutMs = 12000,
  cacheSize = 150,
  cacheMinutes = 60,
  now = () => Date.now(),
} = {}) {
  const cache = new Map(); // request URL → { at, routes }, oldest first

  /** Sends one request and turns the reply into routes (see ANSWERS above). */
  async function ask(url, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (e) {
      throw new UpstreamError(`Routing engine not reachable (${e.message})`);
    }
    let json = null;
    try { json = await res.json(); } catch { /* not JSON: handled below */ }
    if (json?.code === 'Ok' && Array.isArray(json.routes)) return json.routes.map(toRoute);
    if (json?.code === 'NoRoute' || json?.code === 'NoSegment') return [];
    if (!res.ok) throw new UpstreamError(`Routing engine replied HTTP ${res.status}${json?.message ? `: ${json.message}` : ''}`);
    throw new UpstreamError(`Routing engine sent an unexpected reply${json?.code ? ` (${json.code})` : ''}`);
  }

  return {
    name: 'OSRM',

    /**
     * points: [{ lat, lon }, ...]: start, optional via-points, end.
     * options.alternatives: how many alternative routes to ask for (only possible with 2 points).
     * options.signal: an AbortSignal; when it fires, the request is abandoned (the planner's time budget).
     */
    async route(points, { alternatives = 0, signal } = {}) {
      const where = points.map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
      const alt = alternatives && points.length === 2 ? `&alternatives=${alternatives}` : '';
      // overview=full + geometries=geojson → every point of the route;
      // annotations=distance,duration → the length and normal time of every piece.
      const url = `${baseUrl}/route/v1/driving/${where}?overview=full&geometries=geojson&annotations=distance,duration${alt}`;

      const saved = cache.get(url);
      if (saved && now() - saved.at < cacheMinutes * 60_000) return saved.routes;

      const routes = await ask(url, signal);
      cache.delete(url);
      if (cache.size >= cacheSize) cache.delete(cache.keys().next().value); // forget the oldest
      cache.set(url, { at: now(), routes });
      return routes;
    },
  };
}

/** One OSRM route → the app's route shape (all legs joined into one list of pieces). */
export function toRoute(osrmRoute) {
  const dist = [], dur = [];
  for (const leg of osrmRoute.legs) {
    dist.push(...leg.annotation.distance);
    dur.push(...leg.annotation.duration);
  }
  return { coords: osrmRoute.geometry.coordinates, dist, dur };
}
