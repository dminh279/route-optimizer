/* ============================================================================
   FILE: server/lib/rateLimit.js            LAYER: Helpers

   IN PLAIN ENGLISH
   "No more than N requests a minute." Used only when the app is hosted
   online, so one visitor (or a script) cannot flood the free outside
   services we depend on (the OSRM routing server, OpenStreetMap search,
   DataMall) through our server, and get the whole app blocked.

   Each visitor gets a counter per minute. A counter for "all visitors
   together" is the same thing with one shared name.
   ============================================================================ */

export function createRateLimiter({ perMinute, now = () => Date.now(), maxNames = 10_000 }) {
  const counters = new Map(); // name → { start, count }

  /** Forget counters from earlier minutes (and, if still too many, the oldest ones). */
  function tidy(t) {
    for (const [name, c] of counters) if (t - c.start >= 60_000) counters.delete(name);
    while (counters.size >= maxNames) counters.delete(counters.keys().next().value);
  }

  return {
    /** Counts one request for `name`; true if it is still within the limit for this minute. */
    allow(name) {
      const t = now();
      let c = counters.get(name);
      if (!c || t - c.start >= 60_000) {
        if (!c && counters.size >= maxNames) tidy(t);
        c = { start: t, count: 0 };
        counters.set(name, c);
      }
      c.count++;
      return c.count <= perMinute;
    },
  };
}
