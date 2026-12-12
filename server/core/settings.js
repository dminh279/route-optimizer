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
  incidentAvoidTypes: ['Road Block'], // "avoid" penalties, always counted in full (see below)

  // NO DOUBLE COUNTING. Slow-traffic hazards (accidents, breakdowns, jams, faulty lights):
  // LTA's live speed often ALREADY shows their queue on the road leading up to them. So a
  // hazard adds only the part of its delay that live speed does not already add on the last
  // this-many metres before it. (Floods, road blocks and closures always count in full.)
  slowdownMeasuredWithinM: 1000,

  floodDelayS: 1800,      // PUB says "Avoid": treat a flood as a 30-minute problem
  floodMinRadiusM: 120,   // PUB's circle is a broadcast radius, so use at least 120 m

  // Driver reports (the "Jam" / "Flood" buttons). Shared by everyone using this server.
  reports: {
    // A jam is a SLOW STRETCH, not a fixed penalty: the last queueM metres of road before the
    // reported spot crawl at speedKmh. Routes are timed with that crawl, and the simulated car
    // really crawls through it (scoring.js → crawlThroughJams).
    jam: { label: 'Reported jam', radiusM: 80, crawl: { queueM: 500, speedKmh: 8 } },
    flood: { label: 'Reported flood', delayS: 1800, radiusM: 120 },
    // A closed road (or a breakdown blocking it): a BARRIER. A route through it is
    // "blocked", not just slow, and the simulated car stops in front of it.
    closure: { label: 'Reported road closure', delayS: 3600, radiusM: 40, blocking: true },
  },
  // Looking for a way around closures: try passing on each side of the closure,
  // then (if that hits another closure) around that one too, a few steps deep.
  closureSearch: { offsetM: 900, maxDepth: 3, maxRequests: 8 },
  // A route that STARTS inside a hazard's circle (a car stopped next to a closure, or already in a
  // jam) only counts it if it heads further in: at least this much closer to its centre than the start.
  // Driving away from it is fine.
  insideHeadingInM: 10,
  reportLifetimeMin: 60,  // reports disappear after an hour

  // --- Traffic lights -----------------------------------------------------------
  signals: {
    groupWithinM: 40,        // signal heads within 40 m of each other belong to one junction
    onRouteWithinM: 25,      // a junction is "on the route" if the route passes within 25 m
    stopLineBackM: 12,       // cars stop about 12 m before the middle of the junction
    // Where LTA live speed is known, that speed already includes average waiting at
    // lights. The simulated drive removes that average from the road just before the
    // light (looking back at most this far), then adds the REAL simulated stop instead.
    creditWithinM: 300,

    // SIMULATED timetables (LTA publishes no real ones; see shared/signalTiming.js).
    // Chosen so a normal crossroads averages ~20 s of waiting (Webster's estimate
    // for a ~120 s round with ~40% green).
    plan: {
      pedestrianMaxHeads: 4,          // ≤ 4 signal heads: treat as a pedestrian crossing
      pedestrianCycleS: [60, 90],
      pedestrianGreenShare: 0.65,     // cars get green most of the time
      mediumMaxHeads: 12,             // 5–12 heads: a normal crossroads
      mediumCycleS: [90, 120],
      largeCycleS: [120, 150],        // 13+ heads: a big junction
      greenShare: [0.35, 0.45],       // share of the round each direction gets green
      amberS: 3,
      allRedS: 2,                     // everyone red between the two directions
    },
  },
  // Faulty lights (live from DataMall). Type codes from the guide: 2 = Blackout, 13 = Flashing Yellow.
  faultyLightDelayS: { 'Blackout': 180, 'Flashing Yellow': 120 },
  defaultFaultyLightDelayS: 120,
  faultyLightRadiusM: 40,

  // --- Choosing and switching routes -------------------------------------------
  alternatives: 3,                 // how many alternative routes to ask the routing engine for
  detourWhenDelayAtLeastS: 300,    // look for detours if the best route hits a hazard costing 5+ min...
  // ...or a JAM: a stretch of about windowM where live traffic adds at least minDelayS
  // (1.5 km taking 3+ min longer than normal ≈ crawling at under 20 km/h). Only the single worst
  // problem (hazard or jam) gets detours, so this still costs at most 2 extra requests.
  jamDetour: { windowM: 1500, minDelayS: 180 },
  detourOffsetM: 1200,             // how far to the side of the problem the detour passes
  // Detours and the search around closures are OPTIONAL extra requests. They share one time budget:
  // when it runs out, planning stops asking and uses what it has (instead of up to 10 × 12 s).
  optionalRequestsBudgetMs: 8000,
  maxRoutesShown: 4,
  rerouteMinSavingS: 60,           // switch only if the new route saves at least 1 minute

  // --- How often each DataMall feed is refreshed (matches the guide's update frequency)
  // (traffic light map: once a day, because LTA updates that layer only occasionally)
  refreshMinutes: { speedBands: 5, incidents: 2, floods: 3, faultyLights: 2, trafficLightMap: 24 * 60 },

  // --- Hosted online (see server/config.js, "HOSTED MODE") ----------------------
  hosted: {
    // Requests per minute. A simulated drive at 120× rechecks about 12 times a minute.
    perVisitorPerMinute: { routing: 30, search: 10, reports: 20, other: 120 },
    // For all visitors together: protects the free routing and search services even if
    // someone fakes their address to get round the per-visitor limit.
    allVisitorsPerMinute: { routing: 150, search: 40 },
    privateReportsMaxVisitors: 2000, // private report lists kept in memory (oldest forgotten first)
    privateReportsMaxEach: 50,
  },

  // Requests outside this box are rejected (it covers mainland Singapore and nearby islands).
  singaporeBounds: { minLat: 1.13, maxLat: 1.48, minLon: 103.55, maxLon: 104.1 },
};
