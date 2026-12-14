/* ============================================================================
   FILE: server/core/astar.js               LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Our own route finder. Given the road graph (roadGraph.js) and a time for
   every road (normal-traffic, or LTA's live speeds: liveWeights.js), it finds
   the quickest way from A to B, optionally through via points, plus a few
   different alternatives. It answers in the app's ROUTE SHAPE, exactly like
   the OSRM adapter: { coords: [[lon, lat], ...], dist: [m], dur: [s] }.

   HOW IT SEARCHES: A* ("A-star"). Like Dijkstra's method it always continues
   from the cheapest place reached so far, but it adds a guess of the time still
   needed: the straight-line distance to B ÷ the top speed on any road. That
   guess is never too high, so the answer is still the quickest route, and the
   search heads towards B instead of spreading out in every direction.

   ONE DETAIL THAT MATTERS: the search moves along DIRECTED EDGES (a piece of
   road driven one way), not junctions. "Where did I come from?" decides which
   turns are allowed: banned turns (no right turn from A into B), U-turns (only
   at dead ends) and the time a turn costs (right turns, across oncoming
   traffic, cost more: Singapore drives on the left). A search over junctions
   alone cannot get banned turns right.

   POINTS ON THE MAP are first moved to the nearest road ("snapping"); a route
   may start and end part-way along a piece of road.

   ALTERNATIVES ("penalty method"): after each route is found, its roads are
   made slower and the search runs again, so it looks elsewhere. A new route is
   kept only if it is different enough and not much slower (settings.roadGraph).

   VIA POINTS: [A, V, B] is searched as A→V then V→B. The second part sets off
   the way the first arrived; turning back at V costs a U-turn.

   Times: `dur` in the answer is the NORMAL-traffic driving time of each piece
   (like OSRM's), so core/scoring.js can add live traffic the same way for both
   engines. The search itself uses whatever road times it is given.
   ============================================================================ */

import { SETTINGS } from './settings.js';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './geo.js';
import { FORWARD, BACKWARD, RESTRICTED, NODE_SIGNAL, NODE_BARRIER, deflectionDeg, pieceEndBearings } from './roadGraph.js';

const E7 = 1e7;
const KX = M_PER_DEG_LON / E7, KY = M_PER_DEG_LAT / E7; // stored position (1e-7 degree) → metres
const CELL_M = 200;                                       // snapping grid: 200 m squares

