/* ============================================================================
   FILE: server/core/roadGraph.js           LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Builds the ROAD GRAPH that our own routing engine (astar.js) searches, from
   OpenStreetMap's raw road data, and packs it into one compact file.

   What OpenStreetMap gives us (downloaded once by scripts/build-road-graph.js):
     - NODES: points with a position, and sometimes tags (a traffic light, a bollard)
     - WAYS: roads, each a list of nodes plus tags (road type, one-way, speed limit, access)
     - RELATIONS of type "restriction": banned turns ("no left turn from road A into
       road B at this junction") and forced turns ("only straight on")

   What we keep:
     - only roads a car may use (road type and access tags), and which way they may
       be driven (oneway=yes / -1; roundabouts and expressways are one-way). Private
       roads are kept but marked RESTRICTED: only for reaching a place on them
     - each road's NORMAL-traffic speed: a share of its speed limit, or its road type's speed
     - JUNCTIONS become graph NODES. The road between two junctions is one PIECE, with
       its full shape (every bend), so routes can be drawn and LTA links matched to it
     - traffic lights (counted per piece) and barriers that block cars (bollards)
     - turn restrictions, as a list of BANNED MOVES "from this piece (driven this way)
       into that piece". "Only straight on" becomes "every other move is banned".

   DIRECTED EDGES: piece p driven forward (from its first point to its last) is edge 2p;
   driven backward it is edge 2p+1. One-way pieces have only one of the two.

   THE FILE: a short JSON header (counts, where the data came from), then the typed
   arrays, gzip-compressed. encodeGraph / decodeGraph turn a graph into bytes and back.
   ============================================================================ */

import zlib from 'node:zlib';
import { SETTINGS } from './settings.js';
import { toMetres, bearingDeg } from './geo.js';

export const FORWARD = 1, BACKWARD = 2;        // pieceDirs bits: which ways a piece may be driven...
export const RESTRICTED = 4;                    // ...and whether it is only for reaching places on it (access=private)
export const NODE_SIGNAL = 1, NODE_BARRIER = 2; // nodeFlags bits
const E7 = 1e7;                                 // positions are stored as whole 1/10,000,000ths of a degree (~1 cm)

/**
 * OpenStreetMap elements (nodes, ways, restriction relations, as Overpass's JSON gives them)
 * → the road graph. meta is copied into the graph (where the data came from, when).
 */
