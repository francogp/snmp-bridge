import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve, sep } from 'node:path';

const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');

export interface FixtureServerHandle {
  readonly url: string;
  readonly close: () => Promise<void>;
}

export function startTopologyFixtureServer(
  topology: unknown,
  prefs: { readonly expand_all_hosts: boolean } = { expand_all_hosts: false }
): Promise<FixtureServerHandle> {
  const srv: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/topology') {
      const html = readFileSync(join(DIST_UI_DIR, 'index.html'), 'utf8')
        .replaceAll('__REFRESH_SECONDS__', '30')
        .replaceAll('__SITE_NAME__', 'Homelab');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/topology/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(topology));
      return;
    }
    if (url.pathname === '/topology/history') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ router: [], devices: {} }));
      return;
    }
    if (url.pathname === '/topology/prefs') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(prefs));
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      const rel = url.pathname.replace(/^\/+/, '');
      const full = resolve(DIST_UI_DIR, rel);
      if (full.startsWith(DIST_UI_DIR + sep)) {
        const mime = full.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : 'text/javascript; charset=utf-8';
        res.writeHead(200, { 'content-type': mime });
        res.end(readFileSync(full));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolveStart) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      resolveStart({
        url: `http://127.0.0.1:${String(port)}`,
        close: () => new Promise<void>((done) => srv.close(() => done()))
      });
    });
  });
}
