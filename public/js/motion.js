/* ============================================================================
   FILE: public/js/motion.js                LAYER: Screen (browser code), pure logic

   IN PLAIN ENGLISH
   How the pretend car moves, using simple real-world driving physics.
   Every 0.1 s of simulated time it decides how fast it MAY go, then speeds
   up or slows down towards that, never faster than a real car can:

     The speed it may go is the LOWEST of:
       - your top speed (the "Top speed" slider)
       - the live traffic speed on this stretch of road (in a reported jam:
         a crawl, so the car really crawls through it)
       - a safe speed for the next bend: the sharper the bend, the slower
         (tight junction turns ≈ 20 km/h; gentle curves barely matter).
         It brakes for the bend BEFORE it gets there.
       - zero at a red light's stop line, or in front of a closed road:
         it brakes smoothly so it stops exactly there.

     Speeding up: strongest from a standstill, gentler as it gets faster, so
       on a long straight the speed builds up progressively.
     Slowing down: comfortable braking, planned ahead. Harder braking only if
       something appears suddenly (e.g. a road closed right in front).

   Traffic lights: when a light ahead is red or amber, the car plans to stop at
   its line. If it turns green first, the car simply carries on. Once the car
   is too close to stop comfortably on a green light, it commits and drives
   through (like a real driver at an amber light).

   It keeps its own clock (seconds, like Date.now() / 1000) that runs at the
   playback speed, so every light's countdown matches what the car sees.

   Switching route mid-drive (continueOn, at the bottom): the car carries on
   from where it REALLY is, at the speed it is really doing, on the new route.
   If it is no longer on the new route (the answer came after it had already
   driven past the turn), the switch is refused, and drive.js asks again.
   This file never touches the page or the map, so it is tested on its own
   (test/signals.test.js, test/closures.test.js, test/physics.test.js).
   ============================================================================ */

import { signalState } from '../../shared/signalTiming.js';
import { toMetres, closestFraction } from '../../shared/geo.js';

// The car's abilities. Typical values for a normal car driven comfortably.
export const PHYSICS = {
  accelMax: 2.5,        // m/s² when pulling away (0 → 50 km/h in about 6–7 s)
  accelFadeAt: 50,      // m/s (180 km/h): acceleration fades towards this speed, so it builds up gradually
  brakeComfort: 2.5,    // m/s² planned braking for bends, lights and closures
  brakeMax: 6,          // m/s² hard braking, only if something appears suddenly
  lateralMax: 3,        // m/s² sideways force allowed in a bend (~0.3 g): sets the safe bend speed
  minBendSpeed: 2.8,    // m/s (10 km/h): even U-turns are taken at least this fast
  turnSpreadM: 40,      // a corner's turn happens within at most this many metres (a 90° junction turn ≈ 30 km/h)
  stopGapM: 1,          // stop this far before a stop line / closure
  behindM: 3,           // a light/closure more than this far behind the car is ignored (e.g. after a reroute)
  onRouteWithinM: 25,   // when switching route, the car must be within this distance of the new route
  stepS: 0.1,           // physics step, in seconds of simulated time
};

/** Safe speed (m/s) for turning `angle` radians over `lengthM` metres: v = √(lateral grip × radius). */
export function bendSpeed(angle, lengthM) {
  if (angle < 0.05) return Infinity;            // under ~3°: practically straight
  const radius = Math.max(lengthM, 1) / angle;  // the bend's radius if the turn is spread over lengthM
  return Math.max(PHYSICS.minBendSpeed, Math.sqrt(PHYSICS.lateralMax * radius));
}

/**
 * Starts a car on `route` (as sent by /api/routes or /api/reroute) with its clock at `clock`
 * seconds. options: { topSpeedKmh, speed (m/s, the car's current speed, e.g. after a reroute),
 * startAtM (metres along the route where the car is; default the start) }.
 */
