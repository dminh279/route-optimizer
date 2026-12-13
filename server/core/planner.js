/* ============================================================================
   FILE: server/core/planner.js             LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   The decision maker. It answers two questions:

   1. planRoutes:    "What are the best ways from A to B right now?"
        - asks the routing engine for a few candidate routes
        - scores each one with live traffic (scoring.js)
        - if every candidate runs into a CLOSED road, searches for a way
          around the closures (searchAroundClosures, below)
        - if the best open route still runs into a big problem (an accident,
          a flood…, or a bad JAM with no incident reported), asks for two
          detours that swing around the worst one
        - removes near-duplicates and sorts: open routes first, fastest first
      If no open route can be found, the routes come back marked blocked,
      and the app says "no open route found" (not "impossible": see below).

      Detours and the closure search are OPTIONAL requests: they share one
      time budget (SETTINGS.optionalRequestsBudgetMs), pairs are asked at the
      same time, and the same request is never sent twice in one round.

   2. decideReroute: "I'm driving. Should I switch to a different route?"
        - re-scores what is left of the current route with the newest traffic
        - plans fresh routes from the car's position, but ONLY if something
          changed since we last looked (new traffic data or reports), or the
          car has just taken a new route (the page then asks with no traffic
          version, see drive.js). With nothing new, looking again found no
          better route in 83 of 83 measured rechecks, so it is not worth a
          request each time. Right after a switch onto a detour it is: once
          past the problem, a fresh look often finds a straighter road.
        - says "switch" if the best new route saves at least
          SETTINGS.rerouteMinSavingS, or if it is open while the current one
          is closed; says "no open route found" if every route it tried is closed

   The routing engine is passed in ("engine"), so this file does not care
   whether it is the public OSRM server, your own server, or a fake one in tests.

   WHY A SEARCH: the public routing server cannot be told "don't use this road".
   So we steer it: we ask for a route that passes a point beside the closure
   ("via point"). If that route hits another closure, we steer around that one
   too, a few steps deep. This is a small search, a bit like local search:
   change the current answer a little, and keep the change if it is better.
   With our own road graph (see docs: A*), closures could simply be removed
   from the graph, and "no way through" would be a proof rather than "we
   could not find one".
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { scoreRoute } from './scoring.js';
import { toMetres, fromMetres, distanceM } from './geo.js';

/** Open routes before blocked ones; then fastest first. */
const byOpenThenTime = (a, b) => (a.summary.blocked - b.summary.blocked) || (a.summary.totalS - b.summary.totalS);

/**
 * Question 1: ranked routes from `from` to `to`. traffic = { speedIndex, hazards, junctions }.
 * Returns { routes, incomplete }. incomplete = true when an optional request (a detour, the
 * search around closures) failed or ran out of time: then "no open route found" is less certain.
 */
export async function planRoutes({ from, to, engine, traffic }) {
  // STEP 1: candidate routes from the routing engine, scored with live traffic.
  const candidates = (await engine.route([from, to], { alternatives: SETTINGS.alternatives }))
    .map(route => scoreRoute(route, traffic))
    .sort(byOpenThenTime);
  if (!candidates.length) return { routes: [], incomplete: false };

  // Every request below is OPTIONAL. They share one time budget, and none is asked twice.
  const extra = { signal: AbortSignal.timeout(SETTINGS.optionalRequestsBudgetMs), asked: new Set(), incomplete: false };

  // STEP 2: every candidate is closed somewhere → search for a way around the closures.
  if (candidates[0].summary.blocked) {
    candidates.push(...await searchAroundClosures({ from, to, start: candidates[0], engine, traffic, extra }));
    candidates.sort(byOpenThenTime);
  }

  // STEP 3: the best open route still has a big problem (a costly hazard, or a bad jam that
  // the routing engine's "normal traffic" alternatives did not avoid) → ask for two detours
  // that swing around it, one on each side (both at once).
  const bestOpen = candidates.find(c => !c.summary.blocked);
  const spot = bestOpen && worstProblem(bestOpen);
  if (spot) {
    const detours = await Promise.all(sidePoints(bestOpen, spot, SETTINGS.detourOffsetM)
      .map(via => tryRoute(engine, [from, via, to], extra)));
    for (const r of detours) if (r) candidates.push({ ...scoreRoute(r, traffic), detour: true });
  }

  // STEP 4: rank and tidy up.
  return { routes: rankRoutes(candidates), incomplete: extra.incomplete };
}

