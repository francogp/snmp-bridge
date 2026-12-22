/**
 * Native Node.js HTTP server exposing all 15 SNMP Bridge endpoints and dist/ui assets.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse
} from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

import { isIpAllowed, loadSettings, type Settings } from './config.ts';
import { MetricsDB } from './db.ts';
import { BridgeState } from './poller.ts';
import { SnmpClient } from './snmpClient.ts';
import { TplinkClient } from './tplinkClient.ts';

const MAX_BODY_BYTES = 65_536;
const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');
const HTTP_OK = 200;
const HTTP_NOT_MODIFIED = 304;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_INTERNAL_ERROR = 500;
const HTTP_SERVICE_UNAVAILABLE = 503;
const DEFAULT_HISTORY_HOURS = 24;
const HOURS_PER_DAY = 24;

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
  extraHeaders: OutgoingHttpHeaders = {}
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

function makeUniqueKeyAssigner(): (base: string, rawKey: string) => string {
  const seen = new Map<string, number>();
  return (base: string, rawKey: string): string => {
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} (${rawKey})`;
  };
}

function formatHistoryJson(state: BridgeState, hours: number): Record<string, unknown> {
  const raw = state.db.getHistory(hours, state.detectedWanIfaces());
  const labels = state.getSwitchPortLabels();
  const switchPorts = new Map<string, unknown>();
  const hasLabels = labels.size > 0;
  for (const [portKey, samples] of raw.switch_ports) {
    if (hasLabels) {
      const display = labels.get(portKey);
      if (display) switchPorts.set(display, samples);
    } else {
      switchPorts.set(portKey, samples);
    }
  }

  const nextDevKey = makeUniqueKeyAssigner();
  const devices = new Map<string, unknown>();
  for (const [devKey, samples] of raw.devices) {
    devices.set(nextDevKey(state.getDeviceDisplayName(devKey), devKey), samples);
  }

  const switchIds = state.getSwitchDeviceIds();
  const allPortHistory = state.db.getSwitchPortHistoryAll(hours, switchIds);
  const allPortLabels = state.getAllSwitchPortLabels();
  const nextSwKey = makeUniqueKeyAssigner();
  const switchPortsByDevice = new Map<string, Record<string, unknown>>();
  for (const [swId, portsMap] of allPortHistory) {
    const swName = nextSwKey(state.getDeviceDisplayName(swId), swId);
    const swLabels = allPortLabels.get(swId);
    const outPorts = new Map<string, unknown>();
    for (const [portKey, samples] of portsMap) {
      const display = swLabels?.get(portKey) ?? portKey;
      outPorts.set(display, samples);
    }
    if (outPorts.size > 0) {
      switchPortsByDevice.set(swName, Object.fromEntries(outPorts));
    }
  }

  return {
    bucket_seconds: raw.bucket_seconds,
    hours: raw.hours,
    router: raw.router,
    wans: Object.fromEntries(raw.wans),
    devices: Object.fromEntries(devices),
    switch_ports: Object.fromEntries(switchPorts),
    switch_ports_by_device: Object.fromEntries(switchPortsByDevice),
    switch_name: state.switchLiveName ?? state.s.switchName
  };
}

function clampHours(url: URL, retentionDays: number): number {
  const raw = url.searchParams.get('hours');
  const maxHours = Math.max(1, retentionDays * HOURS_PER_DAY);
  if (!raw) return Math.min(DEFAULT_HISTORY_HOURS, maxHours);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return Math.min(DEFAULT_HISTORY_HOURS, maxHours);
  return Math.min(parsed, maxHours);
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function serveStaticAsset(reqPath: string, res: ServerResponse): boolean {
  const rel = reqPath.replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\\')) return false;
  const full = resolve(DIST_UI_DIR, rel);
  if ((full !== DIST_UI_DIR && !full.startsWith(DIST_UI_DIR + sep)) || !existsSync(full)) {
    return false;
  }
  const mime = MIME_BY_EXT.get(extname(full).toLowerCase()) ?? 'application/octet-stream';
  res.writeHead(HTTP_OK, { 'content-type': mime });
  res.end(readFileSync(full));
  return true;
}

const API_GET_ROUTES = new Map<string, (state: BridgeState, url: URL, s: Settings) => unknown>([
  ['/api/router', (state) => state.getRouterPayload()],
  ['/api/switch', (state) => state.getSwitchPayload()],
  ['/api/routers', (state) => state.getRoutersPayload()],
  ['/api/switches', (state) => state.getSwitchesPayload()],
  ['/api/wifi', (state) => state.getWifiPayload()],
  ['/api/nvr', (state) => state.getNvrPayload()],
  ['/api/topology', (state) => state.getTopologyPayload()],
  ['/api/history', (state, url, s) => formatHistoryJson(state, clampHours(url, s.retentionDays))]
]);

function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  settings: Settings,
  state: BridgeState
): void {
  const headerVal = req.headers['x-api-key'];
  const provided = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!verifyApiKey(provided, settings.apiKey)) {
    sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Invalid or missing X-API-Key' });
    return;
  }
  if (method !== 'GET') {
    sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method Not Allowed' });
    return;
  }
  const handler = API_GET_ROUTES.get(url.pathname);
  if (!handler) {
    sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
    return;
  }
  sendJson(res, HTTP_OK, handler(state, url, settings));
}

function serveTopologyHtml(res: ServerResponse, settings: Settings): void {
  const indexPath = join(DIST_UI_DIR, 'index.html');
  if (!existsSync(indexPath)) {
    sendJson(res, HTTP_SERVICE_UNAVAILABLE, {
      detail: 'UI build not found (run npm run build:ui)'
    });
    return;
  }
  const html = readFileSync(indexPath, 'utf8')
    .replaceAll('__REFRESH_SECONDS__', String(settings.topologyUiRefresh))
    .replaceAll('__SITE_NAME__', escapeHtmlAttr(settings.siteName));
  res.writeHead(HTTP_OK, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function handleTopologyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  settings: Settings,
  state: BridgeState
): Promise<void> {
  const remoteIp = req.socket.remoteAddress ?? '';
  if (!isIpAllowed(remoteIp, settings.allowedCidrs)) {
    sendJson(res, HTTP_FORBIDDEN, { detail: 'Forbidden' });
    return;
  }
  const { pathname } = url;
  if (pathname === '/topology' && method === 'GET') {
    serveTopologyHtml(res, settings);
    return;
  }
  if (pathname === '/topology/data' && method === 'GET') {
    const inm = req.headers['if-none-match'];
    if (inm && inm === state.topologyEtag) {
      res.writeHead(HTTP_NOT_MODIFIED, { ETag: state.topologyEtag });
      res.end();
      return;
    }
    sendJson(res, HTTP_OK, state.getTopologyPayload(), { ETag: state.topologyEtag });
    return;
  }
  if (pathname === '/topology/refresh' && method === 'POST') {
    const result = await state.forceRefresh();
    sendJson(
      res,
      HTTP_OK,
      { ...result, topology: state.getTopologyPayload() },
      { ETag: state.topologyEtag }
    );
    return;
  }
  if (pathname === '/topology/prefs' && method === 'GET') {
    const raw = state.db.getMeta('ui_expand_all_hosts', '0') ?? '0';
    sendJson(res, HTTP_OK, {
      expand_all_hosts: ['1', 'true', 'yes'].includes(raw.trim().toLowerCase())
    });
    return;
  }
  if (pathname === '/topology/prefs' && method === 'PUT') {
    const body = await readJsonBody(req);
    const enabled = Boolean(body.expand_all_hosts);
    state.db.setMeta('ui_expand_all_hosts', enabled ? '1' : '0');
    sendJson(res, HTTP_OK, { expand_all_hosts: enabled });
    return;
  }
  if (pathname === '/topology/history' && method === 'GET') {
    sendJson(res, HTTP_OK, formatHistoryJson(state, clampHours(url, settings.retentionDays)));
    return;
  }
  sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
}

async function dispatchRequest(
  req: IncomingMessage,
  res: ServerResponse,
  settings: Settings,
  state: BridgeState
): Promise<void> {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const { pathname } = url;

  if (pathname.startsWith('/topology')) {
    res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${settings.frameAncestors}`);
  }
  if (pathname === '/health' && method === 'GET') {
    sendJson(res, HTTP_OK, state.getHealth());
    return;
  }
  if (pathname.startsWith('/api/')) {
    handleApiRequest(req, res, url, method, settings, state);
    return;
  }
  if (pathname.startsWith('/topology')) {
    await handleTopologyRequest(req, res, url, method, settings, state);
    return;
  }
  if (pathname.startsWith('/assets/') && method === 'GET' && serveStaticAsset(pathname, res)) {
    return;
  }
  sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
}

export function createAppServer(settings: Settings, state: BridgeState): Server {
  return createServer((req, res) => {
    void dispatchRequest(req, res, settings, state).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, HTTP_INTERNAL_ERROR, {
          detail: err instanceof Error ? err.message : 'Internal error'
        });
      }
    });
  });
}

export async function startServer(): Promise<void> {
  const settings = loadSettings();
  const db = new MetricsDB(settings.dbPath, settings.retentionDays);
  const snmp = new SnmpClient(settings);
  const tplink = new TplinkClient(settings);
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

if (import.meta.main) {
  await startServer();
}
