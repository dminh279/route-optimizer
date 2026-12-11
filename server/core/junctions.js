/* ============================================================================
   FILE: server/core/junctions.js           LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   LTA's traffic-light map has one point for every signal HEAD: a busy
   junction can have 10-20 of them. A driver cares about junctions, not
   heads, so we group heads that are close together into one "signalised
   junction" (at the middle of its heads).

   How: go through the heads one by one; if a junction already exists within
   SETTINGS.signals.groupWithinM, add the head to it (and move the junction's
   centre to the average); otherwise start a new junction.

   JUNCTION SHAPE   { lat, lon, heads }
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { toMetres, fromMetres } from './geo.js';
import { buildLinkGrid } from './linkGrid.js';

/**
 * A street directory of junctions, for "which traffic lights are near here?".
 * Reuses linkGrid by treating each junction as a zero-length "link".
 * forEachNear's entries have .link = the junction and .a = its position in metres.
 */
export function buildJunctionIndex(junctions) {
  const grid = buildLinkGrid(junctions.map(j => ({ ...j, startLat: j.lat, startLon: j.lon, endLat: j.lat, endLon: j.lon })));
  return {
    size: junctions.length,
    forEachNear: grid.forEachNear,
    within: (lat, lon, radiusM) => grid.within(lat, lon, radiusM),
  };
}

export function groupIntoJunctions(heads, withinM = SETTINGS.signals.groupWithinM) {
  const cell = withinM;                 // grid squares as big as the grouping distance
  const grid = new Map();               // "row:col" → junctions in that square
  const junctions = [];
  const key = (x, y) => `${Math.floor(y / cell)}:${Math.floor(x / cell)}`;

  for (const h of heads) {
    const [x, y] = toMetres(h.lat, h.lon);
    // Look for an existing junction in this square and the 8 around it.
    let found = null;
    const row = Math.floor(y / cell), col = Math.floor(x / cell);
    for (let r = row - 1; r <= row + 1 && !found; r++) {
      for (let c = col - 1; c <= col + 1 && !found; c++) {
        for (const j of grid.get(`${r}:${c}`) || []) {
          if (Math.hypot(j.x - x, j.y - y) <= withinM) { found = j; break; }
        }
      }
    }
    if (found) {
      // Move the centre to the average of all its heads.
      found.x = (found.x * found.heads + x) / (found.heads + 1);
      found.y = (found.y * found.heads + y) / (found.heads + 1);
      found.heads++;
    } else {
      const j = { x, y, heads: 1 };
      junctions.push(j);
      const k = key(x, y);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(j);
    }
  }

  return junctions.map(j => ({ ...fromMetres(j.x, j.y), heads: j.heads }));
}
