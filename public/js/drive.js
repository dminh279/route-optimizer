/* ============================================================================
   FILE: public/js/drive.js                 LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   A pretend drive, so you can watch live rerouting without being in a car.

   - A dot moves along the chosen route, 30x faster than real time, using the
     live time of each piece of road (slow roads take longer).
   - About every 15 seconds (or right away when traffic changes) it sends the
     car's position and the part of the route still ahead to the server
     (/api/reroute), and the server decides whether another route is faster.
   - If yes: with "Auto-reroute" ticked it switches at once; otherwise it asks.

   In the future, a phone app connected to the car's OBU would do the same
   thing with the real GPS position instead of this pretend one.
   ============================================================================ */

const SPEEDUP = 30;           // simulated seconds per real second
const TICK_MS = 200;          // how often the dot moves
const RECHECK_EVERY_MS = 15_000;

export function createDriveSimulator({ api, onMove, onRouteChanged, onArrive, onMessage, autoSwitch, offerSwitch }) {
  let d = null; // the current drive, or null when not driving

  // --- Moving along the route ---------------------------------------------------
  // d.seg = which piece of road we are on; d.t = seconds spent on that piece so far.
  function advance(seconds) {
    d.t += seconds;
    while (d.seg < d.route.segTimes.length && d.t >= d.route.segTimes[d.seg]) {
      d.t -= d.route.segTimes[d.seg];
      d.seg++;
    }
  }

  function position() {
    const r = d.route;
    if (d.seg >= r.segTimes.length) { const [lon, lat] = r.coords[r.coords.length - 1]; return { lat, lon }; } // at the end
    const total = r.segTimes[d.seg];
    const f = total ? Math.min(1, d.t / total) : 0; // how far along this piece (0–1)
    const [lon1, lat1] = r.coords[d.seg], [lon2, lat2] = r.coords[d.seg + 1];
    return { lat: lat1 + (lat2 - lat1) * f, lon: lon1 + (lon2 - lon1) * f };
  }

  function secondsLeft() {
    let s = -d.t;
    for (let i = d.seg; i < d.route.segTimes.length; i++) s += d.route.segTimes[i];
    return s;
  }

  /** The part of the route still ahead, starting exactly at the car, in the server's route shape. */
  function routeAhead(pos) {
    const r = d.route, i = d.seg;
    const total = r.segTimes[i];
    const leftOfPiece = total ? Math.max(0, 1 - d.t / total) : 0;
    return {
      coords: [[pos.lon, pos.lat], ...r.coords.slice(i + 1)],
      dist: [r.dist[i] * leftOfPiece, ...r.dist.slice(i + 1)],
      dur: [r.dur[i] * leftOfPiece, ...r.dur.slice(i + 1)],
    };
  }

  /** Swap in a new route that starts where the car was `lagSeconds` ago, then catch up. */
  function adopt(route, lagSeconds) {
    d.route = route;
    d.seg = 0;
    d.t = 0;
    advance(Math.max(0, lagSeconds));
    onRouteChanged(route, d.seg);
  }

  function tick() {
    const now = performance.now();
    const dt = ((now - d.lastTick) / 1000) * SPEEDUP;
    d.lastTick = now;
    d.elapsed += dt;
    advance(dt);

    if (d.seg >= d.route.segTimes.length) {
      const summary = { elapsedS: d.elapsed, switches: d.switches };
      stop();
      return onArrive(summary);
    }
    const pos = position();
    onMove(pos, { elapsedS: d.elapsed, leftS: secondsLeft(), speedup: SPEEDUP });
    if (Date.now() - d.lastCheck > RECHECK_EVERY_MS) recheck();
  }

  // --- Asking the server "is there a faster way now?" -----------------------------
  async function recheck() {
    if (!d || d.busy || d.seg >= d.route.segTimes.length) return;
    d.busy = true;
    d.lastCheck = Date.now();
    const drive = d;
    const askedAt = drive.elapsed; // simulated time when we asked
    try {
      const pos = position();
      const decision = await api.reroute(pos, drive.destination, routeAhead(pos));
      if (d !== drive) return; // the drive was stopped while we waited

      if (decision.shouldSwitch) {
        const doSwitch = () => {
          if (d !== drive) return;
          drive.switches++;
          adopt(decision.best, drive.elapsed - askedAt);
        };
        const message = `saves ${Math.round(decision.savingS / 60)} min, ${decision.reason}`;
        if (autoSwitch()) { doSwitch(); onMessage(`↪ Rerouted: ${message}.`); }
        else offerSwitch(`Faster route found: ${message}.`, doSwitch);
      } else {
        // Same route, but with fresh live timings for the road ahead.
        adopt(decision.current, drive.elapsed - askedAt);
      }
    } catch (e) {
      onMessage(`Could not recheck traffic: ${e.message}`);
    } finally {
      drive.busy = false;
    }
  }

  // --- Start / stop ---------------------------------------------------------------
  function stop() {
    if (!d) return;
    clearInterval(d.timer);
    d = null;
  }

  return {
    start(route, destination) {
      stop();
      d = { route, destination, seg: 0, t: 0, elapsed: 0, switches: 0, busy: false,
        lastCheck: Date.now(), lastTick: performance.now(), timer: null };
      d.timer = setInterval(tick, TICK_MS);
      onRouteChanged(route, 0);
    },
    stop,
    isDriving: () => Boolean(d),
    /** Check right away (e.g. after new traffic data or a new report). */
    recheckNow: () => { if (d) recheck(); },
  };
}
