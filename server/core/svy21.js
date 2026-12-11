/* ============================================================================
   FILE: server/core/svy21.js               LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Singapore's government maps use their own grid called SVY21: positions are
   metres east ("Easting") and north ("Northing") of a point near the middle
   of the island. GPS and web maps use latitude/longitude instead.
   This file converts SVY21 → latitude/longitude.

   LTA uses SVY21 for traffic lights (both the faulty-light alerts and the
   map of all traffic lights), so we need this to put them on our map.

   The maths is the standard "inverse Transverse Mercator" formula, with the
   SVY21 settings LTA's own files declare (in the .prj file of their data):
   origin 1°22'N 103°50'E, false easting 28001.642 m, false northing 38744.572 m,
   scale 1.0, WGS84 earth shape. Accurate to well under a metre in Singapore.
   ============================================================================ */

const a = 6378137;                 // WGS84 earth radius at the equator (m)
const f = 1 / 298.257223563;       // WGS84 flattening
const ORIGIN_LAT = 1.366666666666667;
const ORIGIN_LON = 103.8333333333333;
const FALSE_NORTHING = 38744.572;
const FALSE_EASTING = 28001.642;
const k = 1;                        // scale factor

const rad = d => (d * Math.PI) / 180;
const deg = r => (r * 180) / Math.PI;

// Fixed numbers derived from the earth's shape (computed once).
const b = a * (1 - f);
const e2 = 2 * f - f * f, e4 = e2 * e2, e6 = e4 * e2;
const A0 = 1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256;
const A2 = (3 / 8) * (e2 + e4 / 4 + (15 * e6) / 128);
const A4 = (15 / 256) * (e4 + (3 * e6) / 4);
const A6 = (35 * e6) / 3072;
const n = (a - b) / (a + b), n2 = n * n, n3 = n2 * n, n4 = n2 * n2;
const G = a * (1 - n) * (1 - n2) * (1 + (9 * n2) / 4 + (225 * n4) / 64) * (Math.PI / 180);

// Distance along the central meridian from the equator to latitude `lat` (degrees).
function meridianDistance(lat) {
  const r = rad(lat);
  return a * (A0 * r - A2 * Math.sin(2 * r) + A4 * Math.sin(4 * r) - A6 * Math.sin(6 * r));
}
const M0 = meridianDistance(ORIGIN_LAT);

/** SVY21 { easting, northing } in metres → { lat, lon } in degrees. */
export function svy21ToLatLon(easting, northing) {
  // STEP 1: the "footpoint" latitude: how far north we are along the central meridian.
  const mPrime = M0 + (northing - FALSE_NORTHING) / k;
  const sigma = rad(mPrime / G);
  const latPrime = sigma
    + ((3 * n) / 2 - (27 * n3) / 32) * Math.sin(2 * sigma)
    + ((21 * n2) / 16 - (55 * n4) / 32) * Math.sin(4 * sigma)
    + ((151 * n3) / 96) * Math.sin(6 * sigma)
    + ((1097 * n4) / 512) * Math.sin(8 * sigma);

  // STEP 2: earth's curvature at that latitude.
  const sinLat = Math.sin(latPrime);
  const rho = (a * (1 - e2)) / Math.pow(1 - e2 * sinLat * sinLat, 1.5);
  const v = a / Math.sqrt(1 - e2 * sinLat * sinLat);
  const psi = v / rho, psi2 = psi * psi, psi3 = psi2 * psi, psi4 = psi3 * psi;
  const t = Math.tan(latPrime), t2 = t * t, t4 = t2 * t2, t6 = t4 * t2;

  // STEP 3: correct for how far east/west of the central meridian we are.
  const eastPrime = easting - FALSE_EASTING;
  const x = eastPrime / (k * v), x2 = x * x, x3 = x2 * x, x5 = x3 * x2, x7 = x5 * x2;
  const latFactor = t / (k * rho);
  const lat = latPrime
    - latFactor * ((eastPrime * x) / 2)
    + latFactor * ((eastPrime * x3) / 24) * (-4 * psi2 + 9 * psi * (1 - t2) + 12 * t2)
    - latFactor * ((eastPrime * x5) / 720) * (8 * psi4 * (11 - 24 * t2) - 12 * psi3 * (21 - 71 * t2) + 15 * psi2 * (15 - 98 * t2 + 15 * t4) + 180 * psi * (5 * t2 - 3 * t4) + 360 * t4)
    + latFactor * ((eastPrime * x7) / 40320) * (1385 - 3633 * t2 + 4095 * t4 + 1575 * t6);

  const sec = 1 / Math.cos(latPrime);
  const lon = rad(ORIGIN_LON)
    + x * sec
    - ((x3 * sec) / 6) * (psi + 2 * t2)
    + ((x5 * sec) / 120) * (-4 * psi3 * (1 - 6 * t2) + psi2 * (9 - 68 * t2) + 72 * psi * t2 + 24 * t4)
    - ((x7 * sec) / 5040) * (61 + 662 * t2 + 1320 * t4 + 720 * t6);

  return { lat: deg(lat), lon: deg(lon) };
}
