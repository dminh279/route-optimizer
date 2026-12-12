/* ============================================================================
   FILE: server/core/hazards.js             LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   Turns everything that can block or slow a road into one common list of
   "hazards". Each hazard says where it is, how close a route has to pass
   for it to matter, and how many seconds of delay it costs.

   Sources today: LTA traffic incidents, PUB flood alerts, faulty traffic
   lights, and driver reports. A future source (for example traffic messages
   from a car's OBU) only needs to produce the same hazard shape. The rest of
   the app needs no changes.

   HAZARD SHAPE
   { source: 'incident' | 'flood' | 'faultyLight' | 'report', type, label, lat, lon, radiusM, delayS, detail, blocking, slowdown, crawl }
   blocking = true means the road is CLOSED (a barrier), not just slow: a route
   through it is "blocked". Today only driver-reported closures block. LTA's own
   "Road Block" incidents stay a big delay, because they are often only some lanes.
   slowdown = true means the delay is just slow traffic (an accident's queue, a
   jam…). LTA's live speeds may already show that queue, so scoring.js counts
   only the part of the delay they do not already show. Floods, road blocks and
   closures are "avoid" penalties: always counted in full.
   crawl = { queueM, speedKmh } means the hazard is a slow stretch of road (a
   reported jam): its delay is worked out from crawling through it (scoring.js).
   ============================================================================ */

import { SETTINGS } from './settings.js';

export function collectHazards({ incidents = [], floods = [], faultyLights = [], reports = [] }) {
  const hazards = [];

  // Faulty traffic lights (blackout / flashing yellow): the junction becomes slow.
  for (const l of faultyLights) {
    hazards.push({
      source: 'faultyLight', type: l.type, label: `Traffic light ${l.type.toLowerCase()}`, lat: l.lat, lon: l.lon,
      radiusM: SETTINGS.faultyLightRadiusM,
      delayS: SETTINGS.faultyLightDelayS[l.type] ?? SETTINGS.defaultFaultyLightDelayS,
      detail: l.message, slowdown: true,
    });
  }

  // LTA traffic incidents: delay depends on the incident type.
  for (const i of incidents) {
    hazards.push({
      source: 'incident', type: i.type, label: i.type, lat: i.lat, lon: i.lon,
      radiusM: SETTINGS.incidentRadiusM,
      delayS: SETTINGS.incidentDelayS[i.type] ?? SETTINGS.defaultIncidentDelayS,
      detail: i.message, slowdown: !SETTINGS.incidentAvoidTypes.includes(i.type),
    });
  }

  // PUB flood alerts: always a big delay, because PUB's advice is "Avoid".
  for (const f of floods) {
    hazards.push({
      source: 'flood', type: 'Flood', label: 'Flood', lat: f.lat, lon: f.lon,
      radiusM: Math.max(f.radiusKm * 1000, SETTINGS.floodMinRadiusM),
      delayS: SETTINGS.floodDelayS,
      detail: f.description || f.headline, slowdown: false,
    });
  }

  // Driver reports from the "Jam" / "Flood" buttons.
  for (const r of reports) {
    const kind = SETTINGS.reports[r.kind];
    if (!kind) continue;
    hazards.push({
      source: 'report', type: r.kind, label: kind.label, lat: r.lat, lon: r.lon,
      radiusM: kind.radiusM, delayS: kind.delayS || 0, detail: '', blocking: Boolean(kind.blocking), slowdown: Boolean(kind.slowdown),
      crawl: kind.crawl || null, reportId: r.id,
    });
  }

  return hazards;
}
