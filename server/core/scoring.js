/* ============================================================================
   FILE: server/core/scoring.js             LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Works out how long a route will REALLY take right now.

   The routing engine gives us a route cut into many small pieces, each with
   a "normal traffic" travel time. For each piece we:
     1. look up the matching LTA road link and its live speed; if traffic is
        slower than normal, we use the slower time;
     2. find the traffic-light junctions the route goes through, with where
        the car would stop and the light's (simulated) timetable. For PLANNING
        we add each light's average wait, but only where we have no live LTA
        speed (where we do, the measured speed already includes waiting);
     3. add extra minutes for every hazard (accident, flood, faulty light,
        report…) the route runs into. For slow-traffic hazards (an accident's
        queue) we add only what LTA's live speed does NOT already show on the
        road just before it, so the same queue is not counted twice.
     4. a REPORTED JAM is a slow stretch of road: the 500 m before it crawl
        at 8 km/h (settings.js). Those pieces get slower driving times, so the
        route's time AND the simulated car both include the crawl.
   The result ("score") is what we use to rank routes. Lowest total time wins.
   It is an ESTIMATE: hazard delays are assumptions (settings.js), not
   measurements, and liveCoverage says how much of the route has live speeds.

   For the SIMULATED DRIVE we also give a driving time per piece that leaves
   out waiting at lights: the browser adds real stops itself, depending on
   whether each simulated light is red or green when the car gets there.

   ROUTE SHAPE (input, from the routing adapter)
     { coords: [[lon, lat], ...],   // points along the route, in the routing engine's order
       dist:   [metres, ...],       // length of each piece (one fewer than coords)
       dur:    [seconds, ...] }     // normal-traffic time of each piece

   SCORED ROUTE SHAPE (output) = the route plus:
     segTimes: [seconds, ...]   DRIVING time of each piece, without stops at lights (used by the simulated drive)
     segBands: [band, ...]      LTA speed band of each piece (0 = no LTA data), used to colour the route
                                (pieces in a reported jam show as band 1, red)
     signals:  [{ segIndex, alongM, lat, lon, heads, axis, plan, expectedWaitS, liveSpeed }, ...]
               traffic lights on the route, in driving order. alongM = metres into piece
               segIndex where the car stops; axis/plan → see shared/signalTiming.js
     hits:     [hazard, ...]    hazards the route runs into, in driving order. Each has
               segIndex + alongM = where the route enters the hazard's circle,
               delayS = the delay counted, measuredS = the part live speed already showed
     barriers: [{ segIndex, alongM, label, reportId }, ...]   closures on the route: the car must stop there
     jams:     [{ fromM, toM, label, reportId }, ...]          reported jams: metres along the route where the car crawls
     summary:  { lengthM, freeFlowS, withTrafficS, signalCount, signalWaitS, hazardDelayS, blocked, totalS, liveCoverage }
               blocked = true when the route runs into a closure (it cannot be driven to the end)
               liveCoverage = share of the route's length (0…1) with a live LTA speed reading
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { toMetres, closestFraction, distanceToSegmentM, entryFraction, bearingDeg } from './geo.js';
import { signalPlan } from './signalPlan.js';
import { approachAxis, expectedWaitS } from '../../shared/signalTiming.js';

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
  const liveTimes = [], segBands = [], segCategories = [];
  const cum = [0]; // metres from the start of the route to the start of each piece
  for (let i = 0; i < dist.length; i++) cum.push(cum[i] + dist[i]);
  let lengthM = 0, freeFlowS = 0, withTrafficS = 0, liveM = 0;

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
        liveM += metres;
        const kmh = liveSpeedKmh(link);
        // Traffic can only make a piece slower, never faster than the engine's normal estimate.
        if (kmh) liveS = Math.max(normalS, metres / (kmh / 3.6));
      }
    }
    liveTimes.push(liveS);
    segBands.push(band);
    segCategories.push(category);
    lengthM += metres;
    freeFlowS += normalS;
    withTrafficS += liveS;
  }

  // PART 2: traffic lights the route goes through.
  const signals = findSignals({ coords, dist, points, segBands, segCategories, junctions });
  // For planning: average waits, only where live speed does not already include them.
  const signalWaitS = signals.filter(s => !s.liveSpeed).reduce((sum, s) => sum + s.expectedWaitS, 0);
  // For the simulated drive: driving times with the average light delay taken back out of
  // LTA's live speed, just before each light (the car will make its own real stops there).
  const segTimes = removeAverageLightDelay({ liveTimes, dur, dist, signals });

  // PART 3: hazards the route runs into, in driving order, and where (segIndex + alongM).
  const hits = [];
  for (const h of hazards) {
    const at = whereRouteMeets(h, points, dist);
    if (at) hits.push({ ...h, ...at, measuredS: 0 }); // each hazard counts once per route
  }
  hits.sort((a, b) => a.segIndex - b.segIndex || a.alongM - b.alongM);
  countOnlyUnmeasuredDelay(hits, liveTimes, dur, dist);
  // PART 4: reported jams are slow stretches: those pieces crawl (for the plan AND the car).
  const jams = crawlThroughJams({ hits, segTimes, segBands, dist, points, cum });
  const hazardDelayS = hits.reduce((sum, h) => sum + h.delayS, 0);
  // Closures on the route: the car must stop where the route enters the closure's circle.
  const barriers = hits.filter(h => h.blocking).map(h => ({ segIndex: h.segIndex, alongM: h.alongM, label: h.label, reportId: h.reportId }));

  return {
    ...route,
    segTimes,
    segBands,
    signals,
    hits,
    barriers,
    jams,
    summary: {
      lengthM, freeFlowS, withTrafficS,
      signalCount: signals.length, signalWaitS,
      hazardDelayS,
      blocked: barriers.length > 0,
      totalS: withTrafficS + signalWaitS + hazardDelayS,
      liveCoverage: lengthM > 0 ? liveM / lengthM : 0,
    },
  };
}

/**
 * Where the route runs into hazard h: { segIndex, alongM } (alongM = metres into that piece), or null.
 *  - Route starts OUTSIDE the hazard's circle: the point where it first enters the circle.
 *    (A closure's barrier goes exactly there, not at the start of a possibly long piece.)
 *  - Route starts INSIDE the circle (a car stopped next to a closure, or already in a jam):
 *    it counts only if the route heads further in, i.e. comes clearly closer to the centre
 *    (SETTINGS.insideHeadingInM) than the start is. Then it is "right here" (the start).
 *    Driving away from it is fine; but leaving the circle and coming back later counts.
 */
