#!/usr/bin/env node
'use strict';

/**
 * Minimal static server for the production build (`dist/`), used by the
 * Playwright E2E `webServer` configuration. Serves only files under `dist/`
 * with an SPA fallback to `index.html` for hash/history routes.
 *
 * Usage: node scripts/e2e-static-server.cjs
 * Env:   E2E_PORT (default 4173), E2E_HOST (default 127.0.0.1)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const HOST = process.env.E2E_HOST || '127.0.0.1';
const PORT = parseInt(process.env.E2E_PORT || '4173', 10);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  console.error(`[e2e-server] Production build missing: ${path.join(DIST_DIR, 'index.html')}. Run "npm run build" first.`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const safeRel = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, safeRel === '/' || safeRel === '\\' ? 'index.html' : safeRel);

  if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(filePath).pipe(res);
});

server.on('error', (err) => {
  console.error('[e2e-server] Failed to start:', err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[e2e-server] Serving dist/ on http://${HOST}:${PORT}`);
});
