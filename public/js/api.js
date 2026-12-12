/* ============================================================================
   FILE: public/js/api.js                   LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   The page's only way to talk to our server. Each function here matches one
   endpoint in server/http/api.js. If the server answers with an error, the
   function throws it with the server's readable message.

   The browser never talks to DataMall, the routing engine or the place
   search directly: it always goes through our server. That keeps your key
   private and lets a future phone app use the exact same server.

   Every request carries this browser's random id ("x-visitor-id"). When the
   app is hosted online, the server uses it to keep your reports private to
   you. It identifies the browser, not the person, and holds nothing else.
   ============================================================================ */

/** A random id for this browser, remembered between visits (a new one each visit if storage is blocked). */
const VISITOR_ID = (() => {
  const make = () => (crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
  try {
    let id = localStorage.getItem('rerouteSG.visitor');
    if (!id) { id = make(); localStorage.setItem('rerouteSG.visitor', id); }
    return id;
  } catch { return make(); }
})();

async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'x-visitor-id': VISITOR_ID, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Server replied HTTP ${res.status}`);
  return data;
}

/**
 * How many bytes the last request to `url` really downloaded (compressed) and
 * how big it was unpacked. Uses the browser's built-in timing records.
 */
function downloadSize(url) {
  const entries = performance.getEntriesByName(new URL(url, location.href).href);
  const e = entries[entries.length - 1];
  performance.clearResourceTimings(); // the browser keeps only ~250 records, so clear them each time
  return e ? { downloaded: e.encodedBodySize, unpacked: e.decodedBodySize } : null;
}

export const api = {
  status: () => call('GET', '/api/status'),

  /** Traffic to draw. With `near` ({ lat, lon }) only that area; also reports the download size. */
  async traffic({ near, radiusKm } = {}) {
    const url = near ? `/api/traffic?near=${near.lat.toFixed(5)},${near.lon.toFixed(5)}&radiusKm=${radiusKm}` : '/api/traffic';
    const data = await call('GET', url);
    return { ...data, size: downloadSize(url) };
  },

  /** Places matching the text (name, address or postal code). */
  search: text => call('GET', `/api/search?q=${encodeURIComponent(text)}`),

  /** A readable name for a point, e.g. "Near Tampines Avenue 5". */
  place: (lat, lon) => call('GET', `/api/place?lat=${lat}&lon=${lon}`),

  /** Best routes from A to B right now. from/to = { lat, lon } */
  routes: (from, to) => call('POST', '/api/routes', { from: pick(from), to: pick(to) }),

  /**
   * While driving: should we switch? current = the part of the route still ahead { coords, dist, dur }.
   * trafficVersion = from the last answer: if traffic has not changed since, the server does not look for new routes.
   */
  reroute: (position, to, current, trafficVersion) =>
    call('POST', '/api/reroute', { position: pick(position), to: pick(to), current, ...(trafficVersion ? { trafficVersion } : {}) }),

  reports: () => call('GET', '/api/reports'),
  addReport: (kind, lat, lon) => call('POST', '/api/reports', { kind, lat, lon }),
  removeReport: id => call('DELETE', `/api/reports?id=${encodeURIComponent(id)}`),
  clearReports: () => call('DELETE', '/api/reports'),

  keyStatus: () => call('GET', '/api/key'),
  saveKey: key => call('POST', '/api/key', { key }),
};

// Only send the position, not extra fields like labels.
const pick = p => ({ lat: p.lat, lon: p.lon });