export function buildRoadGraph(elements, { settings = SETTINGS.roadGraph, meta = {} } = {}) {
  const types = Object.keys(settings.speedKmh);
  const typeId = new Map(types.map((t, i) => [t, i]));
  const osmNodes = new Map(), osmWays = [], osmRelations = [];
  for (const el of elements) {
    if (el.type === 'node') osmNodes.set(el.id, el);
    else if (el.type === 'way') osmWays.push(el);
    else if (el.type === 'relation') osmRelations.push(el);
  }
  const stats = {
    osmNodes: osmNodes.size, osmWays: osmWays.length, roads: 0, roadsSkipped: 0,
    restrictions: 0,
    restrictionsSkipped: {
      notForCars: 0, unknownType: 0, viaWay: 0,
      junctionNotOnOurRoads: 0, cannotArriveFrom: 0, cannotLeaveBy_no: 0, cannotLeaveBy_only: 0,
    },
  };

  // STEP 1: the roads a car may use, with their direction(s) and normal speed.
  const allRoads = [];
  for (const w of osmWays) {
    const road = carRoad(w.tags || {}, settings, typeId);
    const refs = (w.nodes || []).filter(id => osmNodes.has(id)); // (a download can miss a node at its edge)
    if (!road || refs.length < 2) { stats.roadsSkipped++; continue; }
    allRoads.push({ osmId: w.id, refs, ...road });
  }
  stats.roads = allRoads.length;

  // STEP 1a: cut roads where they cross a national border (an admin_level=2 boundary in the data:
  // the extract reaches into Johor Bahru, joined by the Causeway and the Second Link). Step 1b then
  // keeps the bigger side, Singapore. Routes never cross a border checkpoint.
  const border = borderLines(osmRelations, osmWays, osmNodes);
  const cutRoads = border.segments.length ? cutAtBorders(allRoads, border, osmNodes, stats) : allRoads;

  // STEP 1b: keep only the main road network: the biggest set of roads where every road can be
  // reached from every other one (one-ways respected). Bits you can drive into but never out of
  // (a one-way into a mapped-as-closed car park), or islands with no road link, are dropped,
  // so a start point is never placed on a road that leads nowhere.
  const roads = keepMainNetwork(cutRoads, stats);

  // STEP 2: which OSM nodes become graph nodes: where roads meet or end, every turn-restriction
  // junction, and every blocking barrier (so the search can stop there).
  const uses = new Map();
  for (const r of roads) {
    r.refs.forEach((id, i) => uses.set(id, (uses.get(id) || 0) + (i === 0 || i === r.refs.length - 1 ? 2 : 1)));
  }
  const viaNodes = new Set();
  for (const rel of osmRelations) for (const m of rel.members || []) if (m.type === 'node' && m.role === 'via') viaNodes.add(m.ref);
  const flagsOf = id => {
    const tags = osmNodes.get(id).tags || {};
    return (tags.highway === 'traffic_signals' ? NODE_SIGNAL : 0) | (blocksCars(tags, settings) ? NODE_BARRIER : 0);
  };
  const isGraphNode = id => uses.get(id) >= 2 || viaNodes.has(id) || (flagsOf(id) & NODE_BARRIER);

  const nodeIndex = new Map(); // OSM node id → graph node number
  const nodeLat = [], nodeLon = [], nodeFlags = [];
  const graphNode = id => {
    let i = nodeIndex.get(id);
    if (i === undefined) {
      const n = osmNodes.get(id);
      i = nodeIndex.size;
      nodeIndex.set(id, i);
      nodeLat.push(Math.round(n.lat * E7));
      nodeLon.push(Math.round(n.lon * E7));
      nodeFlags.push(flagsOf(id));
    }
    return i;
  };

  // STEP 3: cut every road into pieces at graph nodes.
  const P = { from: [], to: [], way: [], type: [], dirs: [], kmhFwd: [], kmhBack: [], signals: [], points: [0] };
  const pointLat = [], pointLon = [];
  const piecesOfRoad = roads.map(() => []);
  roads.forEach((r, roadIdx) => {
    let start = 0;
    for (let k = 1; k < r.refs.length; k++) {
      if (k < r.refs.length - 1 && !isGraphNode(r.refs[k])) continue;
      const refs = r.refs.slice(start, k + 1).filter((id, i, all) => i === 0 || id !== all[i - 1]);
      start = k;
      if (refs.length < 2) continue;
      piecesOfRoad[roadIdx].push(P.from.length);
      P.from.push(graphNode(refs[0]));
      P.to.push(graphNode(refs[refs.length - 1]));
      P.way.push(roadIdx);
      P.type.push(r.type);
      P.dirs.push(r.dirs);
      P.kmhFwd.push(r.kmhFwd);
      P.kmhBack.push(r.kmhBack);
      P.signals.push(refs.slice(1, -1).filter(id => flagsOf(id) & NODE_SIGNAL).length);
      for (const id of refs) {
        const n = osmNodes.get(id);
        pointLat.push(Math.round(n.lat * E7));
        pointLon.push(Math.round(n.lon * E7));
      }
      P.points.push(pointLat.length);
    }
  });

  const graph = {
    meta: { ...meta, types, stats },
    nodeLat: Int32Array.from(nodeLat), nodeLon: Int32Array.from(nodeLon), nodeFlags: Uint8Array.from(nodeFlags),
    pieceFrom: Int32Array.from(P.from), pieceTo: Int32Array.from(P.to), pieceWay: Int32Array.from(P.way),
    pieceType: Uint8Array.from(P.type), pieceDirs: Uint8Array.from(P.dirs),
    pieceKmhFwd: Uint8Array.from(P.kmhFwd, Math.round), pieceKmhBack: Uint8Array.from(P.kmhBack, Math.round),
    pieceSignals: Uint8Array.from(P.signals, n => Math.min(n, 255)), piecePoints: Int32Array.from(P.points),
    pointLat: Int32Array.from(pointLat), pointLon: Int32Array.from(pointLon),
    wayOsmId: Float64Array.from(roads, r => r.osmId),
    bans: new Int32Array(0),
  };

  // STEP 4: turn restrictions → banned moves between directed edges.
  graph.bans = turnRestrictionsToBans({ graph, osmRelations, nodeIndex, roads, piecesOfRoad, stats });
  stats.nodes = graph.nodeLat.length;
  stats.pieces = graph.pieceFrom.length;
  stats.points = graph.pointLat.length;
  stats.bannedMoves = graph.bans.length / 2;
  return graph;
}

