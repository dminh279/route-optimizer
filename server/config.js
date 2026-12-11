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
  return {
    port: Number(process.env.PORT) || 3000,
    host: '127.0.0.1', // only this computer can open the app (keeps the key endpoint private)
    datamallKey: cleanKey(process.env.DATAMALL_ACCOUNT_KEY),
    routingUrl: (process.env.ROUTING_URL || 'https://router.project-osrm.org').replace(/\/+$/, ''),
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
