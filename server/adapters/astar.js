/* ============================================================================
   FILE: server/adapters/astar.js           LAYER: Adapters (talk to the outside world)

   IN PLAIN ENGLISH
   Our OWN routing engine, a drop-in replacement for osrm.js: the same
   route(points, options) function, the same route shape. Instead of asking
   a server on the internet, it searches Singapore's road graph in memory
   (core/astar.js), with LTA's LIVE speeds as road times (core/liveWeights.js).
   Chosen with ROUTING_ENGINE=astar (see config.js); OSRM stays the default.

   Compared with the free OSRM server:
     - live traffic shapes the search itself, so a jam-free road that OSRM's
       normal-traffic candidates never included can still be found;
     - no waiting for a turn (OSRM's free server allows one request a second)
       and no outside service that can be busy or refuse us;
     - but it costs this server's own CPU and ~50 MB of memory, and the map is
       only as new as the last `npm run build-graph`.

   The road graph comes from a file (data/sg-road-graph.bin.gz, built once
   by scripts/build-road-graph.js): reading that file is why this is an
   adapter. LIVE SPEEDS: the engine asks for the current speed lookup
   (getSpeedIndex) on each route request. The first time, LTA links are
   matched to the graph's roads, in small steps in the background (until
   then, normal speeds are used); after that, a new speed-band download only
   needs the quick refresh (liveWeights).
   ============================================================================ */

import fs from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { decodeGraph } from '../core/roadGraph.js';
import { createRouter } from '../core/astar.js';
import { startLiveMatch, continueLiveMatch, liveWeights } from '../core/liveWeights.js';
import { UpstreamError } from '../lib/errors.js';

/** Reads a road graph file written by scripts/build-road-graph.js. */
export function loadRoadGraph(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    throw new Error(`Road graph file not found (${file}). Build it with: npm run build-graph`, { cause: e });
  }
  return decodeGraph(bytes);
}

/**
 * graph: from loadRoadGraph (or built in a test).
 * getSpeedIndex: async () => the current speed lookup (core/speedIndex.js), or null for no live traffic.
 * matchStepPieces: road pieces matched per step before letting other work run.
 * log: where to report progress (console.log in the server, nothing in tests).
 */
export function createAstarEngine({ graph, getSpeedIndex = async () => null, matchStepPieces = 4000, log = () => {} } = {}) {
  const router = createRouter(graph);
  let match = null;      // LTA links matched to the graph (finished)
  let matching = null;   // the first matching job (a promise)
  let rematching = false;
  let liveFor = null;    // the speed lookup the current weights come from
  let weights = router.baseWeights;
  const status = { live: false, matchMs: 0, refreshMs: 0, linksMatched: 0, linksRead: 0, slowerEdges: 0 };

  /** Matches LTA links to the graph in small steps, so requests keep being answered meanwhile. */
  async function matchInSteps(speedIndex) {
    const job = startLiveMatch(router);
    let cpuMs = 0;
    for (;;) {
      const t = performance.now();
      const done = continueLiveMatch(router, speedIndex, job, matchStepPieces);
      cpuMs += performance.now() - t;
      if (done) break;
      await nextTurn();
    }
    match = job;
    status.matchMs = Math.round(cpuMs);
    log(`Routing engine: ${job.linkIds.length} LTA links matched to road graph (${status.matchMs} ms of CPU).`);
  }

  /** The road times to search with: live if we can, normal otherwise. */
  async function currentWeights() {
    let speedIndex = null;
    try { speedIndex = await getSpeedIndex(); } catch { /* no traffic: normal speeds */ }
    if (!speedIndex?.links?.length) return router.baseWeights;
    if (!match) {
      matching ??= matchInSteps(speedIndex).catch(e => { matching = null; log(`Routing engine: matching LTA links failed: ${e.message}`); });
      return router.baseWeights; // normal speeds until the matching is done
    }
    if (speedIndex !== liveFor) {
      const t = performance.now();
      const live = liveWeights(router, match, speedIndex);
      status.refreshMs = Math.round((performance.now() - t) * 10) / 10;
      weights = live.weights;
      liveFor = speedIndex;
      Object.assign(status, { live: true, linksMatched: live.linksMatched, linksRead: live.linksRead, slowerEdges: live.slowerEdges });
      // LTA renumbered many links (fewer than 80% of ours still have a reading): match again, in the background.
      if (live.linksMatched && live.linksRead < 0.8 * live.linksMatched && !rematching) {
        rematching = true;
        log('Routing engine: many LTA links changed, matching them again.');
        matchInSteps(speedIndex).catch(() => {}).finally(() => { rematching = false; liveFor = null; });
      }
    }
    return weights;
  }

  return {
    name: 'A* on our own road graph (live speeds)',
    graphInfo: { ...graph.meta, nodes: router.nodeCount, pieces: router.pieceCount },
    status,

    /**
     * points: [{ lat, lon }, ...]: start, optional via points, end.
     * options.alternatives: how many alternatives to look for (only with 2 points, like OSRM).
     * options.signal: an AbortSignal (the planner's time budget); a search that has not started is abandoned.
     */
    async route(points, { alternatives = 0, signal } = {}) {
      const w = await currentWeights();
      if (signal?.aborted) throw new UpstreamError('Routing request abandoned: out of time');
      return router.route(points, { alternatives: points.length === 2 ? alternatives : 0, weights: w });
    },

    /** Starts matching LTA links now (call after the first traffic download) and waits for it. */
    async warmUp() {
      await currentWeights();
      await matching;
      await currentWeights();
    },
  };
}