/**
 * One OSM way's tags → { type, dirs, kmhFwd, kmhBack } if a car may drive on it, else null.
 */
export function carRoad(tags, settings = SETTINGS.roadGraph, typeId = new Map(Object.keys(settings.speedKmh).map((t, i) => [t, i]))) {
  const type = tags.highway;
  if (!typeId.has(type) || tags.area === 'yes' || tags.service === 'emergency_access') return null;
  const access = tags.motorcar ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  if (access && settings.noCarAccess.includes(access)) return null;
  const restricted = Boolean(access && settings.restrictedAccess.includes(access));

  // Which way(s) it may be driven.
  const oneway = tags.oneway;
  if (oneway === 'reversible' || oneway === 'alternating') return null; // changes during the day: skip
  let fwd = true, back = true;
  if (oneway === 'yes' || oneway === 'true' || oneway === '1') back = false;
  else if (oneway === '-1' || oneway === 'reverse') fwd = false;
  else if (oneway !== 'no' && (tags.junction === 'roundabout' || tags.junction === 'circular'
    || type === 'motorway' || type === 'motorway_link')) back = false; // one-way unless tagged otherwise
  if (!fwd && !back) return null;

  // Normal-traffic speed: a share of the speed limit, else the road type's speed.
  const typeKmh = (type === 'service' && settings.serviceKmh[tags.service]) || settings.speedKmh[type];
  const speed = raw => {
    const limit = parseMaxspeed(raw);
    if (!limit) return typeKmh;
    const kmh = limit * settings.maxspeedShare;
    return settings.neverFasterThanType.includes(type) ? Math.min(kmh, typeKmh) : kmh;
  };
  return {
    type: typeId.get(type),
    dirs: (fwd ? FORWARD : 0) | (back ? BACKWARD : 0) | (restricted ? RESTRICTED : 0),
    kmhFwd: Math.max(1, speed(tags['maxspeed:forward'] ?? tags.maxspeed)),
    kmhBack: Math.max(1, speed(tags['maxspeed:backward'] ?? tags.maxspeed)),
  };
}

/** "70" → 70, "40 mph" → 64.4, anything else ("SG:urban", "50;70") → null. */
export function parseMaxspeed(raw) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?\s*$/i.exec(raw ?? '');
  if (!m) return null;
  const v = Number(m[1]) * (/mph/i.test(m[2] || '') ? 1.609 : 1);
  return v > 0 ? v : null;
}

/**
 * National borders in the data (members of admin_level=2 boundary relations):
 * { segments: [[ax, ay, bx, by] in metres], nodeIds: Set of the OSM nodes on them }.
 */
function borderLines(relations, ways, nodes) {
  const wayById = new Map(ways.map(w => [w.id, w]));
  const segments = [], nodeIds = new Set();
  for (const rel of relations) {
    const tags = rel.tags || {};
    if (tags.boundary !== 'administrative' || tags.admin_level !== '2') continue;
    for (const m of rel.members || []) {
      const refs = m.type === 'way' ? (wayById.get(m.ref)?.nodes || []).filter(id => nodes.has(id)) : [];
      refs.forEach(id => nodeIds.add(id));
      for (let k = 0; k + 1 < refs.length; k++) {
        const a = nodes.get(refs[k]), b = nodes.get(refs[k + 1]);
        segments.push([...toMetres(a.lat, a.lon), ...toMetres(b.lat, b.lon)]);
      }
    }
  }
  return { segments, nodeIds };
}

