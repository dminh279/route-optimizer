/* ============================================================================
   FILE: server/core/scoring.js             LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Works out how long a route will REALLY take right now.

   The routing engine gives us a route cut into many small pieces, each with
   a "normal traffic" travel time. For each piece we:
     1. look up the matching LTA road link and its live speed; if traffic is
        slower than normal, we use the slower time;
     2. then add extra minutes for every hazard (accident, flood, report…)
        the route passes close to.
   The result ("score") is what we use to rank routes. Lowest total time wins.

   ROUTE SHAPE (input, from the routing adapter)
     { coords: [[lon, lat], ...],   // points along the route, in the routing engine's order
       dist:   [metres, ...],       // length of each piece (one fewer than coords)
       dur:    [seconds, ...] }     // normal-traffic time of each piece

   SCORED ROUTE SHAPE (output) = the route plus:
     segTimes: [seconds, ...]   live time of each piece (used to animate the drive)
     segBands: [band, ...]      LTA speed band of each piece (0 = no LTA data), used to colour the route
     hits:     [hazard, ...]    hazards the route passes (each with segIndex = where)
     summary:  { lengthM, freeFlowS, withTrafficS, hazardDelayS, totalS }
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { toMetres, distanceToSegmentM } from './geo.js';

/**
 * The speed (km/h) to assume on an LTA link right now, or null when traffic
 * is flowing freely (band 8 = 70+ km/h), in which case we keep the engine's own time.
 */
export function liveSpeedKmh(link) {
  if (!link || link.band >= 8 || !Number.isFinite(link.speedKmh)) return null;
  return Math.max(SETTINGS.minSpeedKmh, link.speedKmh);
}

/** Scores one route against the current traffic: { speedIndex, hazards }. */
export function scoreRoute(route, traffic) {
  const { coords, dist, dur } = route;
  const { speedIndex, hazards = [] } = traffic;
  const segTimes = [], segBands = [];
  let lengthM = 0, freeFlowS = 0, withTrafficS = 0;

  // PART 1: re-time every piece of the route with LTA's live speed.
  for (let i = 0; i < dist.length; i++) {
    const [lon1, lat1] = coords[i], [lon2, lat2] = coords[i + 1];
    const metres = dist[i], normalS = dur[i];
    let liveS = normalS, band = 0;

    if (metres > 0 && speedIndex) {
      const link = speedIndex.find(lat1, lon1, lat2, lon2);
      if (link) {
        band = link.band;
        const kmh = liveSpeedKmh(link);
        // Traffic can only make a piece slower, never faster than the engine's normal estimate.
        if (kmh) liveS = Math.max(normalS, metres / (kmh / 3.6));
      }
    }
    segTimes.push(liveS);
    segBands.push(band);
    lengthM += metres;
    freeFlowS += normalS;
    withTrafficS += liveS;
  }

  // PART 2: find hazards the route passes close to, and note where (segIndex).
  const points = coords.map(([lon, lat]) => toMetres(lat, lon));
  const hits = [];
  for (const h of hazards) {
    const p = toMetres(h.lat, h.lon);
    for (let i = 0; i < points.length - 1; i++) {
      if (distanceToSegmentM(p, points[i], points[i + 1]) <= h.radiusM) {
        hits.push({ ...h, segIndex: i });
        break; // count each hazard once per route
      }
    }
  }
  const hazardDelayS = hits.reduce((sum, h) => sum + h.delayS, 0);

  return {
    ...route,
    segTimes,
    segBands,
    hits,
    summary: { lengthM, freeFlowS, withTrafficS, hazardDelayS, totalS: withTrafficS + hazardDelayS },
  };
}
