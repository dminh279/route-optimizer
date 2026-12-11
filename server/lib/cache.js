/* ============================================================================
   FILE: server/lib/cache.js                LAYER: Helpers

   IN PLAIN ENGLISH
   "Remember an answer for a while." Wraps a slow loader (like "download all
   speed bands from DataMall") so it runs at most once per time window.
     - Many requests arriving at once share one download.
     - If a download fails, the last good answer is kept and used.
     - reset() forgets everything (used when you change your DataMall key).
   ============================================================================ */

export function createCache(ttlMs, loader) {
  let value, loadedAt = 0, pending = null, generation = 0;

  return {
    async get() {
      if (loadedAt && Date.now() - loadedAt < ttlMs) return value;
      if (!pending) {
        const myGeneration = generation;
        pending = (async () => {
          try {
            const fresh = await loader();
            if (myGeneration === generation) { value = fresh; loadedAt = Date.now(); }
            return fresh;
          } finally {
            pending = null;
          }
        })();
      }
      try {
        return await pending;
      } catch (e) {
        if (loadedAt) return value; // keep showing the last good data
        throw e;
      }
    },

    /** When the stored answer was fetched (ms timestamp), or 0 if never. */
    loadedAt: () => loadedAt,

    reset() {
      generation++;
      value = undefined;
      loadedAt = 0;
      pending = null;
    },
  };
}
