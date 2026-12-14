// Tests for building our own road graph from OpenStreetMap data (server/core/roadGraph.js),
// the compact file it is saved in, and the .osm.pbf map-file reader (server/lib/osmPbf.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoadGraph, encodeGraph, decodeGraph, carRoad, parseMaxspeed, FORWARD, BACKWARD, RESTRICTED, NODE_SIGNAL, NODE_BARRIER } from '../server/core/roadGraph.js';
import { readOsmPbf } from '../server/lib/osmPbf.js';
import { makeOsm, makeOsmPbf, restriction } from './helpers.js';

// A small loop of streets: A─B─C on top, D─E─F below, joined at both ends and the middle.
const nodes = {
  A: [1.302, 103.800], B: [1.302, 103.802], C: [1.302, 103.804],
  D: [1.300, 103.800], E: [1.300, 103.802], F: [1.300, 103.804],
};
const loop = [
  { id: 1, nodes: ['A', 'B', 'C'] }, { id: 2, nodes: ['D', 'E', 'F'] },
  { id: 3, nodes: ['A', 'D'] }, { id: 4, nodes: ['B', 'E'] }, { id: 5, nodes: ['C', 'F'] },
];
const build = (extra = {}) => buildRoadGraph(makeOsm({ nodes: { ...nodes, ...extra.nodes }, ways: [...loop, ...(extra.ways || [])], relations: extra.relations }));

test('only roads a car may use are kept: no footpaths, bus-only roads or areas; private roads are kept but marked', () => {
  const graph = build({
    nodes: { X: [1.301, 103.801] },
    ways: [
      { id: 10, nodes: ['A', 'X', 'E'], tags: { highway: 'footway' } },
      { id: 11, nodes: ['B', 'X'], tags: { highway: 'service', access: 'private' } },
      { id: 12, nodes: ['C', 'X'], tags: { highway: 'primary', motor_vehicle: 'no', motorcar: 'yes' } }, // cars allowed
      { id: 13, nodes: ['D', 'X'], tags: { highway: 'service', psv: 'yes', access: 'psv' } },
      { id: 14, nodes: ['F', 'X'], tags: { highway: 'pedestrian', area: 'yes' } },
    ],
  });
  const kept = [...new Set(graph.pieceWay)].map(i => graph.wayOsmId[i]).sort((a, b) => a - b);
  assert.deepEqual(kept, [1, 2, 3, 4, 5, 11, 12]);
  const privateRoad = [...graph.pieceWay].findIndex(i => graph.wayOsmId[i] === 11);
  assert.equal(graph.pieceDirs[privateRoad] & RESTRICTED, RESTRICTED, 'access=private: only for reaching places on it');
});

test('one-way roads: oneway=yes / -1, roundabouts and expressways are one-way unless tagged otherwise', () => {
  const dirs = tags => carRoad(tags)?.dirs;
  assert.equal(dirs({ highway: 'residential' }), FORWARD | BACKWARD);
  assert.equal(dirs({ highway: 'residential', oneway: 'yes' }), FORWARD);
  assert.equal(dirs({ highway: 'residential', oneway: '-1' }), BACKWARD);
  assert.equal(dirs({ highway: 'primary', junction: 'roundabout' }), FORWARD);
  assert.equal(dirs({ highway: 'motorway' }), FORWARD);
  assert.equal(dirs({ highway: 'motorway_link' }), FORWARD);
  assert.equal(dirs({ highway: 'motorway', oneway: 'no' }), FORWARD | BACKWARD);
  assert.equal(dirs({ highway: 'primary', oneway: 'reversible' }), undefined, 'changes direction during the day: skipped');
});

test('normal speed: 80% of the speed limit, the road type\'s speed without one; small roads never faster than their type', () => {
  assert.equal(carRoad({ highway: 'primary', maxspeed: '70' }).kmhFwd, 56);
  assert.equal(carRoad({ highway: 'primary' }).kmhFwd, 48);
  assert.equal(carRoad({ highway: 'residential', maxspeed: '50' }).kmhFwd, 25, 'a 50 sign does not make an estate street a shortcut');
  assert.equal(carRoad({ highway: 'service', service: 'parking_aisle' }).kmhFwd, 8);
  const split = carRoad({ highway: 'secondary', 'maxspeed:forward': '60', 'maxspeed:backward': '40' });
  assert.deepEqual([split.kmhFwd, split.kmhBack], [48, 32]);
  assert.equal(parseMaxspeed('40 mph').toFixed(1), '64.4');
  assert.equal(parseMaxspeed('SG:urban'), null);
});

