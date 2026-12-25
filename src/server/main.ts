/**
 * Native Node.js HTTP server exposing SNMP Bridge endpoints and dist/ui assets.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse
} from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

import { isDeviceKind } from '../shared/deviceKinds.ts';
import { validateSettingsUpdatePatch } from '../shared/thresholds.ts';
import { isAlertMode } from '../shared/types.ts';
import { isIpAllowed, loadSettings, type Settings } from './config.ts';
import { assertValidNodeId, MetricsDB, normalizeNodeAlias } from './db.ts';
import { BridgeState, NodeMutationError, WolMutationError } from './poller.ts';
import { SnmpClient } from './snmpClient.ts';
import { TplinkClient } from './tplinkClient.ts';

const MAX_BODY_BYTES = 65_536;
const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');
const HTTP_OK = 200;
const HTTP_NOT_MODIFIED = 304;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_INTERNAL_ERROR = 500;
const HTTP_SERVICE_UNAVAILABLE = 503;
const DEFAULT_HISTORY_HOURS = 24;
const HOURS_PER_DAY = 24;
const GZIP_LEVEL = 6;
const HISTORY_CACHE_TTL_MS = 20_000;
const HASHED_ASSET_RE = /-[A-Za-z0-9_-]{8,}\.(?:js|css)$/;
const ETAG_HEX_LEN = 16;

interface CachedBufferEntry {
  readonly raw: Buffer;
  readonly gzip: Buffer;
  readonly etag: string;
}

interface StaticCacheEntry extends CachedBufferEntry {
  readonly mime: string;
  readonly mtimeMs: number;
  readonly immutable: boolean;
}

interface HistoryCacheEntry extends CachedBufferEntry {
  readonly version: number;
  readonly expiresAtMs: number;
}

const staticAssetCache = new Map<string, StaticCacheEntry>();
const historyCache = new Map<number, HistoryCacheEntry>();
let cachedHtml: { raw: Buffer; gzip: Buffer; mtimeMs: number; key: string } | null = null;

function acceptsGzip(req: IncomingMessage): boolean {
  const hdr = req.headers['accept-encoding'];
  const raw = Array.isArray(hdr) ? hdr.join(',') : (hdr ?? '');
  return /\bgzip\b/i.test(raw);
}

function matchesIfNoneMatch(headerVal: string | string[] | undefined, etag: string): boolean {
  if (!headerVal) return false;
  const raw = Array.isArray(headerVal) ? headerVal.join(',') : headerVal;
  const target = etag.replace(/^W\//i, '').trim();
  for (const token of raw.split(',')) {
    const t = token.trim();
    if (!t) continue;
    if (t === '*') return true;
    if (t.replace(/^W\//i, '').trim() === target) return true;
  }
  return false;
}

function sendCachedBuffer(
  req: IncomingMessage,
  res: ServerResponse,
  entry: CachedBufferEntry,
  contentType: string,
  cacheControl: string
): void {
  if (matchesIfNoneMatch(req.headers['if-none-match'], entry.etag)) {
    res.writeHead(HTTP_NOT_MODIFIED, {
      ETag: entry.etag,
      Vary: 'Accept-Encoding',
      'cache-control': cacheControl
    });
    res.end();
    return;
  }
  const useGzip = acceptsGzip(req);
  const body = useGzip ? entry.gzip : entry.raw;
  res.writeHead(HTTP_OK, {
    'content-type': contentType,
    'cache-control': cacheControl,
    ETag: entry.etag,
    Vary: 'Accept-Encoding',
    ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
    'content-length': body.byteLength
  });
  res.end(body);
}

function getOrBuildHistoryEntry(state: BridgeState, hours: number): HistoryCacheEntry {
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  const prev = historyCache.get(hours);
  if (prev && prev.version === state.historyVersion && nowMs < prev.expiresAtMs) {
    return prev;
  }
  const raw = Buffer.from(JSON.stringify(formatHistoryJson(state, hours)), 'utf8');
  const entry: HistoryCacheEntry = {
    raw,
    gzip: gzipSync(raw, { level: GZIP_LEVEL }),
    etag: `"${createHash('sha256').update(raw).digest('hex').slice(0, ETAG_HEX_LEN)}"`,
    version: state.historyVersion,
    expiresAtMs: nowMs + HISTORY_CACHE_TTL_MS
  };
  historyCache.set(hours, entry);
  return entry;
}

const MIME_BY_EXT = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon']
]);

function sanitizeFrameAncestors(raw: string): string {
  const tokens = raw
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/[;\r\n]/.test(t));
  return tokens.join(' ');
}

function isOriginAllowed(req: IncomingMessage, settings: Settings): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) return true;
  if (Array.isArray(originHeader)) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  const host = req.headers.host ?? '';
  if (originUrl.host === host) return true;
  const allowed = sanitizeFrameAncestors(settings.frameAncestors).split(/\s+/).filter(Boolean);
  return allowed.includes(originUrl.origin);
}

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

async function readRawJsonBody(req: IncomingMessage): Promise<unknown> {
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
  if (!text) {
    throw new Error('Empty JSON body');
  }
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await readRawJsonBody(req);
  } catch (err) {
    if (err instanceof Error && err.message === 'Empty JSON body') return {};
    throw err;
  }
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

function serveStaticAsset(req: IncomingMessage, reqPath: string, res: ServerResponse): boolean {
  const rel = reqPath.replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\\')) return false;
  const full = resolve(DIST_UI_DIR, rel);
  if (full !== DIST_UI_DIR && !full.startsWith(DIST_UI_DIR + sep)) return false;
  const st = statSync(full, { throwIfNoEntry: false });
  if (!st?.isFile()) return false;
  const ext = extname(full).toLowerCase();
  if (ext === '.map') return false;
  let cached = staticAssetCache.get(full);
  if (!cached || cached.mtimeMs !== st.mtimeMs) {
    const raw = readFileSync(full);
    cached = {
      raw,
      gzip: gzipSync(raw, { level: GZIP_LEVEL }),
      etag: `"${createHash('sha256').update(raw).digest('hex').slice(0, ETAG_HEX_LEN)}"`,
      mime: MIME_BY_EXT.get(ext) ?? 'application/octet-stream',
      mtimeMs: st.mtimeMs,
      immutable: HASHED_ASSET_RE.test(rel)
    };
    staticAssetCache.set(full, cached);
  }
  const cacheControl = cached.immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
  sendCachedBuffer(req, res, cached, cached.mime, cacheControl);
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
  [
    '/api/history',
    (state, url) =>
      formatHistoryJson(state, clampHours(url, state.getEffectiveRuntimeSettings().retentionDays))
  ]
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
  if (url.pathname === '/api/topology') {
    sendCachedBuffer(
      req,
      res,
      { raw: state.topologyJson, gzip: state.topologyGzip, etag: state.topologyEtag },
      'application/json; charset=utf-8',
      'no-store'
    );
    return;
  }
  if (url.pathname === '/api/history') {
    const entry = getOrBuildHistoryEntry(
      state,
      clampHours(url, state.getEffectiveRuntimeSettings().retentionDays)
    );
    sendCachedBuffer(req, res, entry, 'application/json; charset=utf-8', 'no-store');
    return;
  }
  const handler = API_GET_ROUTES.get(url.pathname);
  if (!handler) {
    sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
    return;
  }
  sendJson(res, HTTP_OK, handler(state, url, settings));
}

function serveTopologyHtml(req: IncomingMessage, res: ServerResponse, state: BridgeState): void {
  const indexPath = join(DIST_UI_DIR, 'index.html');
  const st = statSync(indexPath, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    sendJson(res, HTTP_SERVICE_UNAVAILABLE, {
      detail: 'UI build not found (run npm run build:ui)'
    });
    return;
  }
  const eff = state.getEffectiveRuntimeSettings();
  const key = `${String(eff.topologyUiRefresh)}:${eff.siteName}`;
  if (!cachedHtml || cachedHtml.mtimeMs !== st.mtimeMs || cachedHtml.key !== key) {
    const html = readFileSync(indexPath, 'utf8')
      .replaceAll('__REFRESH_SECONDS__', String(eff.topologyUiRefresh))
      .replaceAll('__SITE_NAME__', escapeHtmlAttr(eff.siteName));
    const raw = Buffer.from(html, 'utf8');
    cachedHtml = {
      raw,
      gzip: gzipSync(raw, { level: GZIP_LEVEL }),
      mtimeMs: st.mtimeMs,
      key
    };
  }
  const useGzip = acceptsGzip(req);
  const body = useGzip ? cachedHtml.gzip : cachedHtml.raw;
  res.writeHead(HTTP_OK, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    Vary: 'Accept-Encoding',
    ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
    'content-length': body.byteLength
  });
  res.end(body);
}

function readTopologyPrefs(state: BridgeState): {
  expand_all_hosts: boolean;
  show_status_ear: boolean;
} {
  const rawExpand = state.db.getMeta('ui_expand_all_hosts', '0') ?? '0';
  const rawEar = state.db.getMeta('ui_show_status_ear', '1') ?? '1';
  return {
    expand_all_hosts: ['1', 'true', 'yes'].includes(rawExpand.trim().toLowerCase()),
    show_status_ear: !['0', 'false', 'no'].includes(rawEar.trim().toLowerCase())
  };
}

async function handleTopologyPrefs(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState
): Promise<void> {
  if (method === 'PUT') {
    const body = await readJsonBody(req);
    if (typeof body.expand_all_hosts === 'boolean') {
      state.db.setMeta('ui_expand_all_hosts', body.expand_all_hosts ? '1' : '0');
    }
    if (typeof body.show_status_ear === 'boolean') {
      state.db.setMeta('ui_show_status_ear', body.show_status_ear ? '1' : '0');
    }
  }
  sendJson(res, HTTP_OK, readTopologyPrefs(state));
}

async function handleTopologySettings(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState
): Promise<void> {
  if (method === 'GET') {
    sendJson(res, HTTP_OK, state.getSettingsPayload());
    return;
  }
  let raw: unknown;
  try {
    raw = await readRawJsonBody(req);
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Invalid JSON body'
    });
    return;
  }
  try {
    const patch = validateSettingsUpdatePatch(raw);
    const updated = state.applySettingsPatch(patch);
    sendJson(res, HTTP_OK, updated);
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Invalid settings payload'
    });
  }
}

async function dispatchTopologyNodeMutation(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  state: BridgeState
): Promise<boolean> {
  if (pathname === '/topology/node-state' && method === 'PUT') {
    await handleSetNodeState(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-alias' && method === 'PUT') {
    await handleSetNodeAlias(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-hypervisor' && method === 'PUT') {
    await handleSetNodeHypervisor(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-identity' && method === 'PUT') {
    await handleSetNodeIdentity(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-identity' && method === 'DELETE') {
    await handleDeleteNodeIdentity(req, res, state);
    return true;
  }
  if (pathname === '/topology/router-intruder-policy' && method === 'PUT') {
    await handleSetRouterIntruderPolicy(req, res, state);
    return true;
  }
  if (pathname === '/topology/icon-kind' && method === 'PUT') {
    await handleSetNodeIconKind(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-wol' && method === 'PUT') {
    await handleSetNodeWolEnabled(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-wol' && method === 'POST') {
    await handleSendNodeWol(req, res, state);
    return true;
  }
  if (pathname === '/topology/node' && method === 'DELETE') {
    await handleDeleteNode(req, res, state);
    return true;
  }
  return false;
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
    serveTopologyHtml(req, res, state);
    return;
  }
  if (pathname === '/topology/data' && method === 'GET') {
    sendCachedBuffer(
      req,
      res,
      { raw: state.topologyJson, gzip: state.topologyGzip, etag: state.topologyEtag },
      'application/json; charset=utf-8',
      'no-store'
    );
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
  if (pathname === '/topology/prefs' && (method === 'GET' || method === 'PUT')) {
    await handleTopologyPrefs(req, res, method, state);
    return;
  }
  if (pathname === '/topology/settings' && (method === 'GET' || method === 'PUT')) {
    await handleTopologySettings(req, res, method, state);
    return;
  }
  if (await dispatchTopologyNodeMutation(req, res, pathname, method, state)) {
    return;
  }
  if (pathname === '/topology/history' && method === 'GET') {
    const entry = getOrBuildHistoryEntry(
      state,
      clampHours(url, state.getEffectiveRuntimeSettings().retentionDays)
    );
    sendCachedBuffer(req, res, entry, 'application/json; charset=utf-8', 'no-store');
    return;
  }
  sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
}

async function readValidatedNodeBody(
  req: IncomingMessage,
  res: ServerResponse
): Promise<{ validId: string; body: Record<string, unknown> } | null> {
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid JSON body' });
    return null;
  }
  if (typeof body.id !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Expected { id: string, ... }' });
    return null;
  }
  try {
    return { validId: assertValidNodeId(body.id), body };
  } catch {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid node id' });
    return null;
  }
}

function sendNodeMutationResult(
  res: ServerResponse,
  run: () => { topology: unknown; etag: string }
): void {
  try {
    const result = run();
    sendJson(res, HTTP_OK, result, { ETag: result.etag });
  } catch (err) {
    if (err instanceof NodeMutationError) {
      sendJson(res, err.status, { detail: err.message });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Node not found';
    if (msg.includes('not found')) {
      sendJson(res, HTTP_NOT_FOUND, { detail: msg });
      return;
    }
    throw err;
  }
}

async function handleSetNodeState(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  if (typeof parsed.body.saved !== 'boolean' || !isAlertMode(parsed.body.alert_mode)) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: "Expected { id: string, saved: boolean, alert_mode: 'normal'|'critical'|'ignored' }"
    });
    return;
  }
  const saved = parsed.body.saved;
  const alertMode = parsed.body.alert_mode;
  sendNodeMutationResult(res, () => state.setNodeState(parsed.validId, saved, alertMode));
}

async function handleSetRouterIntruderPolicy(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  if (typeof parsed.body.detect_intruders !== 'boolean') {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, detect_intruders: boolean }'
    });
    return;
  }
  const detectIntruders = parsed.body.detect_intruders;
  sendNodeMutationResult(res, () =>
    state.setRouterDetectIntruders(parsed.validId, detectIntruders)
  );
}

async function handleSetNodeIconKind(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  const rawKind = parsed.body.icon_kind;
  if (rawKind !== null && !isDeviceKind(rawKind)) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, icon_kind: DeviceKind | null }'
    });
    return;
  }
  const iconKind = rawKind === null ? null : rawKind;
  sendNodeMutationResult(res, () => state.setNodeIconKind(parsed.validId, iconKind));
}

async function handleSetNodeAlias(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  const rawAlias = parsed.body.alias;
  if (rawAlias !== null && typeof rawAlias !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Expected { id: string, alias: string | null }' });
    return;
  }
  let normalizedAlias: string | null;
  try {
    normalizedAlias = normalizeNodeAlias(rawAlias);
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Invalid node alias'
    });
    return;
  }
  sendNodeMutationResult(res, () => state.setNodeAlias(parsed.validId, normalizedAlias));
}

async function handleSetNodeHypervisor(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  const rawHv = parsed.body.hypervisor_name;
  const rawNotes = parsed.body.notes;
  if (
    (rawHv !== null && rawHv !== undefined && typeof rawHv !== 'string') ||
    (rawNotes !== null && rawNotes !== undefined && typeof rawNotes !== 'string')
  ) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, hypervisor_name: string | null, notes?: string | null }'
    });
    return;
  }
  let hv: string | null;
  let notes: string | null;
  try {
    hv = normalizeNodeAlias(rawHv ?? null);
    if (rawNotes === undefined) {
      notes = state.nodeOverrides.get(parsed.validId)?.notes ?? null;
    } else {
      notes = normalizeNodeAlias(rawNotes);
    }
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Invalid hypervisor metadata'
    });
    return;
  }
  sendNodeMutationResult(res, () => state.setNodeHypervisor(parsed.validId, hv, notes));
}

function passesWolCsrfGates(req: IncomingMessage, res: ServerResponse): boolean {
  const secFetchSite = req.headers['sec-fetch-site'];
  const rawSite = Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite;
  if (rawSite?.toLowerCase() === 'cross-site') {
    sendJson(res, HTTP_FORBIDDEN, { detail: 'Cross-site request forbidden' });
    return false;
  }
  const ct = req.headers['content-type'];
  const rawCt = Array.isArray(ct) ? ct[0] : ct;
  const mediaType = rawCt?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    sendJson(res, HTTP_UNSUPPORTED_MEDIA_TYPE, {
      detail: 'Expected Content-Type: application/json'
    });
    return false;
  }
  return true;
}

function sendWolError(res: ServerResponse, err: unknown): void {
  if (err instanceof WolMutationError) {
    const headers: OutgoingHttpHeaders | undefined =
      err.retryAfterSec !== undefined ? { 'Retry-After': String(err.retryAfterSec) } : undefined;
    sendJson(res, err.status, { detail: err.message }, headers);
    return;
  }
  throw err;
}

async function handleSetNodeWolEnabled(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  if (!passesWolCsrfGates(req, res)) return;
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  if (typeof parsed.body.wol_enabled !== 'boolean') {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, wol_enabled: boolean }'
    });
    return;
  }
  const wolEnabled = parsed.body.wol_enabled;
  try {
    const result = state.setNodeWolEnabled(parsed.validId, wolEnabled);
    sendJson(res, HTTP_OK, result, { ETag: result.etag });
  } catch (err) {
    sendWolError(res, err);
  }
}

async function handleSendNodeWol(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  if (!passesWolCsrfGates(req, res)) return;
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  try {
    const result = await state.sendNodeWol(parsed.validId);
    sendJson(res, HTTP_OK, result);
  } catch (err) {
    sendWolError(res, err);
  }
}

async function handleDeleteNode(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  sendNodeMutationResult(res, () => state.deleteNode(parsed.validId));
}

async function handleNodeIdentityMutation(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState,
  action: 'link' | 'unlink'
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  if (typeof parsed.body.mac !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Expected { id: string, mac: string }' });
    return;
  }
  const mac = parsed.body.mac;
  sendNodeMutationResult(res, () =>
    action === 'link'
      ? state.linkNodeIdentity(parsed.validId, mac)
      : state.unlinkNodeIdentity(parsed.validId, mac)
  );
}

async function handleSetNodeIdentity(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  await handleNodeIdentityMutation(req, res, state, 'link');
}

async function handleDeleteNodeIdentity(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  await handleNodeIdentityMutation(req, res, state, 'unlink');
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

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
  if (pathname.startsWith('/topology')) {
    const ancestors = sanitizeFrameAncestors(settings.frameAncestors);
    const frameDirective = ancestors
      ? `frame-ancestors 'self' ${ancestors}`
      : "frame-ancestors 'self'";
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'; ${frameDirective}`
    );
    if (
      (method === 'POST' || method === 'PUT' || method === 'DELETE') &&
      !isOriginAllowed(req, settings)
    ) {
      sendJson(res, HTTP_FORBIDDEN, { detail: 'Forbidden origin' });
      return;
    }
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
  if (pathname.startsWith('/assets/') && method === 'GET' && serveStaticAsset(req, pathname, res)) {
    return;
  }
  sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
}

export function createAppServer(settings: Settings, state: BridgeState): Server {
  return createServer((req, res) => {
    void dispatchRequest(req, res, settings, state).catch((err: unknown) => {
      console.error('[http] Unhandled request error:', err);
      if (!res.headersSent) {
        sendJson(res, HTTP_INTERNAL_ERROR, { detail: 'Internal error' });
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
