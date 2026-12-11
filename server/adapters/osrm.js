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

   To switch to another engine (Valhalla, GraphHopper…), write a new file
   with the same `route(points, options)` function. Nothing else changes.
   ============================================================================ */

import { UpstreamError } from '../lib/errors.js';

export function createOsrmEngine({ baseUrl = 'https://router.project-osrm.org', fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  return {
    name: 'OSRM',

    /**
     * points: [{ lat, lon }, ...]: start, optional via-points, end.
     * options.alternatives: how many alternative routes to ask for (only possible with 2 points).
     */
    async route(points, { alternatives = 0 } = {}) {
      const where = points.map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
      const alt = alternatives && points.length === 2 ? `&alternatives=${alternatives}` : '';
      // overview=full + geometries=geojson → every point of the route;
      // annotations=distance,duration → the length and normal time of every piece.
      const url = `${baseUrl}/route/v1/driving/${where}?overview=full&geometries=geojson&annotations=distance,duration${alt}`;

      let res;
      try {
        res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) {
        throw new UpstreamError(`Routing engine not reachable (${e.message})`);
      }
      if (!res.ok) throw new UpstreamError(`Routing engine replied HTTP ${res.status}`);
      const json = await res.json();
      if (json.code === 'NoRoute') return [];
      if (json.code !== 'Ok') throw new UpstreamError(`Routing engine: ${json.message || json.code}`);
      return json.routes.map(toRoute);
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
