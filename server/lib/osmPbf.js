/* ============================================================================
   FILE: server/lib/osmPbf.js               LAYER: Helpers

   IN PLAIN ENGLISH
   Reads OpenStreetMap ".osm.pbf" files: the compact format in which map
   extracts are published (we use a Singapore-only extract to build our road
   graph, see scripts/build-road-graph.js). No packages: the format is simple.

   The file is a list of BLOCKS. Each block is zlib-compressed (Node has zlib
   built in) and written in "protocol buffers", Google's compact binary
   format: a list of numbered fields, numbers written in as few bytes as they
   need ("varints"). A data block holds a table of every text it uses (tag
   names and values), then groups of nodes, ways or relations that point into
   that table. Node positions and ids are stored as differences from the
   previous node ("delta coding"), which is why they compress so well.

   readOsmPbf(bytes, handlers) calls handlers.node / way / relation for every
   element found. Leave a handler out and that kind is skipped (much faster).
   Reference: https://wiki.openstreetmap.org/wiki/PBF_Format
   ============================================================================ */

import zlib from 'node:zlib';

const NO_TAGS = Object.freeze({});
const MEMBER_TYPES = ['node', 'way', 'relation'];

/**
 * Reads a whole .osm.pbf file (a Buffer). handlers (all optional):
 *   node(id, lat, lon, tags)  way(id, nodeIds, tags)  relation(id, members [{ type, ref, role }], tags)
 * Returns the file's header: { replicationTimestamp (seconds, or null), source, writingProgram }.
 */
export function readOsmPbf(bytes, handlers = {}) {
  let pos = 0, header = { replicationTimestamp: null, source: '', writingProgram: '' };
  while (pos < bytes.length) {
    const headerLength = bytes.readUInt32BE(pos);
    pos += 4;
    const { type, dataSize } = readBlobHeader(new Reader(bytes, pos, pos + headerLength));
    pos += headerLength;
    const blob = new Reader(bytes, pos, pos + dataSize);
    pos += dataSize;
    if (type === 'OSMHeader') header = readHeaderBlock(new Reader(unpackBlob(blob)));
    else if (type === 'OSMData') readDataBlock(new Reader(unpackBlob(blob)), handlers);
  }
  return header;
}