test('junctions become graph nodes, the road between two junctions one piece with its full shape', () => {
  const graph = build({ nodes: { M: [1.3021, 103.8010] }, ways: [{ id: 6, nodes: ['A', 'M', 'B'] }] });
  // A, B, C, D, E, F are junctions; M is only a bend in road 6, so it is not a junction.
  assert.equal(graph.nodeLat.length, 6);
  const piece = [...graph.pieceWay].findIndex(i => graph.wayOsmId[i] === 6);
  assert.equal(graph.piecePoints[piece + 1] - graph.piecePoints[piece], 3, 'A, the bend M, B');
});

test('traffic lights are counted and bollards block the road; other barriers (gates) do not', () => {
  const graph = buildRoadGraph(makeOsm({
    nodes: { ...nodes, S: [1.302, 103.801, { highway: 'traffic_signals' }], P: [1.300, 103.801, { barrier: 'bollard' }], G: [1.301, 103.804, { barrier: 'lift_gate' }] },
    ways: [{ id: 1, nodes: ['A', 'S', 'B', 'C'] }, { id: 2, nodes: ['D', 'P', 'E', 'F'] }, { id: 3, nodes: ['A', 'D'] }, { id: 4, nodes: ['B', 'E'] }, { id: 5, nodes: ['C', 'G', 'F'] }],
  }));
  const flagsAt = ([lat, lon]) => graph.nodeFlags[[...graph.nodeLat].findIndex((v, i) => v === Math.round(lat * 1e7) && graph.nodeLon[i] === Math.round(lon * 1e7))];
  assert.equal([...graph.pieceSignals].reduce((a, b) => a + b, 0), 1, 'the light on A–B (inside a piece)');
  assert.equal(flagsAt([1.300, 103.801]) & NODE_BARRIER, NODE_BARRIER, 'the bollard is a junction the search cannot pass');
  assert.equal(flagsAt([1.301, 103.804]), undefined, 'a lift gate is passable: not even a junction');
  assert.equal(NODE_SIGNAL, 1);
});

test('only the main road network is kept: an island and a one-way road with no way out are dropped', () => {
  const graph = build({
    nodes: { I: [1.310, 103.810], J: [1.310, 103.812], T: [1.298, 103.802] },
    ways: [
      { id: 20, nodes: ['I', 'J'] },                                          // not connected to anything
      { id: 21, nodes: ['E', 'T'], tags: { highway: 'service', oneway: 'yes' } }, // in, but no way out
    ],
  });
  const kept = new Set([...graph.pieceWay].map(i => graph.wayOsmId[i]));
  assert.ok(!kept.has(20) && !kept.has(21));
  assert.ok(graph.meta.stats.nodesOutsideNetwork >= 3);
});

test('roads are cut where they cross a national border; the bigger side is kept', () => {
  const graph = build({
    nodes: { M: [1.303, 103.802], N: [1.306, 103.802], K: [1.308, 103.802], L: [1.308, 103.804], W1: [1.304, 103.790], W2: [1.304, 103.820] },
    ways: [
      { id: 30, nodes: ['B', 'M', 'N'] },         // crosses the border line (lat 1.304) between M and N
      { id: 31, nodes: ['N', 'K', 'L', 'N'] },    // a loop on the other side
      { id: 99, nodes: ['W1', 'W2'], tags: {} },  // the border line itself (not a road)
    ],
    relations: [{ id: 50, tags: { boundary: 'administrative', admin_level: '2' }, members: [{ type: 'way', ref: 99, role: 'outer' }] }],
  });
  const kept = new Set([...graph.pieceWay].map(i => graph.wayOsmId[i]));
  assert.ok(!kept.has(31), 'roads across the border are gone');
  assert.ok(kept.has(1) && kept.has(30), 'the near part of the crossing road stays');
  assert.equal(graph.meta.stats.cutAtBorder, 1);
});

