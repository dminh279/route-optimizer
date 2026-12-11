/* ============================================================================
   FILE: public/js/motion.js                LAYER: Screen (browser code), pure logic

   IN PLAIN ENGLISH
   How the pretend car moves along a route, second by second:
     - it drives each piece of road in that piece's driving time (from live traffic);
     - when it reaches a traffic light's stop line it looks at the (simulated)
       light: GREEN → drives straight through; RED or AMBER → stops and waits
       until the light turns green, then drives on.
   It keeps its own clock (seconds, like Date.now() / 1000) that runs at the
   simulation speed, so every light's countdown matches what the car sees.

   This file never touches the page or the map, so it can be tested on its own
   (see test/motion.test.js). drive.js uses it; main.js shows what it reports.
   ============================================================================ */

import { signalState } from '../../shared/signalTiming.js';

/**
 * Starts a car at the beginning of `route` (as sent by /api/routes or /api/reroute)
 * with its clock at `clock` seconds.
 */
export function createMotion(route, clock) {
  const { segTimes, dist, coords } = route;
  // Each light, plus WHEN within its piece the car reaches the stop line (stopT, seconds).
  const stops = (route.signals || []).map(s => ({
    ...s,
    stopT: dist[s.segIndex] > 0 ? segTimes[s.segIndex] * Math.min(1, s.alongM / dist[s.segIndex]) : 0,
  }));

  const m = {
    clock,
    seg: 0,          // which piece of road the car is on
    t: 0,            // seconds driven on that piece
    next: 0,         // index (in stops) of the next light not yet passed
    holdUntil: null, // while stopped at a red light: the clock time it turns green
    stopsMade: 0,
    waitedS: 0,
  };
  const atEnd = () => m.seg >= segTimes.length;

  /** Moves the car forward by `seconds` of simulated time. */
  function advance(seconds) {
    while (seconds > 1e-9 && !atEnd()) {
      // A) Waiting at a red light: time passes, the car does not move.
      if (m.holdUntil !== null) {
        const w = Math.min(seconds, m.holdUntil - m.clock);
        m.clock += w; m.waitedS += w; seconds -= w;
        if (m.clock >= m.holdUntil - 1e-6) { m.holdUntil = null; m.next++; } // green: go
        continue;
      }
      // B) Driving: go to the next stop line on this piece, or else to the end of the piece.
      const stop = stops[m.next];
      if (stop && (stop.segIndex < m.seg || (stop.segIndex === m.seg && stop.stopT < m.t - 1e-6))) { m.next++; continue; } // already behind us
      const stopHere = stop && stop.segIndex === m.seg ? stop : null;
      const target = stopHere ? stopHere.stopT : segTimes[m.seg];
      const step = Math.min(seconds, Math.max(0, target - m.t));
      m.t += step; m.clock += step; seconds -= step;
      if (m.t < target - 1e-9) continue;

      if (stopHere) {
        // C) At a stop line: look at the light.
        const light = signalState(stopHere.plan, stopHere.axis, m.clock);
        if (light.color === 'green') m.next++;
        else { m.holdUntil = m.clock + light.secondsToGreen; m.stopsMade++; }
      } else {
        m.seg++; m.t = 0; // next piece
      }
    }
  }

  /** Where the car is now, its speed, and whether it is waiting at a light. */
  function position() {
    if (atEnd()) { const [lon, lat] = coords[coords.length - 1]; return { lat, lon, speedKmh: 0, waiting: false }; }
    const T = segTimes[m.seg];
    const f = T > 0 ? Math.min(1, m.t / T) : 0;
    const [lon1, lat1] = coords[m.seg], [lon2, lat2] = coords[m.seg + 1];
    const waiting = m.holdUntil !== null;
    return {
      lat: lat1 + (lat2 - lat1) * f,
      lon: lon1 + (lon2 - lon1) * f,
      speedKmh: waiting || T <= 0 ? 0 : (dist[m.seg] / T) * 3.6,
      waiting,
    };
  }

  /** Metres from the car to light number k (k ≥ next). */
  function metresTo(k) {
    const s = stops[k];
    const T = segTimes[m.seg];
    const doneOnPiece = T > 0 ? (m.t / T) * dist[m.seg] : 0;
    if (s.segIndex === m.seg) return Math.max(0, s.alongM - doneOnPiece);
    let metres = dist[m.seg] - doneOnPiece;
    for (let i = m.seg + 1; i < s.segIndex; i++) metres += dist[i];
    return metres + s.alongM;
  }

  /** The light the car is stopped at, or the next one within lookaheadM: { light, state, distanceM, waiting } or null. */
  function currentLight(lookaheadM = 400) {
    if (atEnd() || m.next >= stops.length) return null;
    const light = stops[m.next];
    const waiting = m.holdUntil !== null;
    const distanceM = waiting ? 0 : metresTo(m.next);
    if (distanceM > lookaheadM) return null;
    return { light, state: signalState(light.plan, light.axis, m.clock), distanceM, waiting };
  }

  /** Every light still ahead, with its state right now: [{ light, state }]. */
  function lightsAhead() {
    return stops.slice(m.next).map(light => ({ light, state: signalState(light.plan, light.axis, m.clock) }));
  }

  /** Expected seconds to arrive: driving left + average waits at lights still ahead (+ the current red). */
  function secondsLeft() {
    if (atEnd()) return 0;
    let s = segTimes[m.seg] - m.t;
    for (let i = m.seg + 1; i < segTimes.length; i++) s += segTimes[i];
    for (let k = m.next; k < stops.length; k++) s += stops[k].expectedWaitS || 0;
    if (m.holdUntil !== null) s += m.holdUntil - m.clock - (stops[m.next]?.expectedWaitS || 0);
    return s;
  }

  /** The route still ahead, starting exactly at the car, in the server's route shape (for /api/reroute). */
  function routeAhead() {
    const pos = position(), i = m.seg, T = segTimes[i];
    const left = T > 0 ? Math.max(0, 1 - m.t / T) : 0;
    return {
      coords: [[pos.lon, pos.lat], ...coords.slice(i + 1)],
      dist: [dist[i] * left, ...dist.slice(i + 1)],
      dur: [route.dur[i] * left, ...route.dur.slice(i + 1)],
    };
  }

  /** The point on the route `metres` ahead of the car (or the destination if the route ends first). */
  function pointAhead(metres) {
    const T = segTimes[m.seg];
    let i = m.seg;
    let along = (T > 0 ? m.t / T : 0) * (dist[i] || 0) + metres; // metres from the start of piece i
    while (i < dist.length - 1 && along > dist[i]) { along -= dist[i]; i++; }
    if (i >= dist.length) { const [lon, lat] = coords[coords.length - 1]; return { lat, lon }; }
    const f = dist[i] > 0 ? Math.min(1, along / dist[i]) : 0;
    const [lon1, lat1] = coords[i], [lon2, lat2] = coords[i + 1];
    return { lat: lat1 + (lat2 - lat1) * f, lon: lon1 + (lon2 - lon1) * f };
  }

  return {
    advance, position, currentLight, lightsAhead, secondsLeft, routeAhead, pointAhead,
    atEnd,
    get clock() { return m.clock; },
    get segment() { return m.seg; },
    get stats() { return { stopsMade: m.stopsMade, waitedS: m.waitedS }; },
  };
}
