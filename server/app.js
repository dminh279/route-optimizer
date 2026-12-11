/* ============================================================================
   FILE: server/app.js                      LAYER: HTTP (the server's front door)

   IN PLAIN ENGLISH
   The web server itself. For every request from the browser it decides:
     - "/api/..."    → run the matching handler from http/api.js and reply with JSON
     - "/shared/..." → send a file from shared/ (code the browser and server both use)
     - anything else → send a file from public/ (the web page)
   It also turns errors into clear replies:
     400 = your request was wrong, 403 = not allowed,
     502 = an outside service (DataMall / routing / search) failed, 500 = a bug here.

   It receives all its parts ("dependencies") from server/index.js instead of
   creating them, so tests can plug in fakes (no internet needed).
   ============================================================================ */

import http from 'node:http';
import path from 'node:path';
import { createApi } from './http/api.js';
import { serveStatic } from './http/static.js';
import { sendJson, readJsonBody, isFromThisApp } from './http/util.js';

export function createApp({ traffic, reports, engine, keys, geocoder, publicDir }) {
  const api = createApi({ traffic, reports, engine, keys, geocoder });
  const sharedDir = path.join(publicDir, '..', 'shared'); // code used by both server and browser

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    // --- API requests ---
    if (url.pathname.startsWith('/api/')) {
      const handler = api[`${req.method} ${url.pathname}`];
      if (!handler) return sendJson(res, 404, { error: `No API endpoint ${req.method} ${url.pathname}` }, req);
      if (req.method !== 'GET' && !isFromThisApp(req)) {
        return sendJson(res, 403, { error: 'Changes are only accepted from this app.' }, req);
      }
      try {
        const body = req.method === 'GET' ? {} : await readJsonBody(req);
        return sendJson(res, 200, await handler({ body, query: url.searchParams }), req);
      } catch (e) {
        const status = e.status || 500;
        if (status === 500) console.error(e);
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