test('turn restrictions become banned moves; "only" restrictions ban every other way out', () => {
  // At E, arriving from D (road 2 is D–E–F, so cut it into two roads first).
  const ways = [{ id: 1, nodes: ['A', 'B', 'C'] }, { id: 21, nodes: ['D', 'E'] }, { id: 22, nodes: ['E', 'F'] },
    { id: 3, nodes: ['A', 'D'] }, { id: 4, nodes: ['B', 'E'] }, { id: 5, nodes: ['C', 'F'] }];
  const no = buildRoadGraph(makeOsm({ nodes, ways, relations: [restriction(40, 'no_left_turn', 21, 'E', 4)] }));
  assert.equal(no.bans.length / 2, 1, 'one banned move: D→E then left into E→B');
  const only = buildRoadGraph(makeOsm({ nodes, ways, relations: [restriction(41, 'only_straight_on', 21, 'E', 22)] }));
  assert.equal(only.bans.length / 2, 2, 'turning left (to B) and back (to D) are banned');
  const notForCars = buildRoadGraph(makeOsm({ nodes, ways, relations: [{ ...restriction(42, 'no_left_turn', 21, 'E', 4), tags: { type: 'restriction', restriction: 'no_left_turn', except: 'motorcar' } }] }));
  assert.equal(notForCars.bans.length, 0);
  assert.equal(notForCars.meta.stats.restrictionsSkipped.notForCars, 1);
});

test('the graph file: everything survives being packed and unpacked', () => {
  const graph = buildRoadGraph(makeOsm({
    nodes: { ...nodes, S: [1.302, 103.801, { highway: 'traffic_signals' }] },
    ways: [{ id: 1, nodes: ['A', 'S', 'B', 'C'], tags: { highway: 'primary', maxspeed: '60' } }, ...loop.slice(1)],
    relations: [restriction(40, 'no_right_turn', 3, 'D', 2)],
  }), { meta: { source: 'test' } });
  assert.ok(graph.bans.length > 0);
  const again = decodeGraph(encodeGraph(graph));
  for (const [name, value] of Object.entries(graph)) {
    if (name === 'meta') assert.deepEqual(again.meta, value);
    else assert.deepEqual([...again[name]], [...value], name);
  }
  assert.throws(() => decodeGraph(Buffer.from('not a graph')), /incorrect header check|Not a Reroute SG road graph/);
});

test('.osm.pbf files: nodes (dense and plain), ways, relations and the data date are read', () => {
  const file = makeOsmPbf({
    timestamp: 1796776203,
    nodes: [
      { id: 12345678901, lat: 1.3012345, lon: 103.8012345, tags: { highway: 'traffic_signals' } }, // an id beyond 32 bits
      { id: 12345678800, lat: 1.2999999, lon: 103.7999999 },                                       // ids going DOWN (negative difference)
    ],
    plainNode: { id: 7, lat: 1.31, lon: 103.9, tags: { barrier: 'bollard' } },
    ways: [{ id: 500, refs: [12345678901, 12345678800, 7], tags: { highway: 'primary', name: 'Orchard Road' } }],
    relations: [{ id: 900, tags: { type: 'restriction', restriction: 'no_u_turn' }, members: [
      { type: 'way', ref: 500, role: 'from' }, { type: 'node', ref: 7, role: 'via' }, { type: 'way', ref: 500, role: 'to' }] }],
  });
  const seen = { nodes: [], ways: [], relations: [] };
  const header = readOsmPbf(file, {
    node: (id, lat, lon, tags) => seen.nodes.push({ id, lat: +lat.toFixed(7), lon: +lon.toFixed(7), tags }),
    way: (id, refs, tags) => seen.ways.push({ id, refs, tags }),
    relation: (id, members, tags) => seen.relations.push({ id, members, tags }),
  });
  assert.equal(header.replicationTimestamp, 1796776203);
  assert.deepEqual(seen.nodes, [
    { id: 12345678901, lat: 1.3012345, lon: 103.8012345, tags: { highway: 'traffic_signals' } },
    { id: 12345678800, lat: 1.2999999, lon: 103.7999999, tags: {} },
    { id: 7, lat: 1.31, lon: 103.9, tags: { barrier: 'bollard' } },
  ]);
  assert.deepEqual(seen.ways, [{ id: 500, refs: [12345678901, 12345678800, 7], tags: { highway: 'primary', name: 'Orchard Road' } }]);
  assert.deepEqual(seen.relations[0].members.map(m => `${m.type}:${m.ref}:${m.role}`), ['way:500:from', 'node:7:via', 'way:500:to']);
  // Leaving a handler out skips that kind.
  let ways = 0;
  readOsmPbf(file, { way: () => ways++ });
  assert.equal(ways, 1);
});
