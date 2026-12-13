/* ============================================================================
   FILE: server/app.js                      LAYER: HTTP (the server's front door)

   IN PLAIN ENGLISH
   The web server itself. For every request from the browser it decides:
     - "/api/health" → "I'm alive" (for the host's health checks; loads nothing)
     - "/api/..."    → run the matching handler from http/api.js and reply with JSON
     - "/shared/..." → send a file from shared/ (code the browser and server both use)
     - anything else → send a file from public/ (the web page)
   It also turns errors into clear replies:
     400 = your request was wrong, 403 = not allowed, 429 = too many requests,
     502 = an outside service (DataMall / routing / search) failed, 500 = a bug here.

   When the app is HOSTED online (see config.js), it also limits how many
   requests each visitor, and all visitors together, can make per minute.

   It receives all its parts ("dependencies") from server/index.js instead of
   creating them, so tests can plug in fakes (no internet needed).
   ============================================================================ */

import http from 'node:http';
import path from 'node:path';
import { createApi } from './http/api.js';
import { serveStatic } from './http/static.js';
import { sendJson, readJsonBody, isFromThisApp, visitorId, clientAddress } from './http/util.js';
import { createRateLimiter } from './lib/rateLimit.js';
import { SETTINGS } from './core/settings.js';

// Which limit each endpoint counts against (anything else under /api/ is "other").
const LIMIT_GROUP = {
  'POST /api/routes': 'routing', 'POST /api/reroute': 'routing',
  'GET /api/search': 'search',
  'POST /api/reports': 'reports', 'DELETE /api/reports': 'reports',
};

export function createApp({
  traffic, reports, engine, keys, geocoder, publicDir,
  hosted = false, publicUrls = [], limits = SETTINGS.hosted, now,
}) {
  const api = createApi({ traffic, reports, engine, keys, geocoder, hosted });
  const sharedDir = path.join(publicDir, '..', 'shared'); // code used by both server and browser

  // Request limits (hosted only): one limiter per group, per visitor and for everyone together.
  const perVisitor = {}, everyone = {};
  for (const [group, n] of Object.entries(limits.perVisitorPerMinute)) perVisitor[group] = createRateLimiter({ perMinute: n, now });
  for (const [group, n] of Object.entries(limits.allVisitorsPerMinute)) everyone[group] = createRateLimiter({ perMinute: n, now });
  function tooMany(req, endpoint) {
    const group = LIMIT_GROUP[endpoint] || 'other';
    if (perVisitor[group] && !perVisitor[group].allow(clientAddress(req, { hosted }))) return 'Too many requests from you. Wait a minute and try again.';
    if (everyone[group] && !everyone[group].allow('all')) return 'The app is busy right now. Wait a minute and try again.';
    return null;
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    // --- Health check: answers at once, downloads nothing (so it never wakes the traffic feeds) ---
    if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true }, req);

    // --- API requests ---
    if (url.pathname.startsWith('/api/')) {
      const endpoint = `${req.method} ${url.pathname}`;
      const handler = api[endpoint];
      if (!handler) return sendJson(res, 404, { error: `No API endpoint ${endpoint}` }, req);
      if (req.method !== 'GET' && !isFromThisApp(req, { hosted, publicUrls })) {
        return sendJson(res, 403, { error: 'Changes are only accepted from this app.' }, req);
      }
      if (hosted) {
        const why = tooMany(req, endpoint);
        if (why) return sendJson(res, 429, { error: why }, req);
      }
      try {
        const body = req.method === 'GET' ? {} : await readJsonBody(req);
        return sendJson(res, 200, await handler({ body, query: url.searchParams, visitor: visitorId(req) }), req);
      } catch (e) {
        const status = e.status || 500;
        if (status === 500) console.error(e);
        // An outside service failed (routing, place search): note why, so the host's logs show it.
        else if (status === 502) console.warn(`${endpoint}: ${e.message}`);
        return sendJson(res, status, { error: e.message }, req);
      }
    }

    // --- Web page files ---
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    if (url.pathname.startsWith('/shared/')) return serveStatic(res, sharedDir, url.pathname.slice('/shared'.length));
    return serveStatic(res, publicDir, url.pathname);
  });
}
