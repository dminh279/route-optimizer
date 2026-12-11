/* ============================================================================
   FILE: server/core/geo.js                 LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Small maths helpers for positions on the map: how far apart two points
   are, how far a point is from a stretch of road, and which way a road
   points (its compass bearing).

   Singapore is small, so we treat the map as a flat sheet measured in
   metres. That is accurate to well under 1% here and keeps the maths simple.
   ============================================================================ */

import { SETTINGS } from './settings.js';

// How many metres one degree of latitude / longitude is, at Singapore's latitude (~1.35°N).
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos((1.35 * Math.PI) / 180);

/** Converts a lat/lon position into flat x/y metres: [x, y]. */
export function toMetres(lat, lon) {
  return [lon * M_PER_DEG_LON, lat * M_PER_DEG_LAT];
}

/** The reverse of toMetres: [x, y] metres back to { lat, lon }. */
export function fromMetres(x, y) {
  return { lat: y / M_PER_DEG_LAT, lon: x / M_PER_DEG_LON };
}

/** Straight-line distance in metres between two { lat, lon } points. */
export function distanceM(a, b) {
  const [ax, ay] = toMetres(a.lat, a.lon);
  const [bx, by] = toMetres(b.lat, b.lon);
  return Math.hypot(bx - ax, by - ay);
}

/** Shortest distance (metres) from point p to the road piece a→b. All three are [x, y] metres. */
export function distanceToSegmentM(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  // t = how far along a→b the closest point is (0 = at a, 1 = at b)
  let t = lengthSq ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Compass bearing in degrees of the direction a→b (0 = north, 90 = east). [x, y] metres. */
export function bearingDeg(a, b) {
  return (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;
}

/** The smallest angle between two bearings, 0–180 degrees. */
export function angleBetweenDeg(x, y) {
  const d = Math.abs(x - y) % 360;
  return d > 180 ? 360 - d : d;
}

/** True when a { lat, lon } point is inside Singapore's bounding box. */
export function inSingapore(p) {
  const b = SETTINGS.singaporeBounds;
  return Number.isFinite(p?.lat) && Number.isFinite(p?.lon)
    && p.lat >= b.minLat && p.lat <= b.maxLat && p.lon >= b.minLon && p.lon <= b.maxLon;
}
