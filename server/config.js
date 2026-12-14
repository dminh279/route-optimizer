/* ============================================================================
   FILE: server/config.js                   LAYER: Setup

   IN PLAIN ENGLISH
   Reads the app's settings from the .env file (your DataMall key, the port,
   which routing server to use) and can write a new key back into .env.
   The key only ever lives in .env and in the server's memory. It is never
   sent to the browser.

   .env settings (all optional):
     DATAMALL_ACCOUNT_KEY=...     your LTA DataMall AccountKey (no key → demo data)
     PORT=3000                    the port the web page is served on
     ROUTING_URL=https://...      your own OSRM server instead of the public demo one
     ROUTING_ENGINE=astar         use our OWN routing engine (A* on Singapore's road graph with
                                  live LTA speeds, adapters/astar.js) instead of OSRM. Needs the
                                  road graph file: npm run build-graph. Default: osrm.
     ROAD_GRAPH_FILE=...          another road graph file (default data/sg-road-graph.bin.gz)

   HOSTED MODE (putting the app online, e.g. on Render). Turned on by
   HOSTED=true, and automatically on Render (which always sets RENDER=true).
   Then the app:
     - accepts visitors from other computers (listens on 0.0.0.0)
     - turns the key box off: the key comes from the host's secret settings
     - keeps each visitor's reports private to their browser
     - limits how many requests each visitor can make
   More settings for hosted mode:
     PUBLIC_URL=https://...       the app's own address, if you give it your own domain
     CONTACT_EMAIL=you@...        sent with routing requests and place searches, as the free
                                  OpenStreetMap services ask (else the public web address is sent)
     HOST=...                     override the address the server listens on
   ============================================================================ */

import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const ENV_FILE = path.join(ROOT, '.env');

/** Removes spaces and accidental surrounding quotes from a pasted key. */
export function cleanKey(raw) {
  return String(raw ?? '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

export function loadConfig(envFile = ENV_FILE) {
  try { process.loadEnvFile(envFile); } catch { /* no .env yet: run on demo data */ }
  const env = process.env;
  const hosted = env.HOSTED === 'true' || env.RENDER === 'true';
  return {
    hosted,
    port: Number(env.PORT) || 3000,
    // On your computer: only this computer can open the app (keeps the key box private).
    // Hosted: everyone can (Render requires 0.0.0.0).
    host: env.HOST || (hosted ? '0.0.0.0' : '127.0.0.1'),
    // The app's own web addresses (Render sets RENDER_EXTERNAL_URL itself).
    publicUrls: [env.PUBLIC_URL, env.RENDER_EXTERNAL_URL].filter(Boolean).map(u => u.trim().replace(/\/+$/, '')),
    contactEmail: (env.CONTACT_EMAIL || '').trim(),
    datamallKey: cleanKey(env.DATAMALL_ACCOUNT_KEY),
    routingUrl: (env.ROUTING_URL || 'https://router.project-osrm.org').replace(/\/+$/, ''),
    routingEngine: (env.ROUTING_ENGINE || '').trim().toLowerCase() === 'astar' ? 'astar' : 'osrm',
    roadGraphFile: env.ROAD_GRAPH_FILE || path.join(ROOT, 'data', 'sg-road-graph.bin.gz'),
    publicDir: path.join(ROOT, 'public'),
    envFile,
  };
}

/** Writes DATAMALL_ACCOUNT_KEY=<key> into .env, replacing the old line and keeping everything else. */
export function saveKeyToEnvFile(key, envFile = ENV_FILE) {
  let text = '';
  try { text = fs.readFileSync(envFile, 'utf8'); } catch { /* file does not exist yet */ }
  const line = `DATAMALL_ACCOUNT_KEY=${key}`;
  const pattern = /^DATAMALL_ACCOUNT_KEY=.*$/m;
  if (pattern.test(text)) text = text.replace(pattern, line);
  else text += (text && !text.endsWith('\n') ? '\n' : '') + line + '\n';
  fs.writeFileSync(envFile, text);
}