/**
 * Roads cut where they cross a border: a stretch crossing a border line is dropped, and so is
 * a point ON the border (the Causeway's road shares a point with the border line).
 */
function cutAtBorders(roads, { segments: borders, nodeIds }, nodes, stats) {
  const crosses = (a, b) => borders.some(([cx, cy, dx, dy]) => {
    const side = (px, py, qx, qy, rx, ry) => Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px));
    return side(a[0], a[1], b[0], b[1], cx, cy) * side(a[0], a[1], b[0], b[1], dx, dy) < 0
      && side(cx, cy, dx, dy, a[0], a[1]) * side(cx, cy, dx, dy, b[0], b[1]) < 0;
  });
  // Only stretches near a border need the full check: compare bounding boxes first.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [ax, ay, bx, by] of borders) {
    minX = Math.min(minX, ax, bx); maxX = Math.max(maxX, ax, bx); minY = Math.min(minY, ay, by); maxY = Math.max(maxY, ay, by);
  }
  const xy = id => { const n = nodes.get(id); return toMetres(n.lat, n.lon); };
  const out = [];
  stats.cutAtBorder = 0;
  for (const r of roads) {
    let run = [];
    const cut = () => { stats.cutAtBorder++; if (run.length >= 2) out.push({ ...r, refs: run }); run = []; };
    for (let k = 0; k < r.refs.length; k++) {
      if (nodeIds.has(r.refs[k])) { cut(); continue; } // a point on the border: drop it (and its stretches)
      if (run.length) {
        const a = xy(run[run.length - 1]), b = xy(r.refs[k]);
        const near = Math.max(a[0], b[0]) >= minX && Math.min(a[0], b[0]) <= maxX && Math.max(a[1], b[1]) >= minY && Math.min(a[1], b[1]) <= maxY;
        if (near && crosses(a, b)) cut();
      }
      run.push(r.refs[k]);
    }
    if (run.length >= 2) out.push({ ...r, refs: run });
  }
  return out;
}

/**
 * The roads (or parts of roads) inside the biggest STRONGLY CONNECTED network: every point in it
 * can be reached from every other, driving the allowed way. Found with Tarjan's method (one pass,
 * written without recursion so a big island does not overflow the call stack). A road that leaves
 * the network part-way is cut into the parts that stay inside.
 */
