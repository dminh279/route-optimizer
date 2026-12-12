/* ============================================================================
   FILE: server/http/api.js                 LAYER: HTTP (the server's front door)

   IN PLAIN ENGLISH
   The list of things the web page (or a future phone app) can ask the server.
   Each entry is "METHOD /address" → what happens. The handlers are thin:
   they check the input, call the Brain or a Service, and shape the reply.

   ENDPOINTS
     GET    /api/status                     Is live data working? Counts and errors. (Open it in a browser.)
     GET    /api/traffic                    Whole island: slow roads, incidents, floods, reports
     GET    /api/traffic?near=LAT,LON&radiusKm=3
                                            Only what is near a point (e.g. the car): much smaller download
     GET    /api/search?q=TEXT              Find places in Singapore by name, address or postal code
     GET    /api/place?lat=..&lon=..        Name a point on the map ("Near Tampines Avenue 5")
     POST   /api/routes   { from, to }               → best routes right now, fastest first
                                            (+ trafficVersion: which traffic picture they were planned with)
     POST   /api/reroute  { position, to, current, trafficVersion }  → should the driver switch route?
                                            Asks the routing engine again only if trafficVersion
                                            is not the current one (something changed since).
     GET    /api/reports                    Driver reports
     POST   /api/reports  { kind: 'jam'|'flood'|'closure', lat, lon } → add a report
     DELETE /api/reports?id=N               Remove one report (e.g. lift a road closure)
     DELETE /api/reports                    Remove all reports
     GET    /api/key                        { hasKey, canChange }  (the key itself is never sent out)
     POST   /api/key      { key }           → check with DataMall, then save to .env (403 when hosted)
     GET    /api/health                     "I'm alive" (handled in app.js; loads nothing)

   Every handler gets { body, query, visitor }. visitor = the browser's id: when the
   app is hosted, it picks that visitor's private report list (services/reportStore.js).
   ============================================================================ */

import { collectHazards } from '../core/hazards.js';
import { planRoutes, decideReroute } from '../core/planner.js';
import { selectNearby } from '../services/trafficService.js';
import { ValidationError, ForbiddenError } from '../lib/errors.js';
import { parsePoint, parseRoute } from './util.js';

const NEARBY_RADIUS_KM = { min: 0.5, max: 5, default: 3 };

