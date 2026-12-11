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
          a flood…), asks for detours that swing around that problem
        - removes near-duplicates and sorts: open routes first, fastest first
      If no open route can be found, the routes come back marked blocked,
      and the app says "no way through".

   2. decideReroute: "I'm driving. Should I switch to a different route?"
        - re-scores what is left of the current route with the newest traffic
        - plans fresh routes from the car's position
        - says "switch" if the best new route saves at least
          SETTINGS.rerouteMinSavingS, or if it is open while the current one
          is closed; says "no way through" if every route ahead is closed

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

/** Question 1: ranked routes from `from` to `to`. traffic = { speedIndex, hazards, junctions }. */
export async function planRoutes({ from, to, engine, traffic }) {
  // STEP 1: candidate routes from the routing engine, scored with live traffic.
  const candidates = (await engine.route([from, to], { alternatives: SETTINGS.alternatives }))
    .map(route => scoreRoute(route, traffic))
    .sort(byOpenThenTime);
  if (!candidates.length) return [];

  // STEP 2: every candidate is closed somewhere → search for a way around the closures.
  if (candidates[0].summary.blocked) {
    candidates.push(...await searchAroundClosures({ from, to, start: candidates[0], engine, traffic }));
    candidates.sort(byOpenThenTime);
  }

  // STEP 3: the best open route still hits a costly hazard → look for detours around it.
  const bestOpen = candidates.find(c => !c.summary.blocked);
  if (bestOpen) {
    const worst = [...bestOpen.hits].sort((a, b) => b.delayS - a.delayS)[0];
    if (worst && worst.delayS >= SETTINGS.detourWhenDelayAtLeastS) {
      for (const via of sidePoints(bestOpen, worst, SETTINGS.detourOffsetM)) {
        const r = await tryRoute(engine, [from, via, to]);
        if (r) candidates.push({ ...scoreRoute(r, traffic), detour: true });
      }
    }
  }

  // STEP 4: rank and tidy up.
  return rankRoutes(candidates);
}

/**
 * Searches for an OPEN route when `start` runs into a closure.
 * Each step: take a blocked route, find its first closure, and ask for two routes that
 * pass beside it (one on each side). Routes that are open are collected; routes that hit
 * another closure become the next step's starting points. Stops when an open route is
 * found, or after SETTINGS.closureSearch.maxDepth steps / maxRequests requests.
 * Returns the open routes found, or else the (blocked) routes it tried.
 */
export async function searchAroundClosures({ from, to, start, engine, traffic }) {
  const { offsetM, maxDepth, maxRequests } = SETTINGS.closureSearch;
  let frontier = [{ route: start, vias: [] }];
  const open = [], tried = [];
  let requests = 0;

  for (let depth = 0; depth < maxDepth && frontier.length && !open.length; depth++) {
    const next = [];
    for (const { route, vias } of frontier) {
      const closure = route.hits.find(h => h.blocking);
      if (!closure) continue;
      for (const via of sidePoints(route, closure, offsetM)) {
        if (requests >= maxRequests) break;
        requests++;
        // Keep the via points in driving order (nearest to the start first).
        const allVias = [...vias, via].sort((a, b) => distanceM(from, a) - distanceM(from, b));
        const r = await tryRoute(engine, [from, ...allVias, to]);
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

/** Two points `offset` metres to each side of the route, level with `hazard`. */
function sidePoints(route, hazard, offset) {
  const c = route.coords, i = Math.min(hazard.segIndex, c.length - 2);
  const a = toMetres(c[i][1], c[i][0]), b = toMetres(c[i + 1][1], c[i + 1][0]);
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const side = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  const [hx, hy] = toMetres(hazard.lat, hazard.lon);
  return [offset, -offset].map(o => fromMetres(hx + side[0] * o, hy + side[1] * o));
}

/** Asks the engine for one route through `points`; null if it can't (a failed detour is not an error). */
async function tryRoute(engine, points) {
  try { return (await engine.route(points))[0] || null; } catch { return null; }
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
 * Returns { shouldSwitch, noWayThrough, savingS, reason, current, best }.
 */
export async function decideReroute({ position, to, current, engine, traffic }) {
  const currentScored = scoreRoute(current, traffic);
  const options = await planRoutes({ from: position, to, engine, traffic });
  const best = options.find(o => !o.summary.blocked) || null;

  // Every way ahead is closed.
  if (!best) {
    return { shouldSwitch: false, noWayThrough: currentScored.summary.blocked, savingS: 0, reason: '', current: currentScored, best: null };
  }

  const savingS = currentScored.summary.totalS - best.summary.totalS;
  const shouldSwitch = currentScored.summary.blocked || savingS >= SETTINGS.rerouteMinSavingS;

  // Explain the switch: which hazards on the current route does the new one avoid?
  const sameSpot = (h, k) => h.source === k.source && h.lat === k.lat && h.lon === k.lon;
  const avoided = currentScored.hits.filter(h => !best.hits.some(k => sameSpot(h, k))).map(h => h.label);
  const reason = avoided.length ? `avoids ${[...new Set(avoided)].join(', ')}` : 'less traffic';

  return { shouldSwitch, noWayThrough: false, savingS, reason, current: currentScored, best };
}
