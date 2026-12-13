/* ============================================================================
   FILE: public/js/drive.js                 LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   A pretend drive, so you can watch live rerouting without being in a car.

   - motion.js moves the car with simple driving physics: it speeds up
     gradually, slows down for bends, keeps to the live traffic speed and
     your top speed, and brakes to stop at red lights and closed roads.
   - Two different speeds can be changed at any time:
       PLAYBACK (1× = real time … 120×): how fast the simulation runs. The
         car's clock, and so every light's countdown, runs at that speed.
       TOP SPEED (the slider): the fastest the driver is willing to go.
   - Every few minutes of driving (or right away when traffic changes) it
     sends the car's position and the road still ahead to the server
     (/api/reroute), and the server decides whether another route is faster.
     If yes: with "Auto-reroute" ticked it switches at once; otherwise it asks.
     It also sends the "traffic version" it last looked with: if nothing has
     changed since, the server only re-times the road ahead and does not ask
     the routing engine again (no wasted requests while traffic stays the same).
     Exception: right after the car takes a NEW route (a switch, or a drive
     that starts on a detour), the next few rechecks look again anyway. A
     detour is forced through a point beside the problem; once the car is
     past the problem, a fresh look often finds a straighter road.
   - The car keeps driving while the server thinks (at 120× playback, 2 s of
     waiting is 4 simulated minutes). A new route therefore takes over from
     where the car REALLY is when the answer arrives. If the car has already
     passed the turn the new route takes, that answer is too late: it is
     dropped and the server is asked again from the car's real position.

   In the future, a phone app connected to the car's OBU would do the same
   thing with the real GPS position and the OBU's real speed instead.
   ============================================================================ */

import { createMotion, continueOn } from './motion.js';

const TICK_MS = 200;               // how often the dot moves
// When to ask the server again: after 3 minutes of SIMULATED driving, but at least
// every 60 s and at most every 5 s of REAL time (protects the free routing server at 120×).
const RECHECK_SIM_S = 180;
const RECHECK_MAX_REAL_MS = 60_000;
const RECHECK_MIN_REAL_MS = 5_000;
// After the car takes a new route, this many rechecks look for better routes even if traffic has
// not changed. Measured (8 trips, an accident reported ahead, same frozen traffic for all):
//   - looking only when traffic changed:      8 searches, 32 routing requests, 2 trips 3–5 min slower
//   - looking at every recheck (as before):  94 searches, 122 requests
//   - this rule (3 more looks after a switch): 26 searches, 52 requests, as fast as looking every time
// Both extra wins came 1–2 rechecks after switching onto a detour. With quiet traffic, looking at
// every recheck found nothing better in 83 rechecks, so otherwise we still don't look.
const LOOKS_AFTER_NEW_ROUTE = 3;