/** Builds a router for a road graph. Set-up work (lookups, the snapping grid) happens once, here. */
export function createRouter(graph, settings = SETTINGS.roadGraph) {
  const { nodeLat, nodeLon, nodeFlags, pieceFrom, pieceTo, pieceDirs, pieceKmhFwd, pieceKmhBack,
    pieceSignals, piecePoints, pointLat, pointLon, bans } = graph;
  const N = nodeLat.length, P = pieceFrom.length, D = 2 * P;
  const px = i => pointLon[i] * KX, py = i => pointLat[i] * KY;
  const allowed = d => (pieceDirs[d >> 1] & (d & 1 ? BACKWARD : FORWARD)) !== 0;
  const tailOf = new Int32Array(D), headOf = new Int32Array(D); // where each directed edge starts / ends
  for (let p = 0; p < P; p++) {
    tailOf[2 * p] = headOf[2 * p + 1] = pieceFrom[p];
    headOf[2 * p] = tailOf[2 * p + 1] = pieceTo[p];
  }
  const tail = d => tailOf[d], head = d => headOf[d];

  // --- Lengths, normal times and base road times of every directed edge -----------------
  const pieceLen = new Float64Array(P);
  for (let p = 0; p < P; p++) {
    let len = 0;
    for (let i = piecePoints[p]; i < piecePoints[p + 1] - 1; i++) len += Math.hypot(px(i + 1) - px(i), py(i + 1) - py(i));
    pieceLen[p] = len;
  }
  const speedMs = new Float32Array(D);   // normal-traffic speed, m/s
  const normalS = new Float32Array(D);   // normal-traffic driving time (Infinity = may not be driven this way)
  const signalS = new Float32Array(D);   // expected waiting at traffic lights on it
  let topSpeedMs = 1;
  for (let d = 0; d < D; d++) {
    const p = d >> 1;
    speedMs[d] = (d & 1 ? pieceKmhBack : pieceKmhFwd)[p] / 3.6;
    if (!allowed(d)) { normalS[d] = Infinity; continue; }
    normalS[d] = pieceLen[p] / speedMs[d];
    signalS[d] = (pieceSignals[p] + (nodeFlags[head(d)] & NODE_SIGNAL ? 1 : 0)) * settings.signalWaitS;
    topSpeedMs = Math.max(topSpeedMs, speedMs[d]);
  }
  const baseWeights = new Float32Array(D);
  for (let d = 0; d < D; d++) baseWeights[d] = normalS[d] + signalS[d];

  // --- Which edges leave each junction, how many roads meet there, headings ---------------
  const outStart = new Int32Array(N + 1), degree = new Uint8Array(N);
  for (let d = 0; d < D; d++) if (allowed(d)) outStart[tail(d) + 1]++;
  for (let v = 0; v < N; v++) outStart[v + 1] += outStart[v];
  const outEdge = new Int32Array(outStart[N]);
  const fill = outStart.slice(0, N);
  for (let d = 0; d < D; d++) if (allowed(d)) outEdge[fill[tail(d)]++] = d;
  for (let p = 0; p < P; p++) {
    degree[pieceFrom[p]] = Math.min(255, degree[pieceFrom[p]] + 1);
    degree[pieceTo[p]] = Math.min(255, degree[pieceTo[p]] + 1);
  }
  const { start: startBearing, end: endBearing } = pieceEndBearings(graph);
  const nodeX = new Float64Array(N), nodeY = new Float64Array(N);
  for (let v = 0; v < N; v++) { nodeX[v] = nodeLon[v] * KX; nodeY[v] = nodeLat[v] * KY; }

  // Turn cost by how sharply the driver turns (−180…180°, + = right). Same curve as OSRM's
  // car profile, set for driving on the left: right turns cross oncoming traffic.
  const turnTable = new Float32Array(361);
  const bias = 1 / settings.turnBias;
  for (let a = -180; a <= 180; a++) {
    turnTable[a + 180] = a >= 0
      ? settings.turnPenaltyS / (1 + Math.exp(-((13 / bias) * a / 180 - 6.5 * bias)))
      : settings.turnPenaltyS / (1 + Math.exp(-((13 * bias) * -a / 180 - 6.5 / bias)));
  }
  const turnCost = (e, f) => turnTable[Math.round(deflectionDeg(endBearing[e], startBearing[f])) + 180];

  // --- Every possible MOVE at a junction: arriving on edge e, leaving on edge f -----------------
  // moveCost[moveStart[e] + k] = the seconds it costs to leave e's far junction on the k-th edge
  // out of it: a turn, or a U-turn at a dead end. Infinity = not allowed: a banned turn (turn
  // restriction), a U-turn where the road goes on, or a barrier. Driving onto a private road costs
  // settings.restrictedEntryS more. Worked out once, here, so the search only has to look it up.
  const bannedMoves = new Set();
  for (let k = 0; k < bans.length; k += 2) bannedMoves.add(bans[k] * D + bans[k + 1]);
  const moveStart = new Int32Array(D + 1);
  for (let e = 0; e < D; e++) moveStart[e + 1] = moveStart[e] + (allowed(e) ? outStart[headOf[e] + 1] - outStart[headOf[e]] : 0);
  const moveCost = new Float32Array(moveStart[D]);
  for (let e = 0; e < D; e++) {
    if (!allowed(e)) continue;
    const v = headOf[e], first = outStart[v], blocked = nodeFlags[v] & NODE_BARRIER;
    for (let k = 0; k < outStart[v + 1] - first; k++) {
      const f = outEdge[first + k];
      let cost;
      if (f === (e ^ 1)) cost = blocked || degree[v] <= 1 ? settings.uTurnPenaltyS : Infinity;
      else if (blocked || bannedMoves.has(e * D + f)) cost = Infinity;
      else cost = degree[v] > 2 ? turnCost(e, f) : 0;
      // Driving ONTO a private road (from a public one) costs extra: only when there is no other way.
      if (pieceDirs[f >> 1] & RESTRICTED && !(pieceDirs[e >> 1] & RESTRICTED)) cost += settings.restrictedEntryS;
      moveCost[moveStart[e] + k] = cost;
    }
  }
  /** The cost of the move e → f (Infinity if not allowed). */
  const moveCostOf = (e, f) => {
    const first = outStart[headOf[e]];
    for (let k = 0; k < outStart[headOf[e] + 1] - first; k++) if (outEdge[first + k] === f) return moveCost[moveStart[e] + k];
    return Infinity;
  };

  // --- Snapping grid: every stretch of road filed under the 200 m squares it touches ------
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pointLat.length; i++) {
    minX = Math.min(minX, px(i)); maxX = Math.max(maxX, px(i));
    minY = Math.min(minY, py(i)); maxY = Math.max(maxY, py(i));
  }
  const cols = Math.max(1, Math.ceil((maxX - minX) / CELL_M) + 1), rows = Math.max(1, Math.ceil((maxY - minY) / CELL_M) + 1);
  const cellOf = (x, y) => [Math.floor((x - minX) / CELL_M), Math.floor((y - minY) / CELL_M)];
  const cellStart = new Int32Array(cols * rows + 1);
  const forEachSegmentCell = (i, visit) => {
    const [c1, r1] = cellOf(Math.min(px(i), px(i + 1)), Math.min(py(i), py(i + 1)));
    const [c2, r2] = cellOf(Math.max(px(i), px(i + 1)), Math.max(py(i), py(i + 1)));
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) visit(r * cols + c);
  };
  for (let p = 0; p < P; p++) for (let i = piecePoints[p]; i < piecePoints[p + 1] - 1; i++) forEachSegmentCell(i, cell => cellStart[cell + 1]++);
  for (let k = 0; k < cols * rows; k++) cellStart[k + 1] += cellStart[k];
  const cellSegment = new Int32Array(cellStart[cols * rows]);
  const cellFill = cellStart.slice(0, cols * rows);
  for (let p = 0; p < P; p++) for (let i = piecePoints[p]; i < piecePoints[p + 1] - 1; i++) forEachSegmentCell(i, cell => { cellSegment[cellFill[cell]++] = i; });

  /** The piece a point (by its number) belongs to. */
  function pieceOfPoint(i) {
    let lo = 0, hi = P - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (piecePoints[mid] <= i) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /**
   * The nearest drivable road to { lat, lon }, within maxM metres:
   * { piece, along (metres from the piece's first point), x, y, distM } or null.
   */
  function snap({ lat, lon }, maxM = settings.snapMaxM) {
    const x = lon * M_PER_DEG_LON, y = lat * M_PER_DEG_LAT;
    const [col, row] = cellOf(x, y);
    let best = -1, bestT = 0, bestD = maxM;
    const rings = Math.ceil(maxM / CELL_M) + 1;
    for (let k = 0; k <= rings; k++) {
      for (let r = row - k; r <= row + k; r++) {
        if (r < 0 || r >= rows) continue;
        const step = r === row - k || r === row + k ? 1 : 2 * k; // only the ring's edge squares
        for (let c = col - k; c <= col + k; c += Math.max(1, step)) {
          if (c < 0 || c >= cols) continue;
          for (let s = cellStart[r * cols + c]; s < cellStart[r * cols + c + 1]; s++) {
            const i = cellSegment[s];
            const ax = px(i), ay = py(i), dx = px(i + 1) - ax, dy = py(i + 1) - ay;
            const lenSq = dx * dx + dy * dy;
            const t = lenSq ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lenSq)) : 0;
            const d = Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
            if (d < bestD) { bestD = d; best = i; bestT = t; }
          }
        }
      }
      if (best >= 0 && bestD <= k * CELL_M) break; // nothing in a further ring can be closer
    }
    if (best < 0) return null;
    const p = pieceOfPoint(best);
    let along = 0;
    for (let i = piecePoints[p]; i < best; i++) along += Math.hypot(px(i + 1) - px(i), py(i + 1) - py(i));
    along += bestT * Math.hypot(px(best + 1) - px(best), py(best + 1) - py(best));
    return { piece: p, along: Math.min(along, pieceLen[p]), x, y, distM: bestD };
  }

  // --- The search ------------------------------------------------------------------------
  // States are directed edges ("I have just driven edge d, and am at its far end"), plus one
  // extra state, number D, for "arrived at the destination".
  const g = new Float64Array(D + 1), parent = new Int32Array(D + 1);
  const seen = new Uint32Array(D + 1), done = new Uint32Array(D + 1);
  const heap = createHeap(1024);
  let run = 0;
  const work = { searches: 0, settled: 0 }; // how much searching was done (for measurements)
  const fraction = (p, along) => (pieceLen[p] > 0 ? along / pieceLen[p] : 0);

  /**
   * Quickest path from src to dst with road times w.
   * src = a snap result + extra: [extra seconds to set off forward, ... backward] (a U-turn at a via point).
   * → { edges: [directed edges, in order], startAlong, endAlong, cost } or null (no way).
   */
  function search(src, dst, w) {
    if (++run === 0xffffffff) { seen.fill(0); done.fill(0); run = 1; }
    heap.clear();
    work.searches++;
    const extra = src.extra || [0, 0];
    const tp = dst.piece, tFrac = fraction(tp, dst.along), tF = 2 * tp, tB = tF + 1;
    const finishF = pieceDirs[tp] & FORWARD ? tFrac * w[tF] : Infinity;        // tF entered at its start
    const finishB = pieceDirs[tp] & BACKWARD ? (1 - tFrac) * w[tB] : Infinity; // tB entered at its start
    const tx = dst.x, ty = dst.y, toSeconds = 1 / topSpeedMs;
    let bestCost = Infinity, bestLast = -1, bestEnd = -1;

    // The estimate of the time still needed from junction v: the straight-line distance to B at
    // the top speed of any road. Never too high (no drive can beat it), so A* stays exact.
    // (We also tried "landmarks" (ALT), the usual better estimate: on Singapore's dense roads it made
    // searches only ~20% faster, for 0.5–0.8 s more start-up and 8–16 MB. Not worth it.)
    const estimate = v => {
      const dx = nodeX[v] - tx, dy = nodeY[v] - ty;
      return Math.sqrt(dx * dx + dy * dy) * toSeconds;
    };

    const offer = (cost, last, end) => {
      if (cost < bestCost) { bestCost = cost; bestLast = last; bestEnd = end; heap.push(cost, D); }
    };
    const relax = (d, cost, from) => {
      if (seen[d] === run && cost >= g[d]) return;
      seen[d] = run; g[d] = cost; parent[d] = from;
      heap.push(cost + estimate(headOf[d]), d);
    };

    // Setting off: forward and/or backward along the start piece, from the start point.
    const sp = src.piece, sFrac = fraction(sp, src.along);
    if (pieceDirs[sp] & FORWARD) {
      relax(2 * sp, (1 - sFrac) * w[2 * sp] + extra[0], -1);
      if (sp === tp && tFrac >= sFrac) offer((tFrac - sFrac) * w[tF] + extra[0], -1, tF);
    }
    if (pieceDirs[sp] & BACKWARD) {
      relax(2 * sp + 1, sFrac * w[2 * sp + 1] + extra[1], -1);
      if (sp === tp && tFrac <= sFrac) offer((sFrac - tFrac) * w[tB] + extra[1], -1, tB);
    }

    while (heap.size()) {
      const e = heap.pop();
      if (e === D) break;                    // the destination is the cheapest thing left: done
      if (done[e] === run) continue;         // an outdated entry
      done[e] = run;
      work.settled++;
      const v = headOf[e], ge = g[e], first = outStart[v], count = outStart[v + 1] - first, moves = moveStart[e];
      for (let k = 0; k < count; k++) {
        const turn = moveCost[moves + k];
        if (turn === Infinity) continue;     // a banned turn, a U-turn where the road goes on, a barrier
        const f = outEdge[first + k], at = ge + turn;
        if (f === tF) offer(at + finishF, e, tF);
        else if (f === tB) offer(at + finishB, e, tB);
        relax(f, at + w[f], e);
      }
    }
    if (bestCost === Infinity) return null;
    const edges = [bestEnd];
    for (let d = bestLast; d !== -1; d = parent[d]) edges.push(d);
    edges.reverse();
    return { edges, startAlong: src.along, endAlong: dst.along, extra, cost: bestCost };
  }

  /** Metres driven on each edge of a path (the first and last may be partly driven). */
  function edgeMetres(path) {
    const { edges, startAlong, endAlong } = path;
    return edges.map((d, k) => {
      const p = d >> 1, fwd = !(d & 1);
      let from = k === 0 ? startAlong : fwd ? 0 : pieceLen[p];
      let to = k === edges.length - 1 ? endAlong : fwd ? pieceLen[p] : 0;
      return Math.abs(to - from);
    });
  }

  /** The time of a path with road times w (turns included): used to judge alternatives fairly. */
  function pathCost(path, w) {
    const metres = edgeMetres(path);
    let cost = path.extra[path.edges[0] & 1];
    path.edges.forEach((d, k) => {
      cost += pieceLen[d >> 1] > 0 ? (metres[k] / pieceLen[d >> 1]) * w[d] : 0;
      if (k > 0) cost += moveCostOf(path.edges[k - 1], d);
    });
    return cost;
  }

  /** Best route plus up to `count` different alternatives (see "ALTERNATIVES" above). */
  function withAlternatives(src, dst, w, count) {
    const best = search(src, dst, w);
    if (!best) return [];
    const found = [best];
    if (count <= 0) return found;
    const penalised = w.slice();
    const used = new Map(); // directed edge → already on a kept route
    const remember = path => path.edges.forEach(d => used.set(d, true));
    remember(best);
    let last = best;
    for (let s = 0; s < settings.alternativeMaxSearches && found.length <= count; s++) {
      for (const d of last.edges) penalised[d] *= settings.alternativePenalty;
      const next = search(src, dst, penalised);
      if (!next) break;
      next.cost = pathCost(next, w);
      last = next;
      if (next.cost > best.cost * settings.alternativeMaxStretch) break; // only slower ones are left
      const metres = edgeMetres(next);
      const total = metres.reduce((a, b) => a + b, 0) || 1;
      const shared = next.edges.reduce((sum, d, k) => sum + (used.has(d) ? metres[k] : 0), 0);
      if (shared / total <= settings.alternativeMaxShared) { found.push(next); remember(next); }
    }
    return found;
  }

  /** Paths (one per leg) → the app's route shape { coords, dist, dur }. */
  function toRouteShape(paths) {
    const coords = [], dist = [], dur = [];
    let lastX = NaN, lastY = NaN;
    const add = (lat7, lon7, speed) => {
      const x = lon7 * KX, y = lat7 * KY;
      if (coords.length && x === lastX && y === lastY) return;
      if (coords.length) {
        const m = Math.hypot(x - lastX, y - lastY);
        dist.push(m);
        dur.push(m / speed);
      }
      coords.push([lon7 / E7, lat7 / E7]);
      lastX = x; lastY = y;
    };
    for (const path of paths) {
      const metres = edgeMetres(path);
      path.edges.forEach((d, k) => {
        const p = d >> 1, fwd = !(d & 1), speed = speedMs[d];
        const from = k === 0 ? path.startAlong : fwd ? 0 : pieceLen[p];
        const to = from + (fwd ? metres[k] : -metres[k]);
        for (const [lat7, lon7] of pointsBetween(p, from, to)) add(lat7, lon7, speed);
      });
    }
    if (coords.length === 1) { coords.push([...coords[0]]); dist.push(0); dur.push(0); } // start = end
    return { coords, dist, dur };
  }

  /** Positions (1e-7 degrees) along piece p from `from` to `to` metres (to < from: driving backward). */
  function pointsBetween(p, from, to) {
    const a = piecePoints[p], b = piecePoints[p + 1] - 1;
    const at = along => { // the position `along` metres from the piece's first point
      let walked = 0;
      for (let i = a; i < b; i++) {
        const seg = Math.hypot(px(i + 1) - px(i), py(i + 1) - py(i));
        if (walked + seg >= along || i === b - 1) {
          const t = seg > 0 ? Math.max(0, Math.min(1, (along - walked) / seg)) : 0;
          return { i, t, pos: [Math.round(pointLat[i] + t * (pointLat[i + 1] - pointLat[i])), Math.round(pointLon[i] + t * (pointLon[i + 1] - pointLon[i]))] };
        }
        walked += seg;
      }
      return { i: a, t: 0, pos: [pointLat[a], pointLon[a]] };
    };
    const s = at(from), e = at(to), out = [s.pos];
    if (to >= from) for (let i = s.i + 1; i <= e.i; i++) out.push([pointLat[i], pointLon[i]]);
    else for (let i = s.i; i > e.i; i--) out.push([pointLat[i], pointLon[i]]);
    out.push(e.pos);
    return out;
  }

  return {
    graph, nodeCount: N, pieceCount: P, edgeCount: D, pieceLen, speedMs, normalS, signalS, baseWeights,
    work, snap, search,
    /** Flat distance in metres between two shape points (by number). */
    metresBetween: (i, j) => Math.hypot(px(j) - px(i), py(j) - py(i)),

    /**
     * points: [{ lat, lon }, ...]: start, optional via points, end.
     * alternatives: how many alternatives to look for (only with 2 points, like OSRM).
     * weights: road time per directed edge (default: normal traffic).
     * → routes in the app's shape, quickest first; [] when there is no way or a point is far from any road.
     */
    route(points, { alternatives = 0, weights = baseWeights } = {}) {
      const snaps = points.map(pt => snap(pt));
      if (snaps.length < 2 || snaps.some(s => !s)) return [];
      if (snaps.length === 2) return withAlternatives(snaps[0], snaps[1], weights, alternatives).map(path => toRouteShape([path]));
      const legs = [];
      let extra = [0, 0];
      for (let i = 0; i + 1 < snaps.length; i++) {
        const path = search({ ...snaps[i], extra }, snaps[i + 1], weights);
        if (!path) return [];
        legs.push(path);
        // Set off from the via point the way we arrived; turning back costs a U-turn.
        extra = path.edges.at(-1) & 1 ? [settings.uTurnPenaltyS, 0] : [0, settings.uTurnPenaltyS];
      }
      return [toRouteShape(legs)];
    },
  };
}

/** A small "cheapest first" queue (binary heap) of [key, number] pairs, in typed arrays. */
function createHeap(capacity) {
  let keys = new Float64Array(capacity), vals = new Int32Array(capacity), n = 0;
  return {
    size: () => n,
    clear() { n = 0; },
    push(key, val) {
      if (n === keys.length) {
        const k2 = new Float64Array(n * 2), v2 = new Int32Array(n * 2);
        k2.set(keys); v2.set(vals); keys = k2; vals = v2;
      }
      let i = n++;
      while (i > 0) {
        const up = (i - 1) >> 1;
        if (keys[up] <= key) break;
        keys[i] = keys[up]; vals[i] = vals[up]; i = up;
      }
      keys[i] = key; vals[i] = val;
    },
    pop() {
      const top = vals[0], key = keys[--n], val = vals[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        keys[i] = keys[c]; vals[i] = vals[c]; i = c;
      }
      keys[i] = key; vals[i] = val;
      return top;
    },
  };
}
