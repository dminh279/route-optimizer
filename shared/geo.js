/* ============================================================================
   FILE: shared/geo.js                      LAYER: Shared (used by server AND browser)

   IN PLAIN ENGLISH
   Small maths helpers for positions on the map: how far apart two points
   are, how far a point is from a stretch of road, where a road first comes
   within a circle (e.g. a closure), and which way a road points (its compass
   bearing). The server (route scoring) and the browser (the pretend car)
   both need them, so they live here ONCE instead of being copied.

   Singapore is small, so we treat the map as a flat sheet measured in
   metres. That is accurate to well under 1% here and keeps the maths simple.
   No imports: this file runs unchanged in Node and in the browser.
   ============================================================================ */

// How many metres one degree of latitude / longitude is, at Singapore's latitude (~1.35°N).
export const M_PER_DEG_LAT = 111320;
export const M_PER_DEG_LON = 111320 * Math.cos((1.35 * Math.PI) / 180);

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

/** How far along a→b (0 = at a, 1 = at b) the point closest to p is. All three are [x, y] metres. */
export function closestFraction(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSq : 0;
  return Math.max(0, Math.min(1, t));
}

/** Shortest distance (metres) from point p to the road piece a→b. All three are [x, y] metres. */
export function distanceToSegmentM(p, a, b) {
  const t = closestFraction(p, a, b);
  return Math.hypot(p[0] - (a[0] + t * (b[0] - a[0])), p[1] - (a[1] + t * (b[1] - a[1])));
}

/**
 * Driving from a to b: how far along (0…1) the road first comes within `radius` metres of p.
 * 0 if a is already that close; 1 if it never does. All points are [x, y] metres.
 * (Solves |a + t·(b − a) − p| = radius for the smallest t.)
 */
export function entryFraction(p, radius, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], fx = a[0] - p[0], fy = a[1] - p[1];
  const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - radius * radius;
  if (C <= 0 || A === 0) return 0;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return 1;
  return Math.max(0, Math.min(1, (-B - Math.sqrt(disc)) / (2 * A)));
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
