/* ============================================================================
   FILE: server/core/signalPlan.js          LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Gives every traffic-light junction its own SIMULATED timetable (how long
   one round takes, how long green lasts, where in its round it starts).
   LTA publishes no real timings (see shared/signalTiming.js for why).

   The timetable is "random but fixed": it is worked out from the junction's
   position, so the same junction always gets the same timetable, on every
   computer and every day. Bigger junctions get longer rounds, like real ones.
   Small groups of heads are treated as pedestrian crossings: cars get green
   most of the time.

   The numbers (round lengths, green share) are in core/settings.js. They are
   chosen so the AVERAGE wait is about 20 s at a normal junction, matching
   Webster's classic estimate, so route times stay realistic.
   ============================================================================ */

import { SETTINGS } from './settings.js';

/** A repeatable "random" number 0–1 from a junction's position (same input → same output). */
function seededRandom(lat, lon, salt) {
  let h = (Math.round(lat * 1e5) * 73856093) ^ (Math.round(lon * 1e5) * 19349663) ^ (salt * 83492791);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** The timetable for one junction { lat, lon, heads } → { cycleS, greenS, amberS, offsetS, axes }. */
export function signalPlan(junction) {
  const p = SETTINGS.signals.plan;
  const r = salt => seededRandom(junction.lat, junction.lon, salt);
  const pick = ([lo, hi], salt) => Math.round(lo + (hi - lo) * r(salt));

  // Pedestrian crossing: one road, cars green most of the round.
  if (junction.heads <= p.pedestrianMaxHeads) {
    const cycleS = pick(p.pedestrianCycleS, 1);
    return { cycleS, greenS: Math.round(cycleS * p.pedestrianGreenShare), amberS: p.amberS, offsetS: pick([0, cycleS], 2), axes: 1 };
  }

  // Crossroads: bigger junction → longer round. Each direction gets ~35–45% green,
  // and the two directions must fit in one round with amber and all-red between them.
  const cycleRange = junction.heads <= p.mediumMaxHeads ? p.mediumCycleS : p.largeCycleS;
  const cycleS = pick(cycleRange, 3);
  const share = p.greenShare[0] + (p.greenShare[1] - p.greenShare[0]) * r(4);
  const greenS = Math.min(Math.round(cycleS * share), cycleS / 2 - p.amberS - p.allRedS);
  return { cycleS, greenS, amberS: p.amberS, offsetS: pick([0, cycleS], 5), axes: 2 };
}
