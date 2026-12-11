/* ============================================================================
   FILE: server/core/settings.js            LAYER: Brain (pure logic)

   IN PLAIN ENGLISH
   All the "knobs" of the app in one place: how many minutes an accident
   costs, how close a hazard must be to count, when a new route is worth
   switching to, and so on. Change a number here and the whole app follows.
   No other file should hard-code these numbers.
   ============================================================================ */

export const SETTINGS = {
  // --- Which LTA speed readings we trust --------------------------------------
  // LTA road categories (from the DataMall guide, Traffic Speed Bands):
  //   1 Expressway, 2 Major arterial, 3 Arterial, 4 Minor arterial,
  //   5 Small road, 6 Slip road, 8 Short tunnel
  // We skip 4 and 5: their links are tiny (median ~27 m) and read "slow" even
  // at midnight because of junctions, so they would make every side road look jammed.
  trustedRoadCategories: [1, 2, 3, 6, 8],

  // The speed band each road type normally has when traffic is flowing.
  // "Congestion" = how many bands below normal a road is right now.
  normalBand: { 1: 8, 2: 6, 3: 5, 6: 5, 8: 6 },

  // On the map, expressways are always drawn. Other trusted roads are drawn
  // only when they are at least this many bands below normal.
  drawWhenCongestionAtLeast: 3,

  // Never assume a car moves slower than this (avoids absurd times for band 1 = 0-9 km/h).
  minSpeedKmh: 5,

  // --- Matching LTA road links to our route ------------------------------------
  matchDistanceM: 25,   // an LTA link must be within 25 m of the route piece...
  matchAngleDeg: 40,    // ...and point the same way (within 40 degrees), so the other carriageway is ignored

  // --- Hazards: how much time they cost if the route passes them --------------
  incidentRadiusM: 30,  // an incident counts if the route passes within 30 m
  incidentDelayS: {     // seconds added per incident type (types from the DataMall guide)
    'Road Block': 1800,       // effectively "avoid"
    'Accident': 420,
    'Fire': 600,
    'Heavy Traffic': 300,
    'Diversion': 300,
    'Reverse Flow': 300,
    'Vehicle breakdown': 240,
    'Roadwork': 180,
    'Obstacle': 180,
    'Weather': 180,
    'Unattended Vehicle': 120,
    'Plant Failure': 120,
    'Miscellaneous': 120,
  },
  defaultIncidentDelayS: 120,

  floodDelayS: 1800,      // PUB says "Avoid": treat a flood as a 30-minute problem
  floodMinRadiusM: 120,   // PUB's circle is a broadcast radius, so use at least 120 m

  // Driver reports (the "Jam" / "Flood" buttons). Shared by everyone using this server.
  reports: {
    jam: { label: 'Reported jam', delayS: 600, radiusM: 80 },
    flood: { label: 'Reported flood', delayS: 1800, radiusM: 120 },
  },
  reportLifetimeMin: 60,  // reports disappear after an hour

  // --- Traffic lights -----------------------------------------------------------
  signals: {
    groupWithinM: 40,        // signal heads within 40 m of each other belong to one junction
    onRouteWithinM: 25,      // a junction is "on the route" if the route passes within 25 m
    // Expected wait per signalised junction. Webster's classic formula for the average
    // delay at a fixed-time light, with a typical ~120 s cycle and ~40% green, gives
    // ~20 s. Only added where LTA live speeds are NOT known: where they are known,
    // the measured speed already includes time spent at lights.
    averageWaitS: 20,
  },
  // Faulty lights (live from DataMall). Type codes from the guide: 2 = Blackout, 13 = Flashing Yellow.
  faultyLightDelayS: { 'Blackout': 180, 'Flashing Yellow': 120 },
  defaultFaultyLightDelayS: 120,
  faultyLightRadiusM: 40,

  // --- Choosing and switching routes -------------------------------------------
  alternatives: 3,                 // how many alternative routes to ask the routing engine for
  detourWhenDelayAtLeastS: 300,    // look for detours if the best route hits a hazard costing 5+ min
  detourOffsetM: 1200,             // how far to the side of the hazard the detour passes
  maxRoutesShown: 4,
  rerouteMinSavingS: 60,           // switch only if the new route saves at least 1 minute

  // --- How often each DataMall feed is refreshed (matches the guide's update frequency)
  // (traffic light map: once a day, because LTA updates that layer only occasionally)
  refreshMinutes: { speedBands: 5, incidents: 2, floods: 3, faultyLights: 2, trafficLightMap: 24 * 60 },

  // Requests outside this box are rejected (it covers mainland Singapore and nearby islands).
  singaporeBounds: { minLat: 1.13, maxLat: 1.48, minLon: 103.55, maxLon: 104.1 },
};
