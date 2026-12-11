/* ============================================================================
   FILE: server/core/planner.js             LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   The decision maker. It answers two questions:

   1. planRoutes:    "What are the best ways from A to B right now?"
        - asks the routing engine for a few candidate routes
        - scores each one with live traffic (scoring.js)
        - if the best one still runs into a big problem, asks for detours
          that swing around that problem
        - removes near-duplicates and sorts fastest first

   2. decideReroute: "I'm driving. Should I switch to a different route?"
        - re-scores what is left of the current route with the newest traffic
        - plans fresh routes from the car's position
        - says "switch" only if the best new route saves at least
          SETTINGS.rerouteMinSavingS, and explains why

   The routing engine is passed in ("engine"), so this file does not care
   whether it is the public OSRM server, your own server, or a fake one in tests.
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { scoreRoute } from './scoring.js';
import { toMetres, fromMetres } from './geo.js';

const byTotalTime = (a, b) => a.summary.totalS - b.summary.totalS;

/** Question 1: ranked routes from `from` to `to`. traffic = { speedIndex, hazards }. */
export async function planRoutes({ from, to, engine, traffic }) {
  // STEP 1: candidate routes from the routing engine, scored with live traffic.
  const candidates = (await engine.route([from, to], { alternatives: SETTINGS.alternatives }))
    .map(route => scoreRoute(route, traffic))
    .sort(byTotalTime);
  if (!candidates.length) return [];

  // STEP 2: if even the best route hits a costly hazard, look for detours around it.
  const detours = await findDetours({ from, to, route: candidates[0], engine });
  for (const d of detours) candidates.push({ ...scoreRoute(d, traffic), detour: true });

  // STEP 3: rank and tidy up.
  return rankRoutes(candidates);
}

/**
 * Builds up to two detours around the worst hazard on `route`: one passing on
 * each side, SETTINGS.detourOffsetM away from it. Errors are ignored: detours are a bonus.
 */
export async function findDetours({ from, to, route, engine }) {
  const worst = [...route.hits].sort((a, b) => b.delayS - a.delayS)[0];
  if (!worst || worst.delayS < SETTINGS.detourWhenDelayAtLeastS) return [];

  // Direction of the road at the hazard, and the direction pointing sideways from it.
  const i = Math.min(worst.segIndex, route.coords.length - 2);
  const a = toMetres(route.coords[i][1], route.coords[i][0]);
  const b = toMetres(route.coords[i + 1][1], route.coords[i + 1][0]);
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const side = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  const [hx, hy] = toMetres(worst.lat, worst.lon);

  const detours = [];
  for (const offset of [SETTINGS.detourOffsetM, -SETTINGS.detourOffsetM]) {
    const via = fromMetres(hx + side[0] * offset, hy + side[1] * offset);
    try {
      const [r] = await engine.route([from, via, to]);
      if (r) detours.push(r);
    } catch { /* this detour is not possible; skip it */ }
  }
  return detours;
}

/** Sorts fastest first and drops routes that are basically the same (same length within 1% and time within 30 s). */
export function rankRoutes(routes) {
  const kept = [];
  for (const r of [...routes].sort(byTotalTime)) {
    const duplicate = kept.some(k =>
      Math.abs(k.summary.lengthM - r.summary.lengthM) / Math.max(r.summary.lengthM, 1) < 0.01
      && Math.abs(k.summary.totalS - r.summary.totalS) < 30);
    if (!duplicate) kept.push(r);
  }
  return kept.slice(0, SETTINGS.maxRoutesShown);
}

/**
 * Question 2: should the driver at `position` switch away from `current`
 * (the part of their route still ahead) to reach `to`?
 * Returns { shouldSwitch, savingS, reason, current, best }.
 */
export async function decideReroute({ position, to, current, engine, traffic }) {
  const currentScored = scoreRoute(current, traffic);
  const options = await planRoutes({ from: position, to, engine, traffic });
  const best = options[0];
  if (!best) return { shouldSwitch: false, savingS: 0, reason: '', current: currentScored, best: null };

  const savingS = currentScored.summary.totalS - best.summary.totalS;
  const shouldSwitch = savingS >= SETTINGS.rerouteMinSavingS;

  // Explain the switch: which hazards on the current route does the new one avoid?
  const sameSpot = (h, k) => h.source === k.source && h.lat === k.lat && h.lon === k.lon;
  const avoided = currentScored.hits.filter(h => !best.hits.some(k => sameSpot(h, k))).map(h => h.label);
  const reason = avoided.length ? `avoids ${[...new Set(avoided)].join(', ')}` : 'less traffic';

  return { shouldSwitch, savingS, reason, current: currentScored, best };
}
