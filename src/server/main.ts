/**
 * Native Node.js HTTP server exposing all 15 SNMP Bridge endpoints and dist/ui assets.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';

import { isIpAllowed, loadSettings, type Settings } from './config.ts';
import { MetricsDB } from './db.ts';
import { BridgeState, type TplinkClientLike } from './poller.ts';
import { SnmpClient } from './snmpClient.ts';

const MAX_BODY_BYTES = 65_536;
const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');

const MIME_BY_EXT = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.map', 'application/json; charset=utf-8']
]);

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyApiKey(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function formatHistoryJson(
  state: BridgeState,
  hours: number
): Record<string, unknown> {
  const raw = state.db.getHistory(hours, state.detectedWanIfaces());
  const labels = state.getSwitchPortLabels();
  const switchPorts: Record<string, unknown> = {};
  const hasLabels = Object.keys(labels).length > 0;
  for (const [portKey, samples] of raw.switch_ports) {
    if (hasLabels) {
      const display = labels[portKey];
      if (display) switchPorts[display] = samples;
    } else {
      switchPorts[portKey] = samples;
    }
  }
  return {
    bucket_seconds: raw.bucket_seconds,
    hours: raw.hours,
    router: raw.router,
    wans: Object.fromEntries(raw.wans),
    devices: Object.fromEntries(raw.devices),
    switch_ports: switchPorts,
    switch_name: state.switchLiveName ?? state.s.switchName
  };
}

function clampHours(url: URL, retentionDays: number): number {
  const raw = url.searchParams.get('hours');
  const maxHours = Math.max(1, retentionDays * 24);
  if (!raw) return Math.min(24, maxHours);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return Math.min(24, maxHours);
  return Math.min(parsed, maxHours);
}

function serveStaticAsset(reqPath: string, res: ServerResponse): boolean {
  const rel = reqPath.replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\\')) return false;
  const full = resolve(DIST_UI_DIR, rel);
  if (!full.startsWith(DIST_UI_DIR) || !existsSync(full)) return false;
  const mime = MIME_BY_EXT.get(extname(full).toLowerCase()) ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': mime });
  res.end(readFileSync(full));
  return true;
}

export function createAppServer(settings: Settings, state: BridgeState): Server {
  return createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const pathname = url.pathname;

      if (pathname.startsWith('/topology')) {
        res.setHeader(
          'Content-Security-Policy',
          `frame-ancestors 'self' ${settings.frameAncestors}`
        );
      }

      if (pathname === '/health' && method === 'GET') {
        sendJson(res, 200, state.getHealth());
        return;
      }

      if (pathname.startsWith('/api/')) {
        const headerVal = req.headers['x-api-key'];
        const provided = Array.isArray(headerVal) ? headerVal[0] : headerVal;
        if (!verifyApiKey(provided, settings.apiKey)) {
          sendJson(res, 401, { detail: 'Invalid or missing X-API-Key' });
          return;
        }
        if (method !== 'GET') {
          sendJson(res, 405, { detail: 'Method Not Allowed' });
          return;
        }
        if (pathname === '/api/router') return sendJson(res, 200, state.getRouterPayload());
        if (pathname === '/api/switch') return sendJson(res, 200, state.getSwitchPayload());
        if (pathname === '/api/routers') return sendJson(res, 200, state.getRoutersPayload());
        if (pathname === '/api/switches') return sendJson(res, 200, state.getSwitchesPayload());
        if (pathname === '/api/wifi') return sendJson(res, 200, state.getWifiPayload());
        if (pathname === '/api/nvr') return sendJson(res, 200, state.getNvrPayload());
        if (pathname === '/api/topology') return sendJson(res, 200, state.getTopologyPayload());
        if (pathname === '/api/history') {
          return sendJson(res, 200, formatHistoryJson(state, clampHours(url, settings.retentionDays)));
        }
        sendJson(res, 404, { detail: 'Not Found' });
        return;
      }

      if (pathname.startsWith('/topology')) {
        const remoteIp = req.socket.remoteAddress ?? '';
        if (!isIpAllowed(remoteIp, settings.allowedCidrs)) {
          sendJson(res, 403, { detail: 'Forbidden' });
          return;
        }
        if (pathname === '/topology' && method === 'GET') {
          const indexPath = join(DIST_UI_DIR, 'index.html');
          if (!existsSync(indexPath)) {
            sendJson(res, 503, { detail: 'UI build not found (run npm run build:ui)' });
            return;
          }
          const html = readFileSync(indexPath, 'utf8')
            .replaceAll('__UI_REFRESH_SECONDS__', String(settings.topologyUiRefresh))
            .replaceAll('__SITE_NAME__', settings.siteName.replaceAll('"', '&quot;'));
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }
        if (pathname === '/topology/data' && method === 'GET') {
          const inm = req.headers['if-none-match'];
          if (inm && inm === state.topologyEtag) {
            res.writeHead(304, { ETag: state.topologyEtag });
            res.end();
            return;
          }
          sendJson(res, 200, state.getTopologyPayload(), { ETag: state.topologyEtag });
          return;
        }
        if (pathname === '/topology/refresh' && method === 'POST') {
          const result = await state.forceRefresh();
          sendJson(
            res,
            200,
            { ...result, topology: state.getTopologyPayload() },
            { ETag: state.topologyEtag }
          );
          return;
        }
        if (pathname === '/topology/prefs' && method === 'GET') {
          const raw = state.db.getMeta('ui_expand_all_hosts', '0') ?? '0';
          const enabled = ['1', 'true', 'yes'].includes(raw.trim().toLowerCase());
          sendJson(res, 200, { expand_all_hosts: enabled });
          return;
        }
        if (pathname === '/topology/prefs' && method === 'PUT') {
          const body = await readJsonBody(req);
          const enabled = Boolean(body.expand_all_hosts);
          state.db.setMeta('ui_expand_all_hosts', enabled ? '1' : '0');
          sendJson(res, 200, { expand_all_hosts: enabled });
          return;
        }
        if (pathname === '/topology/history' && method === 'GET') {
          sendJson(res, 200, formatHistoryJson(state, clampHours(url, settings.retentionDays)));
          return;
        }
        sendJson(res, 404, { detail: 'Not Found' });
        return;
      }

      if (pathname.startsWith('/assets/') && method === 'GET' && serveStaticAsset(pathname, res)) {
        return;
      }

      sendJson(res, 404, { detail: 'Not Found' });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { detail: err instanceof Error ? err.message : 'Internal error' });
      }
    });
  });
}

function createNoopTplinkClient(): TplinkClientLike {
  return {
    async poll() {
      return { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };
    },
    shutdown() {
      // No-op until Milestone 3 TP-Link native client is wired
    }
  };
}

export async function startServer(): Promise<void> {
  const settings = loadSettings();
  const db = new MetricsDB(settings.dbPath, settings.retentionDays);
  const snmp = new SnmpClient(settings);
  const tplink = createNoopTplinkClient();
  const state = new BridgeState(settings, db, snmp, tplink);

  db.open();
  snmp.setup();
  state.start();

  const server = createAppServer(settings, state);
  const shutdown = (): void => {
    state.stop();
    void tplink.shutdown();
    snmp.cleanup();
    db.close();
    server.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  await new Promise<void>((resolveListen) => {
    server.listen(settings.port, settings.bindHost, resolveListen);
  });
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isEntrypoint) {
  await startServer();
}
