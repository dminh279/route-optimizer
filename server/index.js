/* ============================================================================
   FILE: server/index.js                    LAYER: Setup (start here!)

   IN PLAIN ENGLISH
   The starting point: `npm start` runs this file. It builds every part of
   the server and plugs them together, like assembling a machine:

       settings (.env) ─┐
       routing engine  ─┤   (OSRM, or our own A*: ROUTING_ENGINE=astar)
       place search    ─┤
       traffic source  ─┼──► the web server ──► http://localhost:3000
       driver reports  ─┤
       key handling    ─┘

   This is the only place that picks the real parts (live DataMall, the
   public OSRM server or our own routing engine). Tests build the same
   server with fake parts instead.
   ============================================================================ */

import { loadConfig, saveKeyToEnvFile } from './config.js';
import { createOsrmEngine } from './adapters/osrm.js';
import { createAstarEngine, loadRoadGraph } from './adapters/astar.js';
import { createDataMallSource } from './adapters/datamall.js';
import { createDemoSource } from './adapters/demoData.js';
import { createNominatimGeocoder } from './adapters/nominatim.js';
import { createTrafficService } from './services/trafficService.js';
import { createReportBook } from './services/reportStore.js';
import { createKeyService } from './services/keyService.js';
import { createApp } from './app.js';

const config = loadConfig();

// Live DataMall data when a key is set, demo data otherwise.
const getSource = () => (config.datamallKey ? createDataMallSource({ key: config.datamallKey }) : createDemoSource());

// The free OpenStreetMap services (routing, place search) ask every app to say who it is:
// the app's name plus a contact address (CONTACT_EMAIL) or its public web address.
const contact = config.contactEmail ? `mailto:${config.contactEmail}` : config.publicUrls[0];
const userAgent = `RerouteSG/1.0 (${contact ? `+${contact}` : 'local development'})`;
const traffic = createTrafficService({ getSource });
const engine = chooseRoutingEngine();
const geocoder = createNominatimGeocoder({ userAgent });
// Hosted online: every visitor's reports are private to their browser (see reportStore.js).
const reports = createReportBook({ privatePerVisitor: config.hosted });
const keys = createKeyService({
  config,
  saveKeyToEnv: key => saveKeyToEnvFile(key, config.envFile),
  onKeyChanged: () => traffic.switchSource(),
});

const server = createApp({
  traffic, reports, engine, keys, geocoder, publicDir: config.publicDir,
  hosted: config.hosted, publicUrls: config.publicUrls,
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use. Close the other copy of the app, or set PORT=3001 in .env.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(config.port, config.host, async () => {
  if (config.hosted) {
    console.log(`Reroute SG is running in HOSTED mode on port ${config.port}${config.publicUrls[0] ? ` (${config.publicUrls[0]})` : ''}.`);
    console.log('Hosted mode: key box off, reports private to each visitor, request limits on.');
  } else {
    console.log(`Reroute SG is running at http://localhost:${config.port}`);
  }
  console.log(config.datamallKey ? 'Using LIVE LTA DataMall data.'
    : `No DataMall key yet: using DEMO data. ${config.hosted ? 'Set DATAMALL_ACCOUNT_KEY in the host\'s settings.' : 'Add your key in the app or in .env.'}`);
  console.log(`Routing engine: ${engine.name}${engine.graphInfo ? '' : ` (${config.routingUrl})`}`);
  // Start downloading traffic now, so the first page load is quick.
  const snap = await traffic.snapshot();
  console.log(`Traffic loaded: ${snap.speed.count} road links, ${snap.incidents.length} incidents, ${snap.floods.length} flood alerts, `
    + `${snap.signals.junctions.length} traffic-light junctions (${snap.faultyLights.length} faulty).`);
  snap.errors.forEach(e => console.warn('  Problem:', e));
  // Our own engine: put LTA's live speeds on its roads now, not during someone's first route.
  await engine.warmUp?.();
});

/**
 * OSRM unless ROUTING_ENGINE=astar. If our own engine cannot start (no road graph file yet),
 * say why and use OSRM, so the app still works.
 */
function chooseRoutingEngine() {
  const osrm = () => createOsrmEngine({ baseUrl: config.routingUrl, userAgent });
  if (config.routingEngine !== 'astar') return osrm();
  try {
    const started = performance.now();
    const graph = loadRoadGraph(config.roadGraphFile);
    const engine = createAstarEngine({
      graph,
      getSpeedIndex: async () => (await traffic.snapshot()).speed.index,
      log: message => console.log(message),
    });
    const g = engine.graphInfo;
    console.log(`Road graph loaded: ${g.nodes} junctions, ${g.pieces} road pieces, map data as of ${g.osmDataAsOf || '?'} `
      + `(${Math.round(performance.now() - started)} ms).`);
    return engine;
  } catch (e) {
    console.error(`ROUTING_ENGINE=astar, but: ${e.message}. Using OSRM instead.`);
    return osrm();
  }
}
