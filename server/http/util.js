/* ============================================================================
   FILE: server/http/util.js                LAYER: HTTP (the server's front door)

   IN PLAIN ENGLISH
   Small helpers for web requests:
     - sendJson:      reply with JSON, compressed (gzip) when the browser allows it.
                      Traffic data shrinks ~5-10x, so devices download much less.
     - readJsonBody:  read the JSON the browser sent (with a size limit)
     - isFromThisApp: block other websites from changing things here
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
 * from, say, overwriting your DataMall key in the background.
 */
export function isFromThisApp(req) {
  const origin = req.headers.origin;
  return !origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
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