function keepMainNetwork(roads, stats) {
  const number = new Map(); // OSM node id → 0, 1, 2, …
  for (const r of roads) for (const id of r.refs) if (!number.has(id)) number.set(id, number.size);
  const n = number.size;
  const out = new Int32Array(n + 1);
  const forEachLink = visit => {
    for (const r of roads) {
      for (let k = 0; k + 1 < r.refs.length; k++) {
        const a = number.get(r.refs[k]), b = number.get(r.refs[k + 1]);
        if (r.dirs & FORWARD) visit(a, b);
        if (r.dirs & BACKWARD) visit(b, a);
      }
    }
  };
  forEachLink(a => { out[a + 1]++; });
  for (let i = 0; i < n; i++) out[i + 1] += out[i];
  const next = new Int32Array(out[n]), fill = out.slice(0, n);
  forEachLink((a, b) => { next[fill[a]++] = b; });

  const index = new Int32Array(n).fill(-1), low = new Int32Array(n), group = new Int32Array(n);
  const onStack = new Uint8Array(n), stack = new Int32Array(n), calls = new Int32Array(n), at = new Int32Array(n);
  let sp = 0, cp = 0, counter = 0, groups = 0;
  const sizes = [];
  for (let s = 0; s < n; s++) {
    if (index[s] !== -1) continue;
    index[s] = low[s] = counter++; stack[sp++] = s; onStack[s] = 1; calls[cp] = s; at[cp++] = out[s];
    while (cp) {
      const v = calls[cp - 1];
      if (at[cp - 1] < out[v + 1]) {
        const w = next[at[cp - 1]++];
        if (index[w] === -1) {
          index[w] = low[w] = counter++; stack[sp++] = w; onStack[w] = 1; calls[cp] = w; at[cp++] = out[w];
        } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
      } else {
        cp--;
        if (cp) low[calls[cp - 1]] = Math.min(low[calls[cp - 1]], low[v]);
        if (low[v] === index[v]) {
          let w, size = 0;
          do { w = stack[--sp]; onStack[w] = 0; group[w] = groups; size++; } while (w !== v);
          sizes.push(size);
          groups++;
        }
      }
    }
  }
  let main = 0;
  for (let k = 1; k < sizes.length; k++) if (sizes[k] > sizes[main]) main = k; // (no Math.max(...sizes): too many)
  const inMain = id => group[number.get(id)] === main;

  const kept = [];
  for (const r of roads) {
    let run = [];
    const finish = () => { if (run.length >= 2) kept.push({ ...r, refs: run }); run = []; };
    for (let k = 0; k < r.refs.length; k++) {
      if (inMain(r.refs[k])) run.push(r.refs[k]);
      else finish();
    }
    finish();
  }
  stats.networkNodes = sizes[main] || 0;
  stats.nodesOutsideNetwork = n - (sizes[main] || 0);
  return kept;
}

/** True when a node's tags say a car cannot pass it (a bollard, a block…). */
function blocksCars(tags, settings) {
  if (!tags.barrier || settings.passableBarriers.includes(tags.barrier)) return false;
  const access = tags.motorcar ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  return !['yes', 'designated', 'permissive', 'destination'].includes(access);
}

// ---------------------------------------------------------------------------
// Turn restrictions
// ---------------------------------------------------------------------------

/**
 * OSM restriction relations → Int32Array of banned moves [fromEdge, toEdge, fromEdge, toEdge, ...].
 * A restriction says: arriving at junction VIA on road FROM, you may not (no_*) / may only (only_*)
 * leave on road TO. We find the directed edges that arrive at VIA along FROM and leave along TO.
 * If a road passes THROUGH the junction (instead of ending there, as OSM asks), both of its
 * directions qualify; then the turn's kind (left/right/straight) picks the right one.
 * Restrictions via a ROAD (not a node) are rare and skipped (counted in stats).
 */
