/* ============================================================================
   FILE: test/helpers.js                    (not a test itself)

   IN PLAIN ENGLISH
   Tools for building pretend data in tests, so tests never need the
   internet or your DataMall key:
     makeRoute     - a straight route along given points, at a given speed
     makeLink      - a pretend LTA speed-band link
     makeShapefile - a pretend LTA map layer (.shp) with points
     makeZip       - a pretend .zip (LTA ships map layers as zips)
     fakeEngine    - a pretend routing engine that returns routes we choose
   ============================================================================ */

import zlib from 'node:zlib';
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

/** A tiny point shapefile (.shp) holding the given [x, y] points, like LTA's map layers. */
export function makeShapefile(points) {
  const recordBytes = 8 + 20;
  const buf = Buffer.alloc(100 + points.length * recordBytes);
  buf.writeInt32BE(9994, 0);                          // file code
  buf.writeInt32BE(buf.length / 2, 24);               // file length in 16-bit words
  buf.writeInt32LE(1000, 28);                         // version
  buf.writeInt32LE(1, 32);                            // shape type: Point
  points.forEach(([x, y], i) => {
    const p = 100 + i * recordBytes;
    buf.writeInt32BE(i + 1, p);                       // record number
    buf.writeInt32BE(10, p + 4);                      // content length: 20 bytes = 10 words
    buf.writeInt32LE(1, p + 8);
    buf.writeDoubleLE(x, p + 12);
    buf.writeDoubleLE(y, p + 20);
  });
  return buf;
}

/** A tiny .zip holding { name: Buffer } files (compressed with "deflate", like real zips). */
export function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const packed = zlib.deflateRawSync(data), nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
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
