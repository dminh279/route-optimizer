/* ============================================================================
   FILE: server/core/speedIndex.js          LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Answers "which LTA road link is under this piece of my route, and how
   fast is traffic on it right now?". It keeps only the roads we trust for
   timing (SETTINGS.trustedRoadCategories) and files them in a street
   directory (linkGrid.js) so each question is answered in a blink.
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { buildLinkGrid } from './linkGrid.js';
import { toMetres, distanceToSegmentM, bearingDeg, angleBetweenDeg } from './geo.js';

/** Builds the lookup from RoadSpeed objects (see adapters/datamall.js for their shape). */
export function buildSpeedIndex(links) {
  const trusted = links.filter(l => SETTINGS.trustedRoadCategories.includes(l.category) && l.band >= 1);
  const grid = buildLinkGrid(trusted);

  return {
    size: grid.size,
    links: trusted, // the trusted links themselves (our own routing engine reads their speeds: liveWeights.js)

    /**
     * The LTA link matching the route piece (lat1,lon1)→(lat2,lon2): close to it
     * (SETTINGS.matchDistanceM) AND pointing the same way (SETTINGS.matchAngleDeg).
     * The direction check matters: an expressway's two sides are separate links,
     * and a jam on the other side must not slow down our route. Returns null if none.
     */
    find(lat1, lon1, lat2, lon2) {
      const p1 = toMetres(lat1, lon1), p2 = toMetres(lat2, lon2);
      const mid = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
      const heading = bearingDeg(p1, p2);
      let best = null, bestDistance = SETTINGS.matchDistanceM;
      grid.forEachNear((lat1 + lat2) / 2, (lon1 + lon2) / 2, SETTINGS.matchDistanceM, e => {
        const d = distanceToSegmentM(mid, e.a, e.b);
        if (d < bestDistance && angleBetweenDeg(heading, e.bearing) < SETTINGS.matchAngleDeg) {
          bestDistance = d;
          best = e.link;
        }
      });
      return best;
    },

    /** Trusted links within radiusM of a point: used for the "nearby traffic" view. */
    within: (lat, lon, radiusM) => grid.within(lat, lon, radiusM),
  };
}