/**
 * Searches for an OPEN route when `start` runs into a closure.
 * Each step: take a blocked route, find its first closure, and ask for two routes that
 * pass beside it (one on each side, both at once). Routes that are open are collected;
 * routes that hit another closure become the next step's starting points. Stops when an
 * open route is found, after SETTINGS.closureSearch.maxDepth steps / maxRequests requests,
 * or when the time budget (extra.signal) runs out.
 * Returns the open routes found, or else the (blocked) routes it tried.
 * NOTE: finding nothing is NOT proof that no way exists, only that none of these tries worked.
 */
export async function searchAroundClosures({ from, to, start, engine, traffic, extra = newExtra() }) {
  const { offsetM, maxDepth, maxRequests } = SETTINGS.closureSearch;
  let frontier = [{ route: start, vias: [] }];
  const open = [], tried = [];
  let requests = 0;

  for (let depth = 0; depth < maxDepth && frontier.length && !open.length; depth++) {
    const next = [];
    for (const { route, vias } of frontier) {
      const closure = route.hits.find(h => h.blocking); // hits are in driving order: the first closure
      if (!closure) continue;
      const sides = sidePoints(route, closure, offsetM).slice(0, Math.max(0, maxRequests - requests));
      requests += sides.length;
      const answers = await Promise.all(sides.map(async via => {
        // Keep the via points in driving order (nearest to the start first).
        const allVias = [...vias, via].sort((a, b) => distanceM(from, a) - distanceM(from, b));
        return { allVias, r: await tryRoute(engine, [from, ...allVias, to], extra) };
      }));
      for (const { allVias, r } of answers) {
        if (!r) continue;
        const scored = { ...scoreRoute(r, traffic), detour: true };
        if (scored.summary.blocked) { next.push({ route: scored, vias: allVias }); tried.push(scored); }
        else open.push(scored);
      }
    }
    frontier = next;
  }
  return open.length ? open : tried;
}

const newExtra = () => ({ signal: AbortSignal.timeout(SETTINGS.optionalRequestsBudgetMs), asked: new Set(), incomplete: false });

/**
 * The single biggest problem on a route, if it is worth a detour: its costliest hazard
 * or its worst jam, whichever costs more. → { segIndex, lat, lon, delayS } or null.
 */
function worstProblem(route) {
  const hazard = route.hits.reduce((w, h) => (!w || h.delayS > w.delayS ? h : w), null);
  const jam = worstJam(route);
  const options = [];
  if (hazard && hazard.delayS >= SETTINGS.detourWhenDelayAtLeastS) options.push(hazard);
  if (jam && jam.delayS >= SETTINGS.jamDetour.minDelayS) options.push(jam);
  return options.sort((a, b) => b.delayS - a.delayS)[0] || null;
}

/**
 * The stretch of about SETTINGS.jamDetour.windowM where live traffic adds the most time
 * (compared with normal traffic), and its middle point. → { segIndex, lat, lon, delayS } or null.
 * (segTimes already leave out average waiting at lights, so this is real queueing.)
 */
function worstJam(route) {
  const { segTimes, dur, dist, coords } = route;
  const windowM = SETTINGS.jamDetour.windowM;
  let best = null, sum = 0, len = 0, first = 0;
  for (let i = 0; i < dist.length; i++) {
    sum += segTimes[i] - dur[i];
    len += dist[i];
    while (first < i && len - dist[first] >= windowM) { sum -= segTimes[first] - dur[first]; len -= dist[first]; first++; }
    if (sum > 0 && (!best || sum > best.delayS)) best = { delayS: sum, first, last: i, len };
  }
  if (!best) return null;
  // The middle of that stretch, by distance.
  let i = best.first, walked = 0;
  while (i < best.last && walked + dist[i] < best.len / 2) walked += dist[i++];
  const [lon, lat] = coords[i];
  return { segIndex: i, lat, lon, delayS: best.delayS };
}