export function createDriveSimulator({ api, onMove, onRouteChanged, onArrive, onMessage, autoSwitch, offerSwitch }) {
  let d = null;         // the current drive, or null when not driving
  let speedup = 30;     // simulated seconds per real second (playback)
  let topSpeedKmh = 70; // the driver's top speed (the slider)

  /** Metres driven since the drive started (over every route it has used). */
  const odometer = () => d.drivenBefore + d.motion.travelled;

  /**
   * Swap in a new route (which starts where the car was when it asked, `odoAtAsk` on the
   * odometer). The car carries on from where it really is now. Returns false (and changes
   * nothing) if the car is not on the new route any more.
   */
  function adopt(route, odoAtAsk) {
    const old = d.motion;
    const next = continueOn(route, old, { drivenSinceAskM: odometer() - odoAtAsk, topSpeedKmh });
    if (!next) return false;
    const before = old.stats; // stops so far on the old route (not replayed, so not counted twice)
    d.carried = { stopsMade: d.carried.stopsMade + before.stopsMade, waitedS: d.carried.waitedS + before.waitedS };
    d.drivenBefore += old.travelled;
    d.motion = next;
    onRouteChanged(route, next.segment);
    return true;
  }

  function tick() {
    const now = performance.now();
    const dt = ((now - d.lastTick) / 1000) * speedup;
    d.lastTick = now;
    d.elapsed += dt;
    d.motion.advance(dt);

    if (d.motion.atEnd()) {
      const s = d.motion.stats;
      const summary = { elapsedS: d.elapsed, switches: d.switches, stopsMade: d.carried.stopsMade + s.stopsMade, waitedS: d.carried.waitedS + s.waitedS };
      stop();
      return onArrive(summary);
    }
    onMove(d.motion.position(), {
      elapsedS: d.elapsed, leftS: d.motion.secondsLeft(), speedup,
      light: d.motion.currentLight(), lightsAhead: d.motion.lightsAhead(),
      barrier: d.motion.barrierAhead(), noWayThrough: d.noWayThrough,
    });

    const realSince = Date.now() - d.lastCheckReal, simSince = d.elapsed - d.lastCheckSim;
    if (realSince > RECHECK_MIN_REAL_MS && (simSince > RECHECK_SIM_S || realSince > RECHECK_MAX_REAL_MS)) recheck();
  }

  // --- Asking the server "is there a faster way now?" -----------------------------
  async function recheck() {
    if (!d || d.motion.atEnd()) return;
    if (d.busy) { d.checkAgain = true; return; } // one is running: check once more when it finishes
    d.busy = true;
    d.lastCheckReal = Date.now();
    d.lastCheckSim = d.elapsed;
    const drive = d;
    const odoAtAsk = odometer(); // where the car was when we asked
    try {
      const pos = drive.motion.position();
      // null = "look for routes even if traffic has not changed" (just after taking a new route).
      const lookAnyway = drive.looksLeft > 0;
      if (lookAnyway) drive.looksLeft--;
      const decision = await api.reroute(pos, drive.destination, drive.motion.routeAhead(), lookAnyway ? null : drive.trafficVersion);
      if (d !== drive) return; // the drive was stopped while we waited
      drive.trafficVersion = decision.trafficVersion;

      if (decision.noWayThrough) {
        // Every way ahead we found is closed: keep the route; the car will stop in front of the closure.
        if (!drive.noWayThrough) {
          onMessage(`⛔ No open route found: every route we tried runs into a closed road${decision.searchIncomplete ? ' (some of the search could not be done, it will be tried again)' : ''}. `
            + 'The car will stop before the closure. Lift a ⛔ on the map to reopen a road.');
        }
        drive.noWayThrough = true;
        adopt(decision.current, odoAtAsk);
      } else if (decision.shouldSwitch) {
        drive.noWayThrough = false;
        // First take the current route's fresh timings (e.g. a new jam ahead), so that if you
        // press "Keep", or wait before answering, the car already drives with them.
        adopt(decision.current, odoAtAsk);
        const closedAhead = decision.current.summary.blocked;
        const doSwitch = () => {
          if (d !== drive) return;
          if (!adopt(decision.best, odoAtAsk)) {
            // The car has already driven past where that route turns off: look again from here.
            onMessage('↪ That route turned off behind the car. Looking again from here…');
            drive.trafficVersion = null; // force a fresh look, even if traffic has not changed
            recheck();
            return;
          }
          drive.switches++;
          drive.looksLeft = LOOKS_AFTER_NEW_ROUTE;
        };
        const message = closedAhead
          ? `the road ahead is closed, taking another way (${decision.reason})`
          : `saves ${Math.round(decision.savingS / 60)} min, ${decision.reason}`;
        // A closed road can't be "kept", so that switch always happens at once.
        if (autoSwitch() || closedAhead) { onMessage(`↪ Rerouted: ${message}.`); doSwitch(); }
        else offerSwitch(`Faster route found: ${message}.`, doSwitch);
      } else {
        drive.noWayThrough = false;
        // Same route, but with fresh live timings for the road ahead.
        adopt(decision.current, odoAtAsk);
      }
    } catch (e) {
      onMessage(`Could not recheck traffic: ${e.message}`);
    } finally {
      drive.busy = false;
      if (drive.checkAgain && d === drive) { drive.checkAgain = false; recheck(); }
    }
  }

  // --- Start / stop / speed ---------------------------------------------------------
  function stop() {
    if (!d) return;
    clearInterval(d.timer);
    d = null;
  }

  return {
    /** trafficVersion: the traffic picture `route` was planned with (from /api/routes), or null. */
    start(route, destination, trafficVersion = null) {
      stop();
      d = {
        motion: createMotion(route, Date.now() / 1000, { topSpeedKmh }), // clock starts at the real time; car starts standing still
        destination, trafficVersion, elapsed: 0, switches: 0, busy: false, carried: { stopsMade: 0, waitedS: 0 }, drivenBefore: 0,
        looksLeft: route.detour ? LOOKS_AFTER_NEW_ROUTE : 0, // a planned detour is a new route too
        lastCheckReal: Date.now(), lastCheckSim: 0, lastTick: performance.now(), timer: null,
      };
      d.timer = setInterval(tick, TICK_MS);
      onRouteChanged(route, 0);
    },
    stop,
    isDriving: () => Boolean(d),
    /** The clock the traffic lights follow: the car's clock while driving, otherwise real time. */
    clock: () => (d ? d.motion.clock : Date.now() / 1000),
    /** The point on the current route `metres` ahead of the car (null when not driving). */
    pointAhead: metres => (d ? d.motion.pointAhead(metres) : null),
    /** Change the playback speed (works while driving). */
    setSpeedup(n) { speedup = Math.max(1, Number(n) || 1); },
    /** Change the driver's top speed in km/h (works while driving: the car eases to the new speed). */
    setTopSpeed(kmh) { topSpeedKmh = Math.max(5, Number(kmh) || 70); if (d) d.motion.setTopSpeed(topSpeedKmh); },
    /** Check right away (e.g. after new traffic data or a new report). */
    recheckNow: () => { if (d) recheck(); },
  };
}