function whereRouteMeets(h, points, dist) {
  if (points.length < 2) return null;
  const c = toMetres(h.lat, h.lon), r = h.radiusM;
  const startD = Math.hypot(c[0] - points[0][0], c[1] - points[0][1]);
  const headingIn = startD - Math.min(SETTINGS.insideHeadingInM, startD / 2);
  let inside = startD <= r; // still inside the circle the route started in
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    if (inside) {
      if (distanceToSegmentM(c, a, b) < headingIn) return { segIndex: 0, alongM: 0 };
      if (Math.hypot(c[0] - b[0], c[1] - b[1]) > r + SETTINGS.insideHeadingInM) inside = false; // clearly left it
    } else if (distanceToSegmentM(c, a, b) <= r) {
      return { segIndex: i, alongM: entryFraction(c, r, a, b) * dist[i] };
    }
  }
  return null;
}

/**
 * REPORTED JAMS ARE SLOW STRETCHES. A jam report (h.crawl = { queueM, speedKmh }) means the
 * last queueM metres of road before the reported spot crawl at speedKmh. Each piece of road in
 * that stretch gets a slower driving time (never faster than it already was, so a road that
 * LTA already shows as crawling adds nothing extra). The planner and the simulated car both use
 * those times, so the car really crawls, and the route's time agrees with the drive.
 * Sets each jam's delayS to the extra time, and returns where the car crawls:
 * [{ fromM, toM, label, reportId }] in metres along the route.
 * (A long piece of road is slowed as a whole, in proportion to how much of it is in the jam.)
 */
function crawlThroughJams({ hits, segTimes, segBands, dist, points, cum }) {
  const zones = [];
  for (const h of hits) {
    if (!h.crawl) continue;
    // The jam's spot on this route: where the route passes closest to the reported point.
    const toM = closestAlongM(toMetres(h.lat, h.lon), points, dist, cum, h.segIndex, 2 * h.radiusM + 50);
    const fromM = Math.max(0, toM - h.crawl.queueM);
    const crawlMs = h.crawl.speedKmh / 3.6;
    let extra = 0;
    for (let i = 0; i < dist.length && cum[i] < toM; i++) {
      const inJam = Math.min(cum[i + 1], toM) - Math.max(cum[i], fromM); // metres of this piece in the jam
      if (inJam <= 0 || dist[i] <= 0) continue;
      const crawled = (dist[i] - inJam) * (segTimes[i] / dist[i]) + inJam / crawlMs;
      if (crawled > segTimes[i]) {
        extra += crawled - segTimes[i];
        segTimes[i] = crawled;
        segBands[i] = 1;
      }
    }
    h.delayS += extra;
    if (toM > fromM) zones.push({ fromM, toM, label: h.label, reportId: h.reportId });
  }
  return zones;
}

