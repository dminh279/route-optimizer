/* ============================================================================
   FILE: server/core/linkGrid.js            LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   A "street directory" for road links. LTA gives us ~144,000 short stretches
   of road. Checking all of them every time we ask "what is near this point?"
   would be slow, so we file each link under the ~220 m map squares it
   touches. A question about one spot then only looks at a few squares.

   Used for three things:
     - speedIndex.js: which LTA link is under this piece of my route?
     - nearby traffic: which roads are within 3 km of the car?
     - road names: what road is closest to the point I clicked?
   ============================================================================ */

import { toMetres, distanceToSegmentM, bearingDeg, M_PER_DEG_LAT } from './geo.js';

const CELL_DEG = 0.002;                 // one map square ≈ 222 m × 222 m
const CELL_M = CELL_DEG * M_PER_DEG_LAT;
const toCell = deg => Math.floor(deg / CELL_DEG);
const cellKey = (row, col) => `${row}:${col}`;

/**
 * Builds the directory from links shaped like RoadSpeed
 * ({ startLat, startLon, endLat, endLon, ... }).
 */
export function buildLinkGrid(links) {
  const grid = new Map();

  // STEP 1: file every link under each square its bounding box touches.
  for (const link of links) {
    const a = toMetres(link.startLat, link.startLon);
    const b = toMetres(link.endLat, link.endLon);
    const entry = { link, a, b, bearing: bearingDeg(a, b) };
    for (let r = toCell(Math.min(link.startLat, link.endLat)); r <= toCell(Math.max(link.startLat, link.endLat)); r++) {
      for (let c = toCell(Math.min(link.startLon, link.endLon)); c <= toCell(Math.max(link.startLon, link.endLon)); c++) {
        const key = cellKey(r, c);
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(entry);
      }
    }
  }

  // STEP 2: visit every filed link in the squares around a point (a link may be visited twice).
  function forEachNear(lat, lon, radiusM, visit) {
    const span = Math.max(1, Math.ceil(radiusM / CELL_M));
    const row = toCell(lat), col = toCell(lon);
    for (let r = row - span; r <= row + span; r++) {
      for (let c = col - span; c <= col + span; c++) {
        const entries = grid.get(cellKey(r, c));
        if (entries) for (const e of entries) visit(e);
      }
    }
  }

  return {
    size: links.length,
    forEachNear,

    /** All links passing within radiusM of the point (each once). */
    within(lat, lon, radiusM) {
      const p = toMetres(lat, lon);
      const found = new Set();
      forEachNear(lat, lon, radiusM, e => {
        if (!found.has(e.link) && distanceToSegmentM(p, e.a, e.b) <= radiusM) found.add(e.link);
      });
      return [...found];
    },

    /** The closest link within maxM of the point, as { link, distanceM }, or null. */
    nearest(lat, lon, maxM) {
      const p = toMetres(lat, lon);
      let best = null, bestDistance = maxM;
      forEachNear(lat, lon, maxM, e => {
        const d = distanceToSegmentM(p, e.a, e.b);
        if (d <= bestDistance) { bestDistance = d; best = e.link; }
      });
      return best ? { link: best, distanceM: bestDistance } : null;
    },
  };
}
