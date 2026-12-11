/* ============================================================================
   FILE: public/js/drive.js                 LAYER: Screen (browser code)

   IN PLAIN ENGLISH
   A pretend drive, so you can watch live rerouting without being in a car.

   - A dot moves along the chosen route using the live time of each piece of
     road: slow roads take longer, and at traffic lights (where the server
     added an expected wait) the dot STOPS for that wait, then drives on.
   - The playback speed can be changed at any time (1× = real time … 120×).
   - Every few minutes of driving (or right away when traffic changes) it
     sends the car's position and the road still ahead to the server
     (/api/reroute), and the server decides whether another route is faster.
     If yes: with "Auto-reroute" ticked it switches at once; otherwise it asks.

   In the future, a phone app connected to the car's OBU would do the same
   thing with the real GPS position and the OBU's real speed instead.
   ============================================================================ */

const TICK_MS = 200;               // how often the dot moves
// When to ask the server again: after 3 minutes of SIMULATED driving, but at least
// every 60 s and at most every 5 s of REAL time (protects the free routing server at 120×).
const RECHECK_SIM_S = 180;
const RECHECK_MAX_REAL_MS = 60_000;
const RECHECK_MIN_REAL_MS = 5_000;

export function createDriveSimulator({ api, onMove, onRouteChanged, onArrive, onMessage, autoSwitch, offerSwitch }) {
  let d = null;       // the current drive, or null when not driving
  let speedup = 30;   // simulated seconds per real second

  // --- Moving along the route ---------------------------------------------------
  // d.seg = which piece of road we are on; d.t = seconds spent on that piece so far.
  // A piece's time = (wait at a traffic light, if any) + (time to drive it).
  function advance(seconds) {
    d.t += seconds;
    while (d.seg < d.route.segTimes.length && d.t >= d.route.segTimes[d.seg]) {
      d.t -= d.route.segTimes[d.seg];
      d.seg++;
    }
  }

  const waitOf = i => d.route.segWaits?.[i] || 0;
  const atEnd = () => d.seg >= d.route.segTimes.length;

  /** Where the car is, whether it is waiting at a light, and its speed (km/h). */
  function state() {
    const r = d.route;
    if (atEnd()) { const [lon, lat] = r.coords[r.coords.length - 1]; return { lat, lon, waiting: false, speedKmh: 0 }; }
    const wait = waitOf(d.seg);
    const driveS = r.segTimes[d.seg] - wait;
    const waiting = d.t < wait;
    const f = waiting || driveS <= 0 ? 0 : Math.min(1, (d.t - wait) / driveS); // how far along this piece (0–1)
    const [lon1, lat1] = r.coords[d.seg], [lon2, lat2] = r.coords[d.seg + 1];
    return {
      lat: lat1 + (lat2 - lat1) * f,
      lon: lon1 + (lon2 - lon1) * f,
      waiting,
      speedKmh: waiting || driveS <= 0 ? 0 : (r.dist[d.seg] / driveS) * 3.6,
    };
  }

  function secondsLeft() {
    let s = -d.t;
    for (let i = d.seg; i < d.route.segTimes.length; i++) s += d.route.segTimes[i];
    return s;
  }

  /** The part of the route still ahead, starting exactly at the car, in the server's route shape. */
  function routeAhead(pos) {
    const r = d.route, i = d.seg;
    const wait = waitOf(i), driveS = r.segTimes[i] - wait;
    const leftOfPiece = driveS > 0 ? Math.max(0, Math.min(1, 1 - (d.t - wait) / driveS)) : 0;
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
    const dt = ((now - d.lastTick) / 1000) * speedup;
    d.lastTick = now;
    d.elapsed += dt;
    advance(dt);

    if (atEnd()) {
      const summary = { elapsedS: d.elapsed, switches: d.switches };
      stop();
      return onArrive(summary);
    }
    const s = state();
    onMove(s, { elapsedS: d.elapsed, leftS: secondsLeft(), speedup });

    const realSince = Date.now() - d.lastCheckReal, simSince = d.elapsed - d.lastCheckSim;
    if (realSince > RECHECK_MIN_REAL_MS && (simSince > RECHECK_SIM_S || realSince > RECHECK_MAX_REAL_MS)) recheck();
  }

  // --- Asking the server "is there a faster way now?" -----------------------------
  async function recheck() {
    if (!d || d.busy || atEnd()) return;
    d.busy = true;
    d.lastCheckReal = Date.now();
    d.lastCheckSim = d.elapsed;
    const drive = d;
    const askedAt = drive.elapsed; // simulated time when we asked
    try {
      const pos = state();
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

  // --- Start / stop / speed ---------------------------------------------------------
  function stop() {
    if (!d) return;
    clearInterval(d.timer);
    d = null;
  }

  return {
    start(route, destination) {
      stop();
      d = { route, destination, seg: 0, t: 0, elapsed: 0, switches: 0, busy: false,
        lastCheckReal: Date.now(), lastCheckSim: 0, lastTick: performance.now(), timer: null };
      d.timer = setInterval(tick, TICK_MS);
      onRouteChanged(route, 0);
    },
    stop,
    isDriving: () => Boolean(d),
    /** Change the playback speed (works while driving). */
    setSpeedup(n) { speedup = Math.max(1, Number(n) || 1); },
    /** Check right away (e.g. after new traffic data or a new report). */
    recheckNow: () => { if (d) recheck(); },
  };
}
