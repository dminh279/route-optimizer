/* ============================================================================
   FILE: server/http/static.js              LAYER: HTTP

   IN PLAIN ENGLISH
   Sends the web page's files (HTML, CSS, JavaScript) to the browser: from
   public/, and from shared/ (code used by both browser and server) at
   /shared/... It refuses any path that tries to reach outside those folders
   (so nobody can request, say, your .env file).
   ============================================================================ */

import fs from 'node:fs';
import path from 'node:path';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function serveStatic(res, publicDir, pathname) {
  let relative;
  try { relative = decodeURIComponent(pathname); } catch { relative = ''; }
  if (relative === '/' || relative === '') relative = '/index.html';

  const file = path.normalize(path.join(publicDir, relative));
  if (!file.startsWith(publicDir + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}
