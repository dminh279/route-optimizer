/* ============================================================================
   FILE: server/core/geo.js                 LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Map maths for the server. The maths itself (distances, bearings, "where
   does this road enter that circle") lives in shared/geo.js, because the
   browser's pretend car needs exactly the same maths. This file passes it
   on, and adds the one helper that depends on the app's settings:
   "is this point inside Singapore?".
   ============================================================================ */

import { SETTINGS } from './settings.js';

export {
  M_PER_DEG_LAT, M_PER_DEG_LON, toMetres, fromMetres, distanceM,
  closestFraction, distanceToSegmentM, entryFraction, bearingDeg, angleBetweenDeg,
} from '../../shared/geo.js';

/** True when a { lat, lon } point is inside Singapore's bounding box. */
export function inSingapore(p) {
  const b = SETTINGS.singaporeBounds;
  return Number.isFinite(p?.lat) && Number.isFinite(p?.lon)
    && p.lat >= b.minLat && p.lat <= b.maxLat && p.lon >= b.minLon && p.lon <= b.maxLon;
}
