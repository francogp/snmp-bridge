import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve, sep } from 'node:path';

const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');

export interface FixtureServerHandle {
  readonly url: string;
  readonly close: () => Promise<void>;
}

function readFixtureJsonBody(
  req: IncomingMessage,
  onParsed: (parsed: Record<string, unknown>) => void
): void {
  let body = '';
  req.on('data', (chunk: Buffer) => {
    body += chunk.toString('utf8');
  });
  req.on('end', () => {
    onParsed(JSON.parse(body || '{}') as Record<string, unknown>);
  });
}

export function startTopologyFixtureServer(
  topology: unknown,
  prefs: { expand_all_hosts: boolean; show_status_ear?: boolean } = {
    expand_all_hosts: false,
    show_status_ear: true
  }
): Promise<FixtureServerHandle> {
  const currentPrefs = {
    expand_all_hosts: prefs.expand_all_hosts,
    show_status_ear: prefs.show_status_ear ?? true
  };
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
      if (req.method === 'PUT') {
        readFixtureJsonBody(req, (parsed) => {
          if (typeof parsed.expand_all_hosts === 'boolean') {
            currentPrefs.expand_all_hosts = parsed.expand_all_hosts;
          }
          if (typeof parsed.show_status_ear === 'boolean') {
            currentPrefs.show_status_ear = parsed.show_status_ear;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(currentPrefs));
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(currentPrefs));
      return;
    }
    if (
      (url.pathname === '/topology/node-state' ||
        url.pathname === '/topology/router-intruder-policy') &&
      req.method === 'PUT'
    ) {
      readFixtureJsonBody(req, (parsed) => {
        const topoObj = topology as { nodes?: Array<Record<string, unknown>> };
        const id = typeof parsed.id === 'string' ? parsed.id : '';
        const target = topoObj.nodes?.find((n) => n.id === id);
        if (!target) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: `Node '${id}' not found` }));
          return;
        }
        if (url.pathname === '/topology/node-state') {
          if (typeof parsed.saved === 'boolean') target.saved = parsed.saved;
          if (typeof parsed.alert_mode === 'string') target.alert_mode = parsed.alert_mode;
        } else if (typeof parsed.detect_intruders === 'boolean') {
          target.detect_intruders = parsed.detect_intruders;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          ETag: '"fixture-mutated"'
        });
        res.end(JSON.stringify({ topology, etag: '"fixture-mutated"' }));
      });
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
