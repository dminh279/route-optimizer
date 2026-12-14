/* ============================================================================
   FILE: scripts/build-road-graph.js        (a one-off tool, not part of the server)

   IN PLAIN ENGLISH
   Builds data/sg-road-graph.bin.gz: Singapore's road graph, which our own
   routing engine (ROUTING_ENGINE=astar) loads when the server starts.
   Run it once, and again whenever you want newer OpenStreetMap roads:

       npm run build-graph                 (downloads only if not downloaded yet)
       npm run build-graph -- --download   (fetch the newest map first)
       npm run build-graph -- --input some.osm.pbf

   What it does:
     1. downloads Singapore's OpenStreetMap extract: one ~38 MB ".osm.pbf"
        file, already cut to Singapore's border and updated daily by
        OpenStreetMap France, into data/osm/ (not saved in git)
     2. reads the turn restrictions and Singapore's border, then the roads,
        then only the nodes those use (server/lib/osmPbf.js): three passes,
        so it never holds all 2.8 million map nodes at once
     3. builds the graph (server/core/roadGraph.js) and writes the file.

   WHY THIS SOURCE: Overpass (OpenStreetMap's query service) can return just
   the roads, as JSON, with no file reader to write. But it is a shared free
   service: on 13 Dec 2026 every public Overpass server was "at capacity" for
   over 10 minutes. A ready-made extract file is a plain download from a
   file server, so building works whenever you run it. The price is the small
   .pbf reader (lib/osmPbf.js).

   Map data © OpenStreetMap contributors, under the ODbL licence: the built
   file is a "derived database", so the app's footer keeps the attribution.
   ============================================================================ */

import fs from 'node:fs';
import path from 'node:path';
import { readOsmPbf } from '../server/lib/osmPbf.js';
import { buildRoadGraph, encodeGraph } from '../server/core/roadGraph.js';
import { SETTINGS } from '../server/core/settings.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXTRACT_URL = 'https://download.openstreetmap.fr/extracts/asia/singapore-latest.osm.pbf';
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const input = option('--input') || path.join(ROOT, 'data', 'osm', 'singapore-latest.osm.pbf');
const output = option('--out') || path.join(ROOT, 'data', 'sg-road-graph.bin.gz');

// STEP 1: the extract (downloaded once, kept in data/osm/).
if (args.includes('--download') || !fs.existsSync(input)) {
  console.log(`Downloading ${EXTRACT_URL} …`);
  const res = await fetch(EXTRACT_URL, { headers: { 'user-agent': 'RerouteSG-graph-builder/1.0' } });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  fs.mkdirSync(path.dirname(input), { recursive: true });
  fs.writeFileSync(input, Buffer.from(await res.arrayBuffer()));
}
const pbf = fs.readFileSync(input);
console.log(`Reading ${path.relative(ROOT, input)} (${mb(pbf.length)}) …`);
const started = performance.now();

// STEP 2a: turn restrictions, and Singapore's border (roads are cut where they cross it:
// the extract reaches into Johor Bahru).
const elements = [], borderWays = new Set();
const header = readOsmPbf(pbf, {
  relation(id, members, tags) {
    const singaporeBorder = tags.boundary === 'administrative' && tags.admin_level === '2' && tags['ISO3166-1'] === 'SG';
    if (singaporeBorder) members.filter(m => m.type === 'way').forEach(m => borderWays.add(m.ref));
    if (singaporeBorder || /^restriction/.test(tags.type || '')) elements.push({ type: 'relation', id, members, tags });
  },
});
if (!borderWays.size) console.warn('Warning: Singapore\'s border is not in this file, so roads into Malaysia are not cut.');
// STEP 2b: roads (any type our car might use; roadGraph.js decides) and the border's lines.
const roadTypes = new Set(Object.keys(SETTINGS.roadGraph.speedKmh));
const needed = new Set();
readOsmPbf(pbf, {
  way(id, nodes, tags) {
    if (!roadTypes.has(tags.highway) && !borderWays.has(id)) return;
    elements.push({ type: 'way', id, nodes, tags: borderWays.has(id) ? {} : tags });
    for (const n of nodes) needed.add(n);
  },
});
// STEP 2c: only the nodes those use.
readOsmPbf(pbf, {
  node(id, lat, lon, tags) {
    if (!needed.has(id)) return;
    const keep = {};
    if (tags.highway) keep.highway = tags.highway;
    for (const k of ['barrier', 'access', 'motor_vehicle', 'motorcar', 'vehicle']) if (tags[k]) keep[k] = tags[k];
    elements.push({ type: 'node', id, lat, lon, tags: keep });
  },
});

// STEP 3: build and write.
const osmTime = header.replicationTimestamp ? new Date(header.replicationTimestamp * 1000).toISOString() : null;
const graph = buildRoadGraph(elements, {
  meta: { source: EXTRACT_URL, osmDataAsOf: osmTime, builtAt: new Date().toISOString(), licence: 'ODbL, © OpenStreetMap contributors' },
});
const bytes = encodeGraph(graph);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, bytes);

const s = graph.meta.stats;
console.log(`Map data as of ${osmTime || 'unknown'}.`);
console.log(`Roads: ${s.roads} usable by cars (${s.roadsSkipped} other ways skipped); cut at the border in ${s.cutAtBorder ?? 0} places; `
  + `${s.nodesOutsideNetwork} road nodes outside the main network dropped.`);
console.log(`Graph: ${s.nodes} junctions, ${s.pieces} road pieces, ${s.points} shape points.`);
console.log(`Turn restrictions: ${s.restrictions} used → ${s.bannedMoves} banned moves; skipped: ${JSON.stringify(s.restrictionsSkipped)}.`);
console.log(`Wrote ${path.relative(ROOT, output)} (${mb(bytes.length)}) in ${((performance.now() - started) / 1000).toFixed(1)} s.`);

function mb(n) { return `${(n / 1e6).toFixed(1)} MB`; }
