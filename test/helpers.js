/* ============================================================================
   FILE: test/helpers.js                    (not a test itself)

   IN PLAIN ENGLISH
   Tools for building pretend data in tests, so tests never need the
   internet or your DataMall key:
     makeRoute  - a straight route along given points, at a given speed
     makeLink   - a pretend LTA speed-band link
     fakeEngine - a pretend routing engine that returns routes we choose
   ============================================================================ */

import { distanceM } from '../server/core/geo.js';

/** A route through points [[lat, lon], ...], cut into ~20 m pieces, driven at speedKmh. */
export function makeRoute(points, speedKmh = 60, stepM = 20) {
  const coords = [[points[0][1], points[0][0]]], dist = [], dur = [];
  for (let k = 0; k < points.length - 1; k++) {
    const [lat1, lon1] = points[k], [lat2, lon2] = points[k + 1];
    const length = distanceM({ lat: lat1, lon: lon1 }, { lat: lat2, lon: lon2 });
    const pieces = Math.max(1, Math.ceil(length / stepM));
    for (let i = 1; i <= pieces; i++) {
      const f = i / pieces;
      coords.push([lon1 + (lon2 - lon1) * f, lat1 + (lat2 - lat1) * f]);
      dist.push(length / pieces);
      dur.push(length / pieces / (speedKmh / 3.6));
    }
  }
  return { coords, dist, dur };
}

/** A pretend LTA link from [lat, lon] to [lat, lon]. */
export function makeLink({ from, to, band, category = 2, speedKmh = band < 8 ? band * 10 - 5 : null, roadName = 'TEST ROAD' }) {
  return { id: `${from}-${to}`, roadName, category, band, speedKmh, startLat: from[0], startLon: from[1], endLat: to[0], endLon: to[1] };
}

/** A pretend routing engine. `answer(points)` decides which routes to return; every call is recorded. */
export function fakeEngine(answer) {
  const calls = [];
  return {
    name: 'fake',
    calls,
    async route(points, options) {
      calls.push({ points, options });
      return answer(points, options);
    },
  };
}
