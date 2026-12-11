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

   In the future, a phone app connected to the car's OBU would do the same
   thing with the real GPS position and the OBU's real speed instead.
   ============================================================================ */

import { createMotion } from './motion.js';

const TICK_MS = 200;               // how often the dot moves
// When to ask the server again: after 3 minutes of SIMULATED driving, but at least
// every 60 s and at most every 5 s of REAL time (protects the free routing server at 120×).
const RECHECK_SIM_S = 180;
const RECHECK_MAX_REAL_MS = 60_000;
const RECHECK_MIN_REAL_MS = 5_000;

export function createDriveSimulator({ api, onMove, onRouteChanged, onArrive, onMessage, autoSwitch, offerSwitch }) {
  let d = null;         // the current drive, or null when not driving
  let speedup = 30;     // simulated seconds per real second (playback)
  let topSpeedKmh = 70; // the driver's top speed (the slider)

  /**
   * Swap in a new route that starts where the car was when we asked (clock `askedAt`,
   * speed `speedAtAsk`), then catch up to now, so the car keeps rolling instead of restarting.
   */
  function adopt(route, askedAt, speedAtAsk) {
    const now = d.motion.clock;
    const before = d.motion.stats;
    d.motion = createMotion(route, askedAt, { topSpeedKmh, speed: speedAtAsk });
    d.motion.advance(now - askedAt);
    d.carried = { stopsMade: d.carried.stopsMade + before.stopsMade, waitedS: d.carried.waitedS + before.waitedS };
    onRouteChanged(route, d.motion.segment);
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
    const askedAt = drive.motion.clock; // the car's clock when we asked
    const speedAtAsk = drive.motion.speed;
    try {
      const pos = drive.motion.position();
      const decision = await api.reroute(pos, drive.destination, drive.motion.routeAhead());
      if (d !== drive) return; // the drive was stopped while we waited

      if (decision.noWayThrough) {
        // Every way ahead is closed: keep the route; the car will stop in front of the closure.
        if (!drive.noWayThrough) onMessage('⛔ No way through: every route ahead runs into a closed road. The car will stop before the closure. Lift a ⛔ on the map to reopen a road.');
        drive.noWayThrough = true;
        adopt(decision.current, askedAt, speedAtAsk);
      } else if (decision.shouldSwitch) {
        drive.noWayThrough = false;
        const closedAhead = decision.current.summary.blocked;
        const doSwitch = () => {
          if (d !== drive) return;
          drive.switches++;
          adopt(decision.best, askedAt, speedAtAsk);
        };
        const message = closedAhead
          ? `the road ahead is closed, taking another way (${decision.reason})`
          : `saves ${Math.round(decision.savingS / 60)} min, ${decision.reason}`;
        // A closed road can't be "kept", so that switch always happens at once.
        if (autoSwitch() || closedAhead) { doSwitch(); onMessage(`↪ Rerouted: ${message}.`); }
        else offerSwitch(`Faster route found: ${message}.`, doSwitch);
      } else {
        drive.noWayThrough = false;
        // Same route, but with fresh live timings for the road ahead.
        adopt(decision.current, askedAt, speedAtAsk);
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
    start(route, destination) {
      stop();
      d = {
        motion: createMotion(route, Date.now() / 1000, { topSpeedKmh }), // clock starts at the real time; car starts standing still
        destination, elapsed: 0, switches: 0, busy: false, carried: { stopsMade: 0, waitedS: 0 },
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