function turnRestrictionsToBans({ graph, osmRelations, nodeIndex, roads, piecesOfRoad, stats }) {
  const skipped = stats.restrictionsSkipped;
  const roadIndex = new Map(); // OSM way id → our road numbers (a way cut by keepMainNetwork has several)
  roads.forEach((r, i) => push(roadIndex, r.osmId, i));
  const { pieceFrom, pieceTo, pieceDirs } = graph;
  const ends = pieceEndBearings(graph);
  const D = pieceFrom.length * 2;

  // Directed edges of road r that ARRIVE at node v / LEAVE node v.
  const arriving = (r, v) => piecesOfRoad[r].flatMap(p => [
    ...(pieceTo[p] === v && pieceDirs[p] & FORWARD ? [2 * p] : []),
    ...(pieceFrom[p] === v && pieceDirs[p] & BACKWARD ? [2 * p + 1] : []),
  ]);
  const leaving = (r, v) => piecesOfRoad[r].flatMap(p => [
    ...(pieceFrom[p] === v && pieceDirs[p] & FORWARD ? [2 * p] : []),
    ...(pieceTo[p] === v && pieceDirs[p] & BACKWARD ? [2 * p + 1] : []),
  ]);
  const allLeaving = new Map(); // node → every edge leaving it (for only_*)
  for (let p = 0; p < pieceFrom.length; p++) {
    if (pieceDirs[p] & FORWARD) push(allLeaving, pieceFrom[p], 2 * p);
    if (pieceDirs[p] & BACKWARD) push(allLeaving, pieceTo[p], 2 * p + 1);
  }

  const banned = new Set();
  for (const rel of osmRelations) {
    const tags = rel.tags || {};
    if (tags.type !== 'restriction' && tags.type !== 'restriction:motorcar') continue;
    const value = tags['restriction:motorcar'] ?? tags['restriction:motor_vehicle'] ?? (tags.type === 'restriction' ? tags.restriction : undefined);
    const except = (tags.except || '').split(';').map(s => s.trim());
    if (!value || except.includes('motorcar') || except.includes('motor_vehicle')) { skipped.notForCars++; continue; }
    const m = /^(no|only)_(left_turn|right_turn|straight_on|u_turn|entry|exit)$/.exec(value);
    if (!m) { skipped.unknownType++; continue; }
    const [, kind, turn] = m;

    const members = rel.members || [];
    const vias = members.filter(x => x.role === 'via');
    if (vias.some(x => x.type === 'way')) { skipped.viaWay++; continue; }
    const v = vias.length === 1 ? nodeIndex.get(vias[0].ref) : undefined;
    const roadsWithRole = role => members.filter(x => x.type === 'way' && x.role === role).flatMap(x => roadIndex.get(x.ref) || []);
    if (v === undefined) { skipped.junctionNotOnOurRoads++; continue; }
    // (No edge = that move cannot happen anyway: e.g. the "to" road is one-way INTO the junction,
    // or the road is not one a car may use. Nothing to ban.)
    const fromEdges = roadsWithRole('from').flatMap(r => arriving(r, v));
    if (!fromEdges.length) { skipped.cannotArriveFrom++; continue; }
    const toEdges = roadsWithRole('to').flatMap(r => leaving(r, v));
    if (!toEdges.length) { skipped[`cannotLeaveBy_${kind}`]++; continue; }

    let pairs = fromEdges.flatMap(e => toEdges.map(f => [e, f]));
    if (pairs.length > 1) { // a road passes through the junction: keep the moves that match the turn
      const fitting = pairs.filter(([e, f]) => turnFits(turn, e, f, ends));
      if (fitting.length) pairs = fitting;
    }
    stats.restrictions++;
    if (kind === 'no') {
      for (const [e, f] of pairs) banned.add(e * D + f);
    } else { // only_*: from each "from" edge, every other way out is banned
      for (const e of new Set(pairs.map(([e]) => e))) {
        const allowed = new Set(pairs.filter(([x]) => x === e).map(([, f]) => f));
        for (const f of allLeaving.get(v) || []) if (!allowed.has(f)) banned.add(e * D + f);
      }
    }
  }
  const out = new Int32Array(banned.size * 2);
  let i = 0;
  for (const key of [...banned].sort((a, b) => a - b)) { out[i++] = Math.floor(key / D); out[i++] = key % D; }
  return out;
}

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

/** Does the move e → f look like this kind of turn? (deflection: + = right, − = left) */
function turnFits(turn, e, f, ends) {
  const d = deflectionDeg(ends.end[e], ends.start[f]);
  if (turn === 'left_turn') return d < -15;
  if (turn === 'right_turn') return d > 15;
  if (turn === 'straight_on') return Math.abs(d) < 50;
  if (turn === 'u_turn') return f === (e ^ 1) || Math.abs(d) > 140;
  return true; // entry / exit: any move between those roads
}

