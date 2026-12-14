/* ============================================================================
   FILE: server/core/liveWeights.js         LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Puts LTA's live speeds onto our own road graph, so the route search itself
   steers around jams (instead of only re-ranking routes found with normal
   speeds, as with OSRM).

   1. MATCHING (slow, done once): for every stretch of a big road in the graph,
      driven each way, find the LTA speed-band link under it, with the SAME rule
      core/scoring.js uses (speedIndex.find: within 25 m, pointing the same way
      within 40°). Only big road types are matched (settings.roadGraph
      .liveMatchTypes), so a small road beside an expressway never inherits the
      expressway's jam. We remember each match by LTA's link ID: IDs stay the
      same from one download to the next, so this is not repeated. It runs in
      small steps (startLiveMatch, then continueLiveMatch until it says done),
      so the server keeps answering while it works.

   2. REFRESH (quick, every time speed bands are downloaded): look up each
      matched link's speed by its ID, and give every road its live time:
        - its normal time, made SLOWER where LTA says traffic is slower than
          that (never faster: the same rule as scoring.js);
        - plus the expected wait at traffic lights, but only where the road has
          no live LTA link: a measured speed already includes waiting.
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { liveSpeedKmh } from './scoring.js';
import { FORWARD, BACKWARD } from './roadGraph.js';

const E7 = 1e7;

/** A new matching job for this router's graph. */
export function startLiveMatch(router, settings = SETTINGS.roadGraph) {
  const types = router.graph.meta.types;
  return {
    nextPiece: 0,
    sliceM: settings.liveMatchSliceM,
    matchTypes: new Uint8Array(types.length).map((_, t) => (settings.liveMatchTypes.includes(types[t]) ? 1 : 0)),
    edge: [], metres: [], slot: [],
    linkIds: [], slotOf: new Map(),
    hasLive: new Uint8Array(router.edgeCount),
  };
}

/**
 * Matches the next `pieces` road pieces of the graph to LTA links in speedIndex.
 * Returns true when every piece has been looked at (the job is then ready for liveWeights).
 */
export function continueLiveMatch(router, speedIndex, job, pieces = Infinity) {
  const { pieceType, pieceDirs, piecePoints, pointLat, pointLon } = router.graph;
  const P = pieceType.length;
  const end = Math.min(P, job.nextPiece + pieces);
  for (let p = job.nextPiece; p < end; p++) {
    if (!job.matchTypes[pieceType[p]]) continue;
    const first = piecePoints[p], last = piecePoints[p + 1] - 1;
    for (const backward of [false, true]) {
      if (!(pieceDirs[p] & (backward ? BACKWARD : FORWARD))) continue;
      const d = 2 * p + (backward ? 1 : 0);
      for (let i = first; i < last; i++) {
        const [a, b] = backward ? [i + 1, i] : [i, i + 1]; // the stretch in driving direction
        const lat1 = pointLat[a] / E7, lon1 = pointLon[a] / E7, lat2 = pointLat[b] / E7, lon2 = pointLon[b] / E7;
        // A long straight stretch is matched in slices of at most sliceM: speedIndex.find measures
        // from the middle of what it is given, so a short LTA link near one end would be missed.
        const metres = router.metresBetween(a, b), slices = Math.max(1, Math.ceil(metres / job.sliceM));
        for (let s = 0; s < slices; s++) {
          const f1 = s / slices, f2 = (s + 1) / slices;
          const link = speedIndex.find(lat1 + (lat2 - lat1) * f1, lon1 + (lon2 - lon1) * f1, lat1 + (lat2 - lat1) * f2, lon1 + (lon2 - lon1) * f2);
          if (!link) continue;
          let slot = job.slotOf.get(link.id);
          if (slot === undefined) { slot = job.linkIds.length; job.linkIds.push(link.id); job.slotOf.set(link.id, slot); }
          job.edge.push(d);
          job.metres.push(metres / slices);
          job.slot.push(slot);
          job.hasLive[d] = 1;
        }
      }
    }
  }
  job.nextPiece = end;
  return end >= P;
}

/**
 * Live road time of every directed edge from the latest speed bands.
 * → { weights: Float32Array, linksRead, linksMatched, slowerEdges }
 *   linksRead / linksMatched: how many matched LTA links had a reading this time. If that share
 *   drops a lot, LTA has renumbered its links and matching should be done again.
 */
export function liveWeights(router, job, speedIndex) {
  const kmh = new Float32Array(job.linkIds.length); // 0 = no reading, or traffic flowing freely
  let linksRead = 0;
  for (const link of speedIndex.links || []) {
    const slot = job.slotOf.get(link.id);
    if (slot === undefined) continue;
    linksRead++;
    kmh[slot] = liveSpeedKmh(link) ?? 0;
  }
  const { normalS, signalS, speedMs, edgeCount: D } = router;
  const weights = new Float32Array(D);
  for (let d = 0; d < D; d++) weights[d] = normalS[d] + (job.hasLive[d] ? 0 : signalS[d]);
  const slower = new Uint8Array(D);
  for (let k = 0; k < job.edge.length; k++) {
    const speed = kmh[job.slot[k]];
    if (!speed) continue;
    const d = job.edge[k], m = job.metres[k];
    const extra = m / (speed / 3.6) - m / speedMs[d];
    if (extra > 0) { weights[d] += extra; slower[d] = 1; }
  }
  return { weights, linksRead, linksMatched: job.linkIds.length, slowerEdges: slower.reduce((a, b) => a + b, 0) };
}