/** Two points `offset` metres to each side of the route, level with `spot` ({ segIndex, lat, lon }). */
function sidePoints(route, spot, offset) {
  const c = route.coords, i = Math.min(spot.segIndex, c.length - 2);
  const a = toMetres(c[i][1], c[i][0]), b = toMetres(c[i + 1][1], c[i + 1][0]);
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const side = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  const [hx, hy] = toMetres(spot.lat, spot.lon);
  return [offset, -offset].map(o => fromMetres(hx + side[0] * o, hy + side[1] * o));
}

/**
 * Asks the engine for one OPTIONAL route through `points`, or null.
 * null when: it was already asked in this planning round, there is no such route, the time
 * budget has run out, or the request failed. The last two set extra.incomplete (we could not
 * check everything), so the app never claims "no way through" just because a request failed.
 */
async function tryRoute(engine, points, extra) {
  const key = points.map(p => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).join(';');
  if (extra.asked.has(key)) return null;
  extra.asked.add(key);
  if (extra.signal.aborted) { extra.incomplete = true; return null; }
  try {
    return (await engine.route(points, { signal: extra.signal }))[0] || null;
  } catch {
    extra.incomplete = true;
    return null;
  }
}

/** Open first, fastest first; drops routes that are basically the same (length within 1% and time within 30 s). */
export function rankRoutes(routes) {
  const kept = [];
  for (const r of [...routes].sort(byOpenThenTime)) {
    const duplicate = kept.some(k =>
      k.summary.blocked === r.summary.blocked
      && Math.abs(k.summary.lengthM - r.summary.lengthM) / Math.max(r.summary.lengthM, 1) < 0.01
      && Math.abs(k.summary.totalS - r.summary.totalS) < 30);
    if (!duplicate) kept.push(r);
  }
  return kept.slice(0, SETTINGS.maxRoutesShown);
}

/**
 * Question 2: should the driver at `position` switch away from `current`
 * (the part of their route still ahead) to reach `to`?
 * explore = false: nothing has changed since the last time we looked for routes from this
 *   trip (same traffic data, same reports). A fresh look would almost never find anything
 *   better, so we only re-time the current route and do NOT ask the routing engine again.
 * Returns { shouldSwitch, noWayThrough, savingS, reason, current, best, explored, incomplete }.
 */
export async function decideReroute({ position, to, current, engine, traffic, explore = true }) {
  const currentScored = scoreRoute(current, traffic);
  const stay = { shouldSwitch: false, noWayThrough: currentScored.summary.blocked, savingS: 0, reason: '', current: currentScored, best: null };
  if (!explore) return { ...stay, explored: false, incomplete: false };

  const { routes: options, incomplete } = await planRoutes({ from: position, to, engine, traffic });
  const best = options.find(o => !o.summary.blocked) || null;

  // Every way ahead we found is closed (noWayThrough only if the current one is too).
  if (!best) return { ...stay, explored: true, incomplete };

  const savingS = currentScored.summary.totalS - best.summary.totalS;
  const shouldSwitch = currentScored.summary.blocked || savingS >= SETTINGS.rerouteMinSavingS;

  // Explain the switch: which hazards on the current route does the new one avoid?
  const sameSpot = (h, k) => h.source === k.source && h.lat === k.lat && h.lon === k.lon;
  const avoided = currentScored.hits.filter(h => !best.hits.some(k => sameSpot(h, k))).map(h => h.label);
  const reason = avoided.length ? `avoids ${[...new Set(avoided)].join(', ')}` : 'less traffic';

  return { shouldSwitch, noWayThrough: false, savingS, reason, current: currentScored, best, explored: true, incomplete };
}