/** Walks through a protocol-buffer message field by field. */
class Reader {
  constructor(buf, pos = 0, end = buf.length) { this.buf = buf; this.pos = pos; this.end = end; }
  more() { return this.pos < this.end; }
  /** A whole number written in 7-bit pieces (may be bigger than 32 bits: OSM ids are). */
  varint() {
    let result = 0, shift = 0, b;
    do {
      b = this.buf[this.pos++];
      result += shift < 28 ? (b & 0x7f) << shift : (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b & 0x80);
    return result;
  }
  /** A signed number in "zigzag" form (0, −1, 1, −2, … written as 0, 1, 2, 3, …). */
  svarint() { const n = this.varint(); return n % 2 === 1 ? -(n + 1) / 2 : n / 2; }
  bytes() { const len = this.varint(); const start = this.pos; this.pos += len; return this.buf.subarray(start, this.pos); }
  sub() { const len = this.varint(); const r = new Reader(this.buf, this.pos, this.pos + len); this.pos += len; return r; }
  string() { const len = this.varint(); const s = this.buf.toString('utf8', this.pos, this.pos + len); this.pos += len; return s; }
  /** A "packed" list of numbers. delta: each value is the difference from the previous one. */
  packed(signed = false, delta = false) {
    const r = this.sub(), out = [];
    let last = 0;
    while (r.more()) {
      const v = signed ? r.svarint() : r.varint();
      last = delta ? last + v : v;
      out.push(last);
    }
    return out;
  }
  skip(wireType) {
    if (wireType === 0) this.varint();
    else if (wireType === 1) this.pos += 8;
    else if (wireType === 2) { const len = this.varint(); this.pos += len; } // (not pos += varint(): that reads pos first)
    else if (wireType === 5) this.pos += 4;
    else throw new Error(`osm.pbf: unknown field type ${wireType}`);
  }
  /** Calls visit(fieldNumber, wireType) for every field; visit returns false if it did not read the value. */
  fields(visit) {
    while (this.more()) {
      const key = this.varint();
      if (visit(key >>> 3, key & 7) === false) this.skip(key & 7);
    }
  }
}

function readBlobHeader(r) {
  let type = '', dataSize = 0;
  r.fields(f => {
    if (f === 1) type = r.string();
    else if (f === 3) dataSize = r.varint();
    else return false;
  });
  return { type, dataSize };
}

/** A blob's bytes, unzipped. */
function unpackBlob(r) {
  let data = null;
  r.fields((f, w) => {
    if (f === 1) data = r.bytes();                       // stored as is
    else if (f === 3) data = zlib.inflateSync(r.bytes()); // zlib-compressed (what extracts use)
    else if (w === 2 && f >= 4) throw new Error('osm.pbf: this file uses a compression we cannot read (only zlib is supported)');
    else return false;
  });
  if (!data) throw new Error('osm.pbf: empty block');
  return data;
}

function readHeaderBlock(r) {
  const header = { replicationTimestamp: null, source: '', writingProgram: '' };
  r.fields(f => {
    if (f === 16) header.writingProgram = r.string();
    else if (f === 17) header.source = r.string();
    else if (f === 32) header.replicationTimestamp = r.varint();
    else return false;
  });
  return header;
}

function readDataBlock(r, handlers) {
  let strings = [], granularity = 100, latOffset = 0, lonOffset = 0;
  const groups = [];
  r.fields(f => {
    if (f === 1) {
      const t = r.sub();
      t.fields(g => { if (g === 1) strings.push(t.string()); else return false; });
    } else if (f === 2) groups.push(r.sub());
    else if (f === 17) granularity = r.varint();
    else if (f === 19) latOffset = r.varint();
    else if (f === 20) lonOffset = r.varint();
    else return false;
  });
  const lat = raw => (latOffset + granularity * raw) * 1e-9;
  const lon = raw => (lonOffset + granularity * raw) * 1e-9;
  const tagsOf = (keys, vals) => {
    if (!keys.length) return NO_TAGS;
    const tags = {};
    for (let i = 0; i < keys.length; i++) tags[strings[keys[i]]] = strings[vals[i]];
    return tags;
  };

  for (const g of groups) {
    g.fields(f => {
      if (f === 2 && handlers.node) readDenseNodes(g.sub(), handlers.node, strings, lat, lon);
      else if (f === 1 && handlers.node) readNode(g.sub(), handlers.node, tagsOf, lat, lon);
      else if (f === 3 && handlers.way) readWay(g.sub(), handlers.way, tagsOf);
      else if (f === 4 && handlers.relation) readRelation(g.sub(), handlers.relation, tagsOf, strings);
      else return false;
    });
  }
}

/** "Dense" nodes: ids and positions as differences; all tags in one list ending each node with 0. */
function readDenseNodes(r, visit, strings, lat, lon) {
  let ids = [], lats = [], lons = [], keysVals = [];
  r.fields(f => {
    if (f === 1) ids = r.packed(true, true);
    else if (f === 8) lats = r.packed(true, true);
    else if (f === 9) lons = r.packed(true, true);
    else if (f === 10) keysVals = r.packed();
    else return false;
  });
  let k = 0;
  for (let i = 0; i < ids.length; i++) {
    let tags = NO_TAGS;
    if (keysVals.length) {
      if (keysVals[k] !== 0) {
        tags = {};
        while (keysVals[k] !== 0) { tags[strings[keysVals[k]]] = strings[keysVals[k + 1]]; k += 2; }
      }
      k++; // the 0 that ends this node's tags
    }
    visit(ids[i], lat(lats[i]), lon(lons[i]), tags);
  }
}

function readNode(r, visit, tagsOf, lat, lon) {
  let id = 0, keys = [], vals = [], la = 0, lo = 0;
  r.fields(f => {
    if (f === 1) id = r.svarint();
    else if (f === 2) keys = r.packed();
    else if (f === 3) vals = r.packed();
    else if (f === 8) la = r.svarint();
    else if (f === 9) lo = r.svarint();
    else return false;
  });
  visit(id, lat(la), lon(lo), tagsOf(keys, vals));
}

function readWay(r, visit, tagsOf) {
  let id = 0, keys = [], vals = [], refs = [];
  r.fields(f => {
    if (f === 1) id = r.varint();
    else if (f === 2) keys = r.packed();
    else if (f === 3) vals = r.packed();
    else if (f === 8) refs = r.packed(true, true);
    else return false;
  });
  visit(id, refs, tagsOf(keys, vals));
}

function readRelation(r, visit, tagsOf, strings) {
  let id = 0, keys = [], vals = [], roles = [], ids = [], types = [];
  r.fields(f => {
    if (f === 1) id = r.varint();
    else if (f === 2) keys = r.packed();
    else if (f === 3) vals = r.packed();
    else if (f === 8) roles = r.packed();
    else if (f === 9) ids = r.packed(true, true);
    else if (f === 10) types = r.packed();
    else return false;
  });
  const members = ids.map((ref, i) => ({ type: MEMBER_TYPES[types[i]] || 'node', ref, role: strings[roles[i]] || '' }));
  visit(id, members, tagsOf(keys, vals));
}