/** Metres along the route where it passes closest to point c ([x, y]), looking from piece `from` for at most spanM metres. */
function closestAlongM(c, points, dist, cum, from, spanM) {
  let best = Infinity, at = cum[from];
  for (let i = from; i < dist.length && cum[i] - cum[from] <= spanM; i++) {
    const a = points[i], b = points[i + 1];
    const t = closestFraction(c, a, b);
    const d = Math.hypot(c[0] - (a[0] + t * (b[0] - a[0])), c[1] - (a[1] + t * (b[1] - a[1])));
    if (d < best) { best = d; at = cum[i] + t * dist[i]; }
  }
  return at;
}

/**
 * NO DOUBLE COUNTING. A slow-traffic hazard (h.slowdown: an accident, a jam…) causes a queue,
 * and LTA's live speed may already show that queue on the road just before it. Live speed has
 * then already added that time to the route. So the hazard only adds what is left of its
 * assumed delay after taking off the extra time live speed already added on the last
 * SETTINGS.slowdownMeasuredWithinM metres before it (each second is used only once).
 * Changes each hit's delayS and sets measuredS (the part already in the live time).
 */
function countOnlyUnmeasuredDelay(hits, liveTimes, dur, dist) {
  const spare = liveTimes.map((t, i) => Math.max(0, t - dur[i])); // extra seconds live speed added per piece
  for (const h of hits) {
    if (!h.slowdown) continue;
    let left = h.delayS, back = 0;
    for (let i = h.segIndex; i >= 0 && left > 0 && back <= SETTINGS.slowdownMeasuredWithinM; i--) {
      const take = Math.min(spare[i], left);
      spare[i] -= take;
      left -= take;
      back += dist[i];
    }
    h.measuredS = h.delayS - left;
    h.delayS = left;
  }
}

/**
 * Every traffic-light junction within SETTINGS.signals.onRouteWithinM of the route
 * (expressways skipped: they have no lights, and this also ignores junctions under flyovers),
 * with the point where the car stops and the junction's simulated timetable.
 */
function findSignals({ coords, dist, points, segBands, segCategories, junctions }) {
  const signals = [];
  if (!junctions?.size) return signals;
  const { onRouteWithinM, stopLineBackM } = SETTINGS.signals;

  // STEP 1: for each junction near the route, find the route piece CLOSEST to it
  // (not just the first one within range, which could end well before the junction).
  const closest = new Map(); // junction entry → { i, d }
  for (let i = 0; i < dist.length; i++) {
    if (segCategories[i] === 1) continue;
    const [lon1, lat1] = coords[i], [lon2, lat2] = coords[i + 1];
    junctions.forEachNear((lat1 + lat2) / 2, (lon1 + lon2) / 2, onRouteWithinM + dist[i] / 2, e => {
      const d = distanceToSegmentM(e.a, points[i], points[i + 1]);
      if (d <= onRouteWithinM && d < (closest.get(e)?.d ?? Infinity)) closest.set(e, { i, d });
    });
  }

  // STEP 2: where on that piece the car stops (a few metres before the junction), and the light's details.
  const seen = new Set();
  for (const [e, { i }] of closest) {
    const j = e.link;
    if (seen.has(j)) continue; // the same junction can be filed in several map squares
    seen.add(j);
    const a = points[i], b = points[i + 1];
    const alongM = Math.max(0, closestFraction(e.a, a, b) * dist[i] - stopLineBackM);

    const plan = j.plan || signalPlan(j);
    signals.push({
      segIndex: i, alongM, lat: j.lat, lon: j.lon, heads: j.heads,
      axis: approachAxis(bearingDeg(a, b)), plan,
      expectedWaitS: expectedWaitS(plan),
      liveSpeed: segBands[i] > 0,
    });
  }
  return signals.sort((x, y) => x.segIndex - y.segIndex || x.alongM - y.alongM);
}

/**
 * LTA's live speed on a road with lights is an AVERAGE that includes stopping at them.
 * The simulated car makes its own stops, so for each such light we take its average
 * wait back out of the pieces just before it (up to SETTINGS.signals.creditWithinM back),
 * never making a piece faster than its normal-traffic time.
 * On average, the simulated drive then takes as long as the plan says.
 */
function removeAverageLightDelay({ liveTimes, dur, dist, signals }) {
  const times = [...liveTimes];
  for (const s of signals) {
    if (!s.liveSpeed) continue;
    let credit = s.expectedWaitS, back = 0;
    for (let i = s.segIndex; i >= 0 && credit > 0 && back <= SETTINGS.signals.creditWithinM; i--) {
      const spare = times[i] - dur[i]; // how much slower than normal this piece is
      if (spare > 0) {
        const take = Math.min(spare, credit);
        times[i] -= take;
        credit -= take;
      }
      back += dist[i];
    }
  }
  return times;
}
