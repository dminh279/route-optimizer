/* ============================================================================
   FILE: server/core/scoring.js             LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Works out how long a route will REALLY take right now.

   The routing engine gives us a route cut into many small pieces, each with
   a "normal traffic" travel time. For each piece we:
     1. look up the matching LTA road link and its live speed; if traffic is
        slower than normal, we use the slower time;
     2. count the traffic-light junctions the route goes through, and add an
        expected wait at each one, but only where we have NO live LTA speed
        (where we do, the measured speed already includes waiting at lights);
     3. add extra minutes for every hazard (accident, flood, faulty light,
        report…) the route passes close to.
   The result ("score") is what we use to rank routes. Lowest total time wins.

   ROUTE SHAPE (input, from the routing adapter)
     { coords: [[lon, lat], ...],   // points along the route, in the routing engine's order
       dist:   [metres, ...],       // length of each piece (one fewer than coords)
       dur:    [seconds, ...] }     // normal-traffic time of each piece

   SCORED ROUTE SHAPE (output) = the route plus:
     segTimes: [seconds, ...]   live time of each piece, INCLUDING any wait at a light (used to animate the drive)
     segWaits: [seconds, ...]   of which: expected wait at a traffic light (0 for most pieces)
     segBands: [band, ...]      LTA speed band of each piece (0 = no LTA data), used to colour the route
     signals:  [{ segIndex, lat, lon, waitS }, ...]   traffic-light junctions on the route
     hits:     [hazard, ...]    hazards the route passes (each with segIndex = where)
     summary:  { lengthM, freeFlowS, withTrafficS, signalCount, signalWaitS, hazardDelayS, totalS }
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

/** Scores one route against the current traffic: { speedIndex, hazards, junctions }. */
export function scoreRoute(route, traffic) {
  const { coords, dist, dur } = route;
  const { speedIndex, hazards = [], junctions } = traffic;
  const points = coords.map(([lon, lat]) => toMetres(lat, lon));
  const segTimes = [], segBands = [], segCategories = [];
  let lengthM = 0, freeFlowS = 0, withTrafficS = 0;

  // PART 1: re-time every piece of the route with LTA's live speed.
  for (let i = 0; i < dist.length; i++) {
    const [lon1, lat1] = coords[i], [lon2, lat2] = coords[i + 1];
    const metres = dist[i], normalS = dur[i];
    let liveS = normalS, band = 0, category = 0;

    if (metres > 0 && speedIndex) {
      const link = speedIndex.find(lat1, lon1, lat2, lon2);
      if (link) {
        band = link.band;
        category = link.category;
        const kmh = liveSpeedKmh(link);
        // Traffic can only make a piece slower, never faster than the engine's normal estimate.
        if (kmh) liveS = Math.max(normalS, metres / (kmh / 3.6));
      }
    }
    segTimes.push(liveS);
    segBands.push(band);
    segCategories.push(category);
    lengthM += metres;
    freeFlowS += normalS;
    withTrafficS += liveS;
  }

  // PART 2: traffic-light junctions the route goes through.
  const signals = [];
  const segWaits = new Array(dist.length).fill(0);
  if (junctions?.size) {
    const counted = new Set();
    const near = SETTINGS.signals.onRouteWithinM;
    for (let i = 0; i < dist.length; i++) {
      if (segCategories[i] === 1) continue; // expressways have no traffic lights (this also skips flyovers over junctions)
      const [lon1, lat1] = coords[i], [lon2, lat2] = coords[i + 1];
      junctions.forEachNear((lat1 + lat2) / 2, (lon1 + lon2) / 2, near + dist[i] / 2, e => {
        if (counted.has(e.link) || distanceToSegmentM(e.a, points[i], points[i + 1]) > near) return;
        counted.add(e.link);
        // Live LTA speed on this piece already includes stopping at lights → no extra wait.
        const waitS = segBands[i] ? 0 : SETTINGS.signals.averageWaitS;
        segWaits[i] += waitS;
        segTimes[i] += waitS;
        signals.push({ segIndex: i, lat: e.link.lat, lon: e.link.lon, waitS });
      });
    }
    signals.sort((a, b) => a.segIndex - b.segIndex);
  }
  const signalWaitS = signals.reduce((sum, s) => sum + s.waitS, 0);

  // PART 3: hazards the route passes close to, and where (segIndex).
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
    segWaits,
    segBands,
    signals,
    hits,
    summary: {
      lengthM, freeFlowS, withTrafficS,
      signalCount: signals.length, signalWaitS,
      hazardDelayS,
      totalS: withTrafficS + signalWaitS + hazardDelayS,
    },
  };
}
