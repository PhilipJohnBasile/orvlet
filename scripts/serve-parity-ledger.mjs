import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const root = await fs.realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs'));
const ledger = path.join(root, 'orvlet-parity-ledger.html');
const types = { '.html': 'text/html; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
const compressible = new Set(['.html', '.md', '.json', '.css', '.js', '.svg']);
const gzipCache = new Map();
const server = http.createServer(async (req, res) => {
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return; }
  try {
    const requested = decodeURIComponent(new URL(req.url, 'http://127.0.0.1:4317').pathname);
    if (requested.endsWith('.tmp')) { res.writeHead(404); res.end(); return; }
    const candidate = requested === '/' ? ledger : path.resolve(root, '.' + requested);
    const target = await fs.realpath(candidate);
    if (!target.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    if (target.endsWith('.tmp')) { res.writeHead(404); res.end(); return; }
    const info = await fs.stat(target);
    if (!info.isFile()) { res.writeHead(404); res.end(); return; }
    const ext = path.extname(target);
    const headers = { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
    const wantsGzip = compressible.has(ext) && info.size > 1024 && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    let payload;
    if (wantsGzip) {
      const cached = gzipCache.get(target);
      if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
        payload = cached.bytes;
      } else {
        payload = await gzipAsync(await fs.readFile(target), { level: 6 });
        if (gzipCache.size > 32) gzipCache.clear();
        gzipCache.set(target, { size: info.size, mtimeMs: info.mtimeMs, bytes: payload });
      }
      headers['Content-Encoding'] = 'gzip';
    } else {
      payload = await fs.readFile(target);
    }
    headers['Content-Length'] = payload.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : payload);
  } catch { res.writeHead(404); res.end('Not found'); }
});
const port = Number(process.env.PARITY_LEDGER_PORT) || 4317;
server.listen(port, '127.0.0.1', () => console.log(`Serving canonical ledger ${ledger} at http://127.0.0.1:${port}/`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
