/* ============================================================================
   FILE: server/index.js                    LAYER: Setup (start here!)

   IN PLAIN ENGLISH
   The starting point: `npm start` runs this file. It builds every part of
   the server and plugs them together, like assembling a machine:

       settings (.env) ─┐
       routing engine  ─┤
       place search    ─┤
       traffic source  ─┼──► the web server ──► http://localhost:3000
       driver reports  ─┤
       key handling    ─┘

   This is the only place that picks the real parts (live DataMall, the
   public OSRM server). Tests build the same server with fake parts instead.
   ============================================================================ */

import { loadConfig, saveKeyToEnvFile } from './config.js';
import { createOsrmEngine } from './adapters/osrm.js';
import { createDataMallSource } from './adapters/datamall.js';
import { createDemoSource } from './adapters/demoData.js';
import { createNominatimGeocoder } from './adapters/nominatim.js';
import { createTrafficService } from './services/trafficService.js';
import { createReportStore } from './services/reportStore.js';
import { createKeyService } from './services/keyService.js';
import { createApp } from './app.js';

const config = loadConfig();

// Live DataMall data when a key is set, demo data otherwise.
const getSource = () => (config.datamallKey ? createDataMallSource({ key: config.datamallKey }) : createDemoSource());

const engine = createOsrmEngine({ baseUrl: config.routingUrl });
const geocoder = createNominatimGeocoder();
const traffic = createTrafficService({ getSource });
const reports = createReportStore();
const keys = createKeyService({
  config,
  saveKeyToEnv: key => saveKeyToEnvFile(key, config.envFile),
  onKeyChanged: () => traffic.switchSource(),
});

const server = createApp({ traffic, reports, engine, keys, geocoder, publicDir: config.publicDir });

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use. Close the other copy of the app, or set PORT=3001 in .env.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(config.port, config.host, async () => {
  console.log(`Reroute SG is running at http://localhost:${config.port}`);
  console.log(config.datamallKey ? 'Using LIVE LTA DataMall data.' : 'No DataMall key yet: using DEMO data. Add your key in the app or in .env.');
  console.log(`Routing engine: ${config.routingUrl}`);
  // Start downloading traffic now, so the first page load is quick.
  const snap = await traffic.snapshot();
  console.log(`Traffic loaded: ${snap.speed.count} road links, ${snap.incidents.length} incidents, ${snap.floods.length} flood alerts, `
    + `${snap.signals.junctions.length} traffic-light junctions (${snap.faultyLights.length} faulty).`);
  snap.errors.forEach(e => console.warn('  Problem:', e));
});
