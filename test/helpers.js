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
     makeOsm       - pretend OpenStreetMap roads (for our own road graph)
     restriction   - a pretend OpenStreetMap turn restriction
     makeOsmPbf    - a pretend .osm.pbf map file (the format map extracts come in)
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

/**
 * Pretend OpenStreetMap data, shaped like what scripts/build-road-graph.js reads.
 * nodes: { A: [lat, lon] or [lat, lon, tags] }; ways: [{ id, nodes: ['A', 'B'], tags }]
 * (tags default to a two-way residential street); relations: [{ id, tags, members }]
 * where a node member's ref is a node NAME.
 */
export function makeOsm({ nodes, ways, relations = [] }) {
  const ids = new Map(Object.keys(nodes).map((name, i) => [name, i + 1]));
  return [
    ...Object.entries(nodes).map(([name, [lat, lon, tags = {}]]) => ({ type: 'node', id: ids.get(name), lat, lon, tags })),
    ...ways.map(w => ({ type: 'way', id: w.id, nodes: w.nodes.map(n => ids.get(n)), tags: w.tags || { highway: 'residential' } })),
    ...relations.map(r => ({ type: 'relation', id: r.id, tags: r.tags, members: r.members.map(m => ({ ...m, ref: m.type === 'node' ? ids.get(m.ref) : m.ref })) })),
  ];
}

/** A turn restriction: arriving on way `from` at node `via` (a name), `value` (e.g. no_left_turn) about way `to`. */
export function restriction(id, value, from, via, to) {
  return {
    id, tags: { type: 'restriction', restriction: value },
    members: [{ type: 'way', ref: from, role: 'from' }, { type: 'node', ref: via, role: 'via' }, { type: 'way', ref: to, role: 'to' }],
  };
}

/**
 * A tiny .osm.pbf file: a header block, then one data block holding "dense" nodes, one plain
 * node, ways and relations (protocol buffers, zlib-compressed), like a real map extract.
 * nodes: [{ id, lat, lon, tags }], plainNode: one more node stored the non-dense way,
 * ways: [{ id, refs, tags }], relations: [{ id, members: [{ type, ref, role }], tags }].
 */
export function makeOsmPbf({ nodes = [], plainNode = null, ways = [], relations = [], timestamp = 0 }) {
  const varint = n => { const out = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; out.push(b); } while (n); return Buffer.from(out); };
  const zigzag = n => (n >= 0 ? 2 * n : -2 * n - 1);
  const field = (num, wire, payload) => Buffer.concat([varint(num * 8 + wire), wire === 2 ? Buffer.concat([varint(payload.length), payload]) : varint(payload)]);
  const bytes = (num, b) => field(num, 2, Buffer.from(b));
  const packed = (num, values, { signed = false, delta = false } = {}) => {
    let last = 0;
    return bytes(num, Buffer.concat(values.map(v => { const d = delta ? v - last : v; last = v; return varint(signed ? zigzag(d) : d); })));
  };
  const strings = [''];
  const str = s => { let i = strings.indexOf(s); if (i < 0) { i = strings.length; strings.push(s); } return i; };
  const E7 = v => Math.round(v * 1e7); // stored with granularity 100 → units of 1e-7 degree

  const dense = Buffer.concat([
    packed(1, nodes.map(n => n.id), { signed: true, delta: true }),
    packed(8, nodes.map(n => E7(n.lat)), { signed: true, delta: true }),
    packed(9, nodes.map(n => E7(n.lon)), { signed: true, delta: true }),
    packed(10, nodes.flatMap(n => [...Object.entries(n.tags || {}).flatMap(([k, v]) => [str(k), str(v)]), 0])),
  ]);
  const groups = [bytes(2, bytes(2, dense))];
  if (plainNode) {
    const tags = Object.entries(plainNode.tags || {});
    groups.push(bytes(2, bytes(1, Buffer.concat([
      field(1, 0, zigzag(plainNode.id)), packed(2, tags.map(([k]) => str(k))), packed(3, tags.map(([, v]) => str(v))),
      field(8, 0, zigzag(E7(plainNode.lat))), field(9, 0, zigzag(E7(plainNode.lon))),
    ]))));
  }
  for (const w of ways) {
    const tags = Object.entries(w.tags || {});
    groups.push(bytes(2, bytes(3, Buffer.concat([
      field(1, 0, w.id), packed(2, tags.map(([k]) => str(k))), packed(3, tags.map(([, v]) => str(v))),
      packed(8, w.refs, { signed: true, delta: true }),
    ]))));
  }
  for (const r of relations) {
    const tags = Object.entries(r.tags || {});
    groups.push(bytes(2, bytes(4, Buffer.concat([
      field(1, 0, r.id), packed(2, tags.map(([k]) => str(k))), packed(3, tags.map(([, v]) => str(v))),
      packed(8, r.members.map(m => str(m.role))), packed(9, r.members.map(m => m.ref), { signed: true, delta: true }),
      packed(10, r.members.map(m => ['node', 'way', 'relation'].indexOf(m.type))),
    ]))));
  }
  const stringTable = bytes(1, Buffer.concat(strings.map(s => bytes(1, s))));
  const dataBlock = Buffer.concat([stringTable, ...groups, field(17, 0, 100)]);
  const headerBlock = Buffer.concat([bytes(4, 'OsmSchema-V0.6'), bytes(4, 'DenseNodes'), bytes(16, 'test'), field(32, 0, timestamp)]);

  const blob = (type, data) => {
    const body = Buffer.concat([field(2, 0, data.length), bytes(3, zlib.deflateSync(data))]);
    const head = Buffer.concat([bytes(1, type), field(3, 0, body.length)]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(head.length);
    return Buffer.concat([len, head, body]);
  };
  return Buffer.concat([blob('OSMHeader', headerBlock), blob('OSMData', dataBlock)]);
}