export function createMotion(route, clock, { topSpeedKmh = 70, speed = 0, startAtM = 0 } = {}) {
  const { segTimes, dist, coords } = route;
  const n = dist.length;

  // --- Distances along the route: cum[i] = metres from the start to the start of piece i.
  const cum = [0];
  for (let i = 0; i < n; i++) cum.push(cum[i] + dist[i]);
  const total = cum[n];

  // --- Traffic speed of each piece (m/s), from the live driving time the server gave us.
  const trafficSpeed = dist.map((d, i) => (segTimes[i] > 0 ? d / segTimes[i] : Infinity));
  // --- Which pieces are in a reported jam (the server made them crawl): only used to say WHY the car is slow.
  const inJam = dist.map((d, i) => (route.jams || []).some(j => cum[i] < j.toM && cum[i + 1] > j.fromM));
  const trafficWhy = i => (inJam[i] ? 'crawling in a jam' : 'traffic');

  // --- How sharply the road turns at each corner point (radians), and over how long.
  const xy = coords.map(([lon, lat]) => toMetres(lat, lon));
  const heading = [];
  for (let i = 0; i < n; i++) {
    const dx = xy[i + 1][0] - xy[i][0], dy = xy[i + 1][1] - xy[i][1];
    heading.push(dist[i] > 0.5 ? Math.atan2(dx, dy) : heading[i - 1] ?? 0);
  }
  const turn = new Array(n + 1).fill(0); // turn[i] = turn at the point between piece i-1 and piece i
  for (let i = 1; i < n; i++) {
    let a = Math.abs(heading[i] - heading[i - 1]);
    if (a > Math.PI) a = 2 * Math.PI - a;
    turn[i] = a;
  }

  // --- Stop lines (lights) and the first closure, as distances along the route.
  const stops = (route.signals || []).map(s => ({ ...s, at: cum[s.segIndex] + Math.min(s.alongM, dist[s.segIndex] || 0) }));
  const b = (route.barriers || [])[0];
  const barrier = b ? { ...b, at: cum[b.segIndex] + Math.min(b.alongM, dist[b.segIndex] || 0) } : null;

  const startS = Math.min(Math.max(0, startAtM), total);
  let startSeg = 0;
  while (startSeg < n - 1 && startS >= cum[startSeg + 1]) startSeg++;
  // The next light: the first stop line ahead of the car. A car standing still keeps a line
  // it is standing at (up to 1.5 m past it, from rounding), so it keeps waiting for green.
  const lineSlack = speed > 0.1 ? 0.01 : 1.5;
  const firstAhead = stops.findIndex(st => st.at - PHYSICS.stopGapM >= startS - lineSlack);
  const m = {
    clock,
    s: startS,         // metres along this route
    v: Math.max(0, speed), // speed, m/s
    seg: startSeg,     // which piece the car is on
    next: firstAhead < 0 ? stops.length : firstAhead, // index (in stops) of the next light not yet passed
    committed: false,  // too close to stop at the next (green/amber) light: drive through
    stoppedAtLight: false,
    atBarrier: false,
    reason: 'starting',
    stopsMade: 0,
    waitedS: 0,
    top: topSpeedKmh / 3.6,
  };

  // --- The "speed plan" at each corner point: the most the car may be doing when it gets there,
  // so it can still slow down in time for every bend further on (worked out backwards from the end).
  let cornerLimit, cornerWhy;
  function planCorners() {
    cornerLimit = new Array(n + 1);
    cornerWhy = new Array(n + 1);
    for (let i = 0; i <= n; i++) {
      const lenAround = Math.min(((dist[i - 1] || 0) + (dist[i] || 0)) / 2, PHYSICS.turnSpreadM);
      const bend = i > 0 && i < n ? bendSpeed(turn[i], lenAround) : Infinity;
      const traffic = Math.min(trafficSpeed[i - 1] ?? Infinity, trafficSpeed[i] ?? Infinity);
      const trafficReason = inJam[i] || inJam[i - 1] ? 'slowing for a jam ahead' : 'traffic';
      const options = [[m.top, 'top speed'], [bend, 'slowing for a bend'], [traffic, trafficReason]];
      if (i === n) options.push([0, 'arriving']);
      [cornerLimit[i], cornerWhy[i]] = options.reduce((lo, o) => (o[0] < lo[0] ? o : lo));
    }
    for (let i = n - 1; i >= 0; i--) {
      const reachable = Math.sqrt(cornerLimit[i + 1] ** 2 + 2 * PHYSICS.brakeComfort * dist[i]);
      if (reachable < cornerLimit[i]) { cornerLimit[i] = reachable; cornerWhy[i] = cornerWhy[i + 1]; }
    }
  }
  planCorners();

  const atEnd = () => m.s >= total - 0.01;
  const brakingDistance = v => (v * v) / (2 * PHYSICS.brakeComfort);
  const speedToStopIn = metres => Math.sqrt(2 * PHYSICS.brakeComfort * Math.max(0, metres));

  const barrierAheadOfCar = () => barrier && barrier.at - PHYSICS.stopGapM - m.s > -PHYSICS.behindM;

  /** The speed the car may go right now, and why (the lowest limit wins). */
  function allowedSpeed() {
    const i = m.seg, intoPiece = m.s - cum[i];
    // Lights clearly behind us (e.g. the route was just replaced) don't count.
    while (stops[m.next] && stops[m.next].at - PHYSICS.stopGapM - m.s < -PHYSICS.behindM) { m.next++; m.committed = false; m.stoppedAtLight = false; }
    const limits = [
      [m.top, 'top speed'],
      [trafficSpeed[i], trafficWhy(i)],
      // what still lets us slow down in time for the next corner (and everything after it)
      [Math.sqrt(cornerLimit[i + 1] ** 2 + 2 * PHYSICS.brakeComfort * Math.max(0, dist[i] - intoPiece)), cornerWhy[i + 1]],
    ];
    if (barrierAheadOfCar()) limits.push([speedToStopIn(barrier.at - PHYSICS.stopGapM - m.s), 'braking: road closed ahead']);
    const light = stops[m.next];
    if (light && !m.committed) {
      const gap = light.at - PHYSICS.stopGapM - m.s;
      const state = signalState(light.plan, light.axis, m.clock);
      if (state.color === 'green') {
        // Close enough that stopping would be uncomfortable: commit to driving through.
        if (gap <= brakingDistance(m.v) + 2) m.committed = true;
      } else if (gap < brakingDistance(m.v) * 0.5 && m.v > 3) {
        m.committed = true; // amber/red caught us far too close to stop safely: go through (rare)
      } else {
        limits.push([speedToStopIn(gap), state.color === 'red' ? 'braking for a red light' : 'braking for an amber light']);
      }
    }
    return limits.reduce((lo, l) => (l[0] < lo[0] ? l : lo));
  }

  /** One physics step of dt seconds. */
  function step(dt) {
    const [allowed, why] = allowedSpeed();
    const accel = PHYSICS.accelMax * Math.max(0.1, 1 - m.v / PHYSICS.accelFadeAt);
    if (m.v < allowed) { m.v = Math.min(allowed, m.v + accel * dt); m.reason = allowed - m.v > 0.3 ? 'speeding up' : why; }
    else { m.v = Math.max(allowed, m.v - PHYSICS.brakeMax * dt); m.reason = why; }

    // Never roll past a place we must stop at.
    let limitS = total;
    if (barrierAheadOfCar()) limitS = Math.min(limitS, barrier.at - PHYSICS.stopGapM);
    const light = stops[m.next];
    if (light && !m.committed) limitS = Math.min(limitS, light.at - PHYSICS.stopGapM);
    const before = m.s;
    m.s = Math.min(m.s + m.v * dt, Math.max(limitS, before));
    if (m.s >= limitS - 0.05 && limitS < total) m.v = 0; // reached a place we must stop at
    m.clock += dt;

    // Stopped at a red light / a closure?
    m.atBarrier = Boolean(barrierAheadOfCar() && m.v === 0 && m.s >= barrier.at - PHYSICS.stopGapM - 0.1);
    const atLightLine = light && !m.committed && m.v === 0 && m.s >= light.at - PHYSICS.stopGapM - 0.1;
    if (atLightLine) {
      if (!m.stoppedAtLight) { m.stopsMade++; m.stoppedAtLight = true; }
      m.waitedS += dt;
      m.reason = 'stopped at a red light';
    }
    if (m.atBarrier) m.reason = 'stopped: road closed ahead';

    // Passed the light's line? Then the next light becomes the one to watch.
    while (stops[m.next] && m.s >= stops[m.next].at - PHYSICS.stopGapM + 0.01 && (m.committed || m.v > 0)) {
      m.next++; m.committed = false; m.stoppedAtLight = false;
    }
    while (m.seg < n - 1 && m.s >= cum[m.seg + 1]) m.seg++;
  }

  /** Moves the car forward by `seconds` of simulated time. */
  function advance(seconds) {
    while (seconds > 1e-9 && !atEnd()) {
      const dt = Math.min(PHYSICS.stepS, seconds);
      step(dt);
      seconds -= dt;
    }
    if (atEnd()) { m.s = total; m.v = 0; m.clock += seconds > 0 ? seconds : 0; }
  }

  /** The point `metres` along the route as { lat, lon }. */
  function pointAt(metres) {
    const target = Math.min(Math.max(metres, 0), total);
    let i = Math.min(m.seg, n - 1);
    while (i > 0 && cum[i] > target) i--;
    while (i < n - 1 && cum[i + 1] < target) i++;
    const f = dist[i] > 0 ? (target - cum[i]) / dist[i] : 0;
    const [lon1, lat1] = coords[i], [lon2, lat2] = coords[i + 1];
    return { lat: lat1 + (lat2 - lat1) * f, lon: lon1 + (lon2 - lon1) * f };
  }

  /** Where the car is, how fast, why that speed, and whether it is stopped at a light/closure. */
  function position() {
    const p = pointAt(m.s);
    const waiting = m.v === 0 && !atEnd() && (m.atBarrier || m.stoppedAtLight);
    return { ...p, speedKmh: m.v * 3.6, reason: m.reason, waiting, blocked: m.atBarrier };
  }

  /** The closed road ahead on this route: { label, distanceM, reportId } or null. */
  function barrierAhead() {
    if (!barrierAheadOfCar() || atEnd()) return null;
    return { label: barrier.label, reportId: barrier.reportId, distanceM: Math.max(0, barrier.at - PHYSICS.stopGapM - m.s) };
  }

  /** The light the car is stopped at, or the next one within lookaheadM: { light, state, distanceM, waiting } or null. */
  function currentLight(lookaheadM = 400) {
    if (atEnd() || m.atBarrier || m.next >= stops.length) return null;
    const light = stops[m.next];
    const distanceM = Math.max(0, light.at - PHYSICS.stopGapM - m.s);
    if (distanceM > lookaheadM) return null;
    return { light, state: signalState(light.plan, light.axis, m.clock), distanceM, waiting: m.stoppedAtLight && m.v === 0 };
  }

  /** Every light still ahead, with its state right now: [{ light, state }]. */
  function lightsAhead() {
    return stops.slice(m.next).map(light => ({ light, state: signalState(light.plan, light.axis, m.clock) }));
  }

  /** Rough seconds to arrive: the rest of the road at the speed it allows, plus average waits at lights ahead. */
  function secondsLeft() {
    if (atEnd()) return 0;
    if (barrierAheadOfCar()) return Infinity; // a closed road ahead: can't say until a way around is found
    let t = 0;
    for (let i = m.seg; i < n; i++) {
      const metres = i === m.seg ? cum[i + 1] - m.s : dist[i];
      t += metres / Math.max(1.5, Math.min(m.top, trafficSpeed[i], Math.max(cornerLimit[i], cornerLimit[i + 1], 1.5)));
    }
    for (let k = m.next; k < stops.length; k++) t += stops[k].expectedWaitS || 0;
    return t;
  }

  /** The route still ahead, starting exactly at the car, in the server's route shape (for /api/reroute). */
  function routeAhead() {
    const i = m.seg, p = pointAt(m.s);
    const left = dist[i] > 0 ? Math.max(0, (cum[i + 1] - m.s) / dist[i]) : 0;
    return {
      coords: [[p.lon, p.lat], ...coords.slice(i + 1)],
      dist: [dist[i] * left, ...dist.slice(i + 1)],
      dur: [route.dur[i] * left, ...route.dur.slice(i + 1)],
    };
  }

  /** The point on the route `metres` ahead of the car (or the destination if the route ends first). */
  const pointAhead = metres => pointAt(m.s + metres);

  /** Change the top speed (the slider); the speed plan for bends is worked out again. */
  function setTopSpeed(kmh) { m.top = Math.max(5, kmh) / 3.6; planCorners(); }

  return {
    advance, position, currentLight, lightsAhead, secondsLeft, routeAhead, pointAhead, barrierAhead, setTopSpeed,
    atEnd,
    get clock() { return m.clock; },
    get segment() { return m.seg; },
    get speed() { return m.v; },
    get travelled() { return m.s - startS; }, // metres driven on this route so far
    get stats() { return { stopsMade: m.stopsMade, waitedS: m.waitedS }; },
  };
}

