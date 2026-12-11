/* ============================================================================
   FILE: shared/signalTiming.js             LAYER: Shared (used by BOTH server and browser)

   IN PLAIN ENGLISH
   The rules of a SIMULATED traffic light: given a light's timetable and a
   moment in time, is it green, amber or red, and how many seconds until it
   changes?

   Why simulated: LTA does not publish live signal timings, and Singapore's
   lights adapt to traffic (LTA's GLIDE system), so no one outside LTA can
   know the real countdown. Each junction gets a realistic, fixed timetable
   instead (see server/core/signalPlan.js), so the lights behave the same
   for everyone, every time.

   This file has no imports and touches nothing outside itself, so the
   server (route timing) and the browser (countdowns, the car stopping)
   run exactly the same rules.

   TIMETABLE ("plan") SHAPE
     { cycleS, greenS, amberS, offsetS, axes }
     cycleS  - seconds for one full round of the light
     greenS  - seconds of green per round, for one direction of travel
     amberS  - seconds of amber after green (we treat amber as "stop")
     offsetS - where in its round this light is at time 0 (so junctions differ)
     axes    - 2 = a crossroads: north-south traffic gets green while east-west
               waits, then they swap half a round later.
               1 = a pedestrian crossing on one road: all cars share one phase.
   ============================================================================ */

/**
 * Which direction group a car belongs to at a crossroads, from its compass bearing:
 * 0 = mostly north/south, 1 = mostly east/west.
 */
export function approachAxis(bearingDeg) {
  const b = ((bearingDeg % 180) + 180) % 180;
  return b < 45 || b >= 135 ? 0 : 1;
}

/**
 * The light's state at time t (seconds, e.g. Date.now() / 1000) for cars on `axis`:
 * { color: 'green' | 'amber' | 'red', secondsLeft (until the colour changes), secondsToGreen }
 */
export function signalState(plan, axis, t) {
  const { cycleS, greenS, amberS, offsetS, axes } = plan;
  const axisShift = axes === 2 && axis === 1 ? cycleS / 2 : 0; // east-west runs half a round later
  const pos = (((t + offsetS - axisShift) % cycleS) + cycleS) % cycleS; // 0 … cycleS
  if (pos < greenS) return { color: 'green', secondsLeft: greenS - pos, secondsToGreen: 0 };
  if (pos < greenS + amberS) return { color: 'amber', secondsLeft: greenS + amberS - pos, secondsToGreen: cycleS - pos };
  return { color: 'red', secondsLeft: cycleS - pos, secondsToGreen: cycleS - pos };
}

/**
 * Average wait for a car arriving at a random moment. A car that arrives during
 * red or amber (a share R/C of the time) waits on average half of that, so the
 * average is R² / (2C), where R = everything that is not green.
 * Example: a 120 s round with 48 s green → 72² / 240 ≈ 22 s.
 */
export function expectedWaitS(plan) {
  const notGreen = plan.cycleS - plan.greenS;
  return (notGreen * notGreen) / (2 * plan.cycleS);
}