/** How much a driver turns going from heading a to heading b: −180…180 degrees, + = right. */
export function deflectionDeg(a, b) {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/**
 * Compass heading of every directed edge where it starts and where it ends
 * (from its first / last stretch of non-zero length). → { start: Float32Array, end: Float32Array }
 */
export function pieceEndBearings(graph) {
  const { piecePoints, pointLat, pointLon } = graph;
  const P = piecePoints.length - 1;
  const start = new Float32Array(2 * P), end = new Float32Array(2 * P);
  const xy = i => toMetres(pointLat[i] / E7, pointLon[i] / E7);
  for (let p = 0; p < P; p++) {
    const a = piecePoints[p], b = piecePoints[p + 1] - 1;
    let i = a + 1;
    while (i < b && pointLat[i] === pointLat[a] && pointLon[i] === pointLon[a]) i++;
    let j = b - 1;
    while (j > a && pointLat[j] === pointLat[b] && pointLon[j] === pointLon[b]) j--;
    start[2 * p] = bearingDeg(xy(a), xy(i));
    end[2 * p] = bearingDeg(xy(j), xy(b));
    start[2 * p + 1] = bearingDeg(xy(b), xy(j));
    end[2 * p + 1] = bearingDeg(xy(i), xy(a));
  }
  return { start, end };
}

// ---------------------------------------------------------------------------
// The file: header + typed arrays, gzip-compressed
// ---------------------------------------------------------------------------

const MAGIC = 'RRSGRG01';
// Every array in the file, in order. delta: stored as differences from the previous value
// (positions along a road differ by little, so the file compresses far better).
const ARRAYS = [
  ['nodeLat', Int32Array, true], ['nodeLon', Int32Array, true], ['nodeFlags', Uint8Array],
  ['pieceFrom', Int32Array, true], ['pieceTo', Int32Array, true], ['pieceWay', Int32Array, true],
  ['pieceType', Uint8Array], ['pieceDirs', Uint8Array], ['pieceKmhFwd', Uint8Array], ['pieceKmhBack', Uint8Array],
  ['pieceSignals', Uint8Array], ['piecePoints', Int32Array, true],
  ['pointLat', Int32Array, true], ['pointLon', Int32Array, true],
  ['wayOsmId', Float64Array], ['bans', Int32Array],
];

/** The graph → one gzip-compressed Buffer. */
export function encodeGraph(graph) {
  const chunks = [];
  for (const [name, Type, delta] of ARRAYS) {
    const a = graph[name];
    if (!(a instanceof Type)) throw new Error(`encodeGraph: ${name} must be a ${Type.name}`);
    const stored = delta ? toDeltas(a) : a;
    chunks.push(Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength), Buffer.alloc(pad8(stored.byteLength)));
  }
  const header = Buffer.from(JSON.stringify({ meta: graph.meta, lengths: ARRAYS.map(([name]) => graph[name].length) }));
  const top = Buffer.alloc(12);
  top.write(MAGIC, 0, 'latin1');
  top.writeUInt32LE(header.length, 8);
  return zlib.gzipSync(Buffer.concat([top, header, Buffer.alloc(pad8(12 + header.length)), ...chunks]), { level: 9 });
}

/** One Buffer from encodeGraph → the graph. */
export function decodeGraph(gz) {
  const bytes = zlib.gunzipSync(gz);
  if (bytes.toString('latin1', 0, 8) !== MAGIC) throw new Error('Not a Reroute SG road graph file (or an old format: build it again)');
  const headerLength = bytes.readUInt32LE(8);
  const { meta, lengths } = JSON.parse(bytes.toString('utf8', 12, 12 + headerLength));
  let offset = 12 + headerLength + pad8(12 + headerLength);
  const graph = { meta };
  ARRAYS.forEach(([name, Type, delta], k) => {
    const byteLength = lengths[k] * Type.BYTES_PER_ELEMENT;
    const a = new Type(lengths[k]);
    new Uint8Array(a.buffer).set(bytes.subarray(offset, offset + byteLength)); // copy: keeps the array aligned
    graph[name] = delta ? fromDeltas(a) : a;
    offset += byteLength + pad8(byteLength);
  });
  return graph;
}

const pad8 = n => (8 - (n % 8)) % 8;
function toDeltas(a) {
  const out = new a.constructor(a.length);
  for (let i = a.length - 1; i > 0; i--) out[i] = a[i] - a[i - 1];
  if (a.length) out[0] = a[0];
  return out;
}
function fromDeltas(a) {
  for (let i = 1; i < a.length; i++) a[i] += a[i - 1];
  return a;
}