export function createApi({ traffic, reports: book, engine, keys, geocoder, hosted = false }) {
  // Gathers what the Brain needs: the speed lookup, traffic-light junctions, and every current hazard
  // (with this visitor's reports), plus a version string that changes whenever any of that changes
  // (new download, new report).
  async function currentTraffic(reports) {
    const snap = await traffic.snapshot();
    const hazards = collectHazards({ incidents: snap.incidents, floods: snap.floods, faultyLights: snap.faultyLights, reports: reports.list() });
    return { speedIndex: snap.speed.index, junctions: snap.signals.index, hazards, version: `${snap.version}.${reports.version()}` };
  }
  // Tells the page how this server is set up (the key box and the reports text depend on it).
  const setup = { hosted, reportsArePrivate: book.privatePerVisitor };

  return {
    'GET /api/status': async ({ visitor }) => {
      const snap = await traffic.snapshot();
      const reports = book.forVisitor(visitor);
      return {
        mode: snap.mode,
        ...setup,
        hasKey: keys.hasKey(),
        updatedAt: snap.updatedAt,
        routingEngine: engine.name,
        placeSearch: geocoder.name,
        counts: {
          roadLinks: snap.speed.count,
          roadLinksUsedForRouting: snap.speed.index.size,
          roadLinksDrawnIslandWide: snap.speed.roadsToDraw.length,
          incidents: snap.incidents.length,
          floods: snap.floods.length,
          trafficLightHeads: snap.signals.headCount,
          trafficLightJunctions: snap.signals.junctions.length,
          faultyTrafficLights: snap.faultyLights.length,
          reports: reports.list().length,
        },
        errors: snap.errors,
      };
    },

    'GET /api/traffic': async ({ query, visitor }) => {
      const snap = await traffic.snapshot();
      const reports = book.forVisitor(visitor);
      const base = { mode: snap.mode, ...setup, updatedAt: snap.updatedAt, roadLinks: snap.speed.count, errors: snap.errors };

      // Nearby view: only what is around one point.
      if (query.has('near')) {
        const [lat, lon] = String(query.get('near')).split(',');
        const center = parsePoint({ lat, lon }, 'near');
        const km = Number(query.get('radiusKm') || NEARBY_RADIUS_KM.default);
        if (!(km >= NEARBY_RADIUS_KM.min && km <= NEARBY_RADIUS_KM.max)) {
          throw new ValidationError(`radiusKm must be between ${NEARBY_RADIUS_KM.min} and ${NEARBY_RADIUS_KM.max}.`);
        }
        const nearby = selectNearby({ snap, reports: reports.list(), center, radiusM: km * 1000 });
        return { ...base, area: { type: 'nearby', center, radiusKm: km }, ...nearby };
      }

      // Whole-island view (traffic-light junctions only in the nearby view: 4,000 icons would clutter the map).
      return {
        ...base, area: { type: 'island' },
        roads: snap.speed.roadsToDraw, incidents: snap.incidents, floods: snap.floods,
        faultyLights: snap.faultyLights, junctions: [], reports: reports.list(),
      };
    },

    'GET /api/search': async ({ query }) => {
      const q = String(query.get('q') || '').trim();
      if (q.length < 2 || q.length > 120) throw new ValidationError('Search text must be 2 to 120 characters.');
      return { results: await geocoder.search(q), source: geocoder.name };
    },

    // Names a clicked point using the nearest LTA road link (no outside service needed).
    'GET /api/place': async ({ query }) => {
      const p = parsePoint({ lat: query.get('lat'), lon: query.get('lon') }, 'point');
      const snap = await traffic.snapshot();
      const hit = snap.speed.names.nearest(p.lat, p.lon, 200);
      const road = hit?.link.roadName ? titleCase(hit.link.roadName) : null;
      return { ...p, roadName: road, distanceM: hit ? Math.round(hit.distanceM) : null,
        label: road ? `Near ${road}` : `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` };
    },

    'POST /api/routes': async ({ body, visitor }) => {
      const from = parsePoint(body.from, 'from');
      const to = parsePoint(body.to, 'to');
      const t = await currentTraffic(book.forVisitor(visitor));
      const { routes, incomplete } = await planRoutes({ from, to, engine, traffic: t });
      // noWayThrough: routes exist, but every one we found runs into a closed road.
      // searchIncomplete: and some of the search for a way around could not be done (a request failed / took too long).
      const noWayThrough = routes.length > 0 && routes.every(r => r.summary.blocked);
      return {
        routes: routes.map(toRouteView), noWayThrough, searchIncomplete: noWayThrough && incomplete,
        trafficVersion: incomplete ? null : t.version,
      };
    },

    'POST /api/reroute': async ({ body, visitor }) => {
      const position = parsePoint(body.position, 'position');
      const to = parsePoint(body.to, 'to');
      const current = parseRoute(body.current, 'current');
      const t = await currentTraffic(book.forVisitor(visitor));
      // Look for other routes only if the traffic picture changed since the driver's last look.
      const explore = typeof body.trafficVersion !== 'string' || body.trafficVersion !== t.version;
      const d = await decideReroute({ position, to, current, engine, traffic: t, explore });
      return {
        shouldSwitch: d.shouldSwitch,
        noWayThrough: d.noWayThrough,
        searchIncomplete: d.noWayThrough && d.incomplete,
        savingS: Math.round(d.savingS),
        reason: d.reason,
        current: toRouteView(d.current),
        best: d.best ? toRouteView(d.best) : null,
        // Send this back next time. null = look again next time (this look was incomplete).
        trafficVersion: d.incomplete ? null : t.version,
        explored: d.explored,
      };
    },

    'GET /api/reports': async ({ visitor }) => ({ reports: book.forVisitor(visitor).list() }),
    'POST /api/reports': async ({ body, visitor }) => ({ report: book.forVisitor(visitor).add(body) }),
    'DELETE /api/reports': async ({ query, visitor }) => {
      const reports = book.forVisitor(visitor);
      if (query.has('id')) {
        if (!reports.remove(query.get('id'))) throw new ValidationError('No report with that id (it may have expired).');
        return { ok: true };
      }
      reports.clear();
      return { ok: true };
    },

    // Hosted: the key lives in the host's secret settings, and visitors must not be able to change it.
    'GET /api/key': async () => ({ hasKey: keys.hasKey(), canChange: !hosted }),
    'POST /api/key': async ({ body }) => {
      if (hosted) throw new ForbiddenError('The key cannot be changed on the hosted app. Set DATAMALL_ACCOUNT_KEY in the host\'s settings.');
      return { ok: true, ...(await keys.setKey(body.key)) };
    },
  };
}

// "TAMPINES AVENUE 5" → "Tampines Avenue 5"
const titleCase = s => s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());

// What the browser receives for one scored route (numbers rounded to keep replies small).
const r1 = n => Math.round(n * 10) / 10;
function toRouteView(route) {
  const s = route.summary;
  return {
    coords: route.coords,
    dist: route.dist.map(r1),
    dur: route.dur.map(r1),
    segTimes: route.segTimes.map(r1),
    segBands: route.segBands,
    signals: route.signals.map(g => ({
      segIndex: g.segIndex, alongM: r1(g.alongM), lat: g.lat, lon: g.lon, heads: g.heads,
      axis: g.axis, plan: g.plan, expectedWaitS: r1(g.expectedWaitS), liveSpeed: g.liveSpeed,
    })),
    detour: Boolean(route.detour),
    barriers: route.barriers.map(b => ({ ...b, alongM: r1(b.alongM) })),
    jams: (route.jams || []).map(j => ({ ...j, fromM: r1(j.fromM), toM: r1(j.toM) })),
    summary: {
      lengthM: Math.round(s.lengthM), freeFlowS: Math.round(s.freeFlowS), withTrafficS: Math.round(s.withTrafficS),
      signalCount: s.signalCount, signalWaitS: Math.round(s.signalWaitS),
      hazardDelayS: Math.round(s.hazardDelayS), blocked: s.blocked, totalS: Math.round(s.totalS),
      liveCoverage: Math.round(s.liveCoverage * 100) / 100,
    },
    hits: route.hits.map(h => ({
      source: h.source, type: h.type, label: h.label, lat: h.lat, lon: h.lon, detail: h.detail, segIndex: h.segIndex,
      blocking: Boolean(h.blocking), delayS: Math.round(h.delayS), measuredS: Math.round(h.measuredS || 0),
    })),
  };
}