/**
 * Where `point` ({ lat, lon }) is on `route`, looking only at the first `withinM` metres:
 * { alongM, offM } = metres along the route, and how far the point is from it. null if the route is empty.
 */
export function locateOnRoute(route, point, withinM = Infinity) {
  const { coords, dist } = route;
  const p = toMetres(point.lat, point.lon);
  let best = null, cum = 0;
  for (let i = 0; i < dist.length && cum <= withinM; i++) {
    const a = toMetres(coords[i][1], coords[i][0]), b = toMetres(coords[i + 1][1], coords[i + 1][0]);
    const t = closestFraction(p, a, b);
    const offM = Math.hypot(p[0] - (a[0] + t * (b[0] - a[0])), p[1] - (a[1] + t * (b[1] - a[1])));
    if (!best || offM < best.offM) best = { alongM: cum + t * dist[i], offM };
    cum += dist[i];
  }
  return best;
}

/**
 * Switching route mid-drive. `car` is the current motion; `route` is the new route, which
 * starts where the car was when it asked (it has driven about `drivenSinceAskM` metres since).
 * Returns a motion that carries on from where the car REALLY is now, at its current speed
 * and clock (nothing is replayed), or null if the car is not on the new route any more
 * (it already drove past the place where the new route turns off).
 */
export function continueOn(route, car, { drivenSinceAskM = 0, topSpeedKmh = 70 } = {}) {
  const here = locateOnRoute(route, car.position(), drivenSinceAskM + 100);
  if (!here || here.offM > PHYSICS.onRouteWithinM) return null;
  return createMotion(route, car.clock, { topSpeedKmh, speed: car.speed, startAtM: here.alongM });
}
