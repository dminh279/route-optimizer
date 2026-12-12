/* ============================================================================
   FILE: server/http/util.js                LAYER: HTTP (the server's front door)

   IN PLAIN ENGLISH
   Small helpers for web requests:
     - sendJson:      reply with JSON, compressed (gzip) when the browser allows it.
                      Traffic data shrinks ~5-10x, so devices download much less.
     - readJsonBody:  read the JSON the browser sent (with a size limit)
     - isFromThisApp: block other websites from changing things here
     - visitorId / clientAddress: who is asking (private reports, request limits)
     - parsePoint / parseRoute: check incoming data is sensible before using it
   ============================================================================ */

import zlib from 'node:zlib';
import { inSingapore } from '../core/geo.js';
import { ValidationError } from '../lib/errors.js';

export function sendJson(res, status, data, req) {
  const body = Buffer.from(JSON.stringify(data));
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'accept-encoding' };
  const acceptsGzip = /\bgzip\b/.test(req?.headers['accept-encoding'] || '');
  if (acceptsGzip && body.length > 1024) {
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip' });
    return res.end(zlib.gzipSync(body));
  }
  res.writeHead(status, headers);
  res.end(body);
}

/** Reads the request body as JSON. Rejects bodies over maxBytes or that are not valid JSON. */
export function readJsonBody(req, maxBytes = 5_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { reject(new ValidationError('Request too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new ValidationError('Request body is not valid JSON.')); }
    });
    req.on('error', reject);
  });
}

/**
 * Changes (POST/DELETE) are only accepted from this app's own page, or from
 * tools like curl that send no Origin. This stops a random website you visit
 * from, say, adding reports or overwriting your DataMall key in the background.
 *   On your computer: the page must come from localhost.
 *   Hosted: the page must come from the app's own address (publicUrls, or the
 *   same address the request was sent to). A localhost page is someone else's site there.
 */
export function isFromThisApp(req, { hosted = false, publicUrls = [] } = {}) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!hosted) return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (publicUrls.includes(origin)) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

/** The visitor's browser id (sent by public/js/api.js), or 'anonymous' if missing or malformed. */
export function visitorId(req) {
  const id = String(req.headers['x-visitor-id'] || '');
  return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : 'anonymous';
}

/**
 * Who is asking, for request limits. Hosted, every request arrives through the host's
 * proxy, so the visitor's own address is the first entry of X-Forwarded-For.
 * (Render does not document this header; a visitor could fake it, which is why there
 * is also a limit for all visitors together, see app.js.)
 */
export function clientAddress(req, { hosted = false } = {}) {
  const forwarded = hosted ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

/** Checks `value` is a { lat, lon } point inside Singapore (numbers or number-strings). */
export function parsePoint(value, name) {
  const p = { lat: Number(value?.lat), lon: Number(value?.lon) };
  if (value?.lat === '' || value?.lon === '' || !inSingapore(p)) {
    throw new ValidationError(`"${name}" must be a { lat, lon } point inside Singapore.`);
  }
  return p;
}

/** Checks `value` has the route shape { coords: [[lon,lat]...], dist: [...], dur: [...] }. */
export function parseRoute(value, name) {
  const { coords, dist, dur } = value || {};
  const ok = Array.isArray(coords) && Array.isArray(dist) && Array.isArray(dur)
    && coords.length >= 2 && coords.length <= 50_000
    && dist.length === coords.length - 1 && dur.length === dist.length
    && coords.every(c => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))
    && dist.every(Number.isFinite) && dur.every(Number.isFinite);
  if (!ok) throw new ValidationError(`"${name}" must be a route: { coords: [[lon, lat], ...], dist: [...], dur: [...] }.`);
  return { coords: coords.map(c => [c[0], c[1]]), dist, dur };
}
