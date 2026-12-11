/* ============================================================================
   FILE: server/adapters/nominatim.js       LAYER: Adapters (talk to the outside world)

   IN PLAIN ENGLISH
   Place search: turns "Changi Airport", "VivoCity" or a postal code like
   "238801" into a position on the map. It uses Nominatim, OpenStreetMap's
   free search service, limited to Singapore.

   Nominatim's usage rules (we follow them):
     - at most 1 request per second → requests wait in a queue
     - no search-as-you-type        → the app searches when you press Enter
     - identify the app             → we send a generic app name, nothing personal
     - cache results                → repeated searches are answered from memory

   Why not OneMap (Singapore's official map)? Its search now needs an account
   token. To switch, write a new file with the same search(query) function.

   SHAPE PRODUCED
   Place: { name, address, lat, lon }
   ============================================================================ */

import { SETTINGS } from '../core/settings.js';
import { inSingapore } from '../core/geo.js';
import { UpstreamError } from '../lib/errors.js';

const BASE_URL = 'https://nominatim.openstreetmap.org';
const MAX_CACHED = 300;

export function createNominatimGeocoder({
  fetchImpl = fetch,
  userAgent = 'RerouteSG-prototype/0.3 (local development)',
  minIntervalMs = 1100,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const cache = new Map();
  let queue = Promise.resolve();
  let lastRequestAt = -Infinity; // "never", so the first search does not wait

  // Runs `task` only after the previous request is done AND at least minIntervalMs has passed.
  function oneAtATime(task) {
    const run = queue.then(async () => {
      const wait = lastRequestAt + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = now();
      return task();
    });
    queue = run.catch(() => {}); // a failed search must not block the next one
    return run;
  }

  return {
    name: 'OpenStreetMap Nominatim',

    /** Finds up to 6 places in Singapore matching the text. */
    async search(query) {
      const key = query.trim().toLowerCase();
      if (cache.has(key)) return cache.get(key);

      const b = SETTINGS.singaporeBounds;
      const url = `${BASE_URL}/search?${new URLSearchParams({
        q: query, format: 'jsonv2', countrycodes: 'sg', limit: '6',
        viewbox: `${b.minLon},${b.maxLat},${b.maxLon},${b.minLat}`, bounded: '1',
      })}`;

      const results = await oneAtATime(async () => {
        let res;
        try {
          res = await fetchImpl(url, { headers: { 'user-agent': userAgent, 'accept-language': 'en' }, signal: AbortSignal.timeout(10000) });
        } catch (e) {
          throw new UpstreamError(`Place search not reachable (${e.message})`);
        }
        if (!res.ok) throw new UpstreamError(`Place search replied HTTP ${res.status}`);
        return res.json();
      });

      const places = (Array.isArray(results) ? results : []).map(parsePlace).filter(Boolean);
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value); // forget the oldest
      cache.set(key, places);
      return places;
    },
  };
}

/** One Nominatim result → Place (or null if it is outside Singapore). */
export function parsePlace(r) {
  const lat = Number(r.lat), lon = Number(r.lon);
  if (!inSingapore({ lat, lon })) return null;
  const parts = String(r.display_name || '').split(',').map(s => s.trim()).filter(p => p && p !== 'Singapore');
  return { name: r.name || parts[0] || 'Unnamed place', address: parts.join(', '), lat, lon };
}
