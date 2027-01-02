/**
 * Native Node.js HTTP server exposing SNMP Bridge endpoints and dist/ui assets.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync, unlink } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse
} from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { type AuthRole, MAX_AUTH_PASSWORD_LEN, MAX_AUTH_USERNAME_LEN } from '../shared/auth.ts';
import { isNodeNamePreference } from '../shared/nodeDisplayName.ts';
import { validateSettingsUpdatePatch } from '../shared/thresholds.ts';
import { isAlertMode } from '../shared/types.ts';
import { handleActivityRoute } from './activityRoutes.ts';
import { AuthService, type ResolvedSession } from './auth.ts';
import { isIpAllowed, loadSettings, type Settings } from './config.ts';
import { CredentialVault } from './credentialVault.ts';
import { assertValidNodeId, LocationMutationError, MetricsDB, normalizeNodeText } from './db.ts';
import { handleDeviceProfileRoute } from './deviceProfileRoutes.ts';
import { recordServerError } from './errorLogDb.ts';
import { handleErrorLogRoute } from './errorLogRoutes.ts';
import {
  createInlineHistoryExecutor,
  type HistoryExecutor,
  HistoryExecutorError,
  WorkerHistoryExecutor
} from './historyExecutor.ts';
import { BridgeState, NodeMutationError, WolMutationError } from './poller.ts';
import { handleSecurityAnomalyLogRoute } from './securityAnomalyLogRoutes.ts';
import { handleSensorEventsPost, handleTopologySensorsGet } from './sensorRoutes.ts';
import { SnmpClient } from './snmpClient.ts';
import { handleTelegramRoute } from './telegramRoutes.ts';
import { handleTelegramSendLogRoute } from './telegramSendLogRoutes.ts';
import { handleTopologyMoveLogRoute } from './topologyMoveLogRoutes.ts';
import { TplinkClient } from './tplinkClient.ts';
import { handleUserRoute } from './userRoutes.ts';
import { handleVaultRoute } from './vaultRoutes.ts';
import { materializeSettingsFromVault } from './vaultRuntime.ts';

const gzipAsync = promisify(gzip);

const MAX_BODY_BYTES = 65_536;
const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NOT_MODIFIED = 304;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_CONFLICT = 409;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_INTERNAL_ERROR = 500;
const HTTP_SERVICE_UNAVAILABLE = 503;
const DEFAULT_HISTORY_HOURS = 24;
const HOURS_PER_DAY = 24;
const GZIP_LEVEL = 6;
const HASHED_ASSET_RE = /-[A-Za-z0-9_-]{8,}\.(?:js|css)$/;
const ETAG_HEX_LEN = 16;

interface CachedBufferEntry {
  readonly raw: Buffer;
  readonly gzip: Buffer | null;
  readonly etag: string;
}

interface StaticCacheEntry extends CachedBufferEntry {
  readonly mime: string;
  readonly mtimeMs: number;
  readonly immutable: boolean;
}

interface CachedHtmlTemplate {
  readonly template: string;
  readonly mtimeMs: number;
  readonly cssPath: string | null;
  readonly cssMtimeMs: number;
  readonly key: string;
}

const STYLESHEET_LINK_RE =
  /<link\s+(?=[^>]*\brel="stylesheet")(?=[^>]*\bhref="(\/assets\/[A-Za-z0-9._-]+\.css)")[^>]*>/i;

const staticAssetCache = new Map<string, StaticCacheEntry>();
const staticAssetInFlight = new Map<string, Promise<StaticCacheEntry>>();
let cachedHtml: CachedHtmlTemplate | null = null;
let htmlInFlight: Promise<CachedHtmlTemplate> | null = null;
let dbBackupInFlight = false;

function formatBackupStamp(): string {
  const dt = Temporal.Now.zonedDateTimeISO('UTC');
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${String(dt.year)}${pad(dt.month)}${pad(dt.day)}` +
    `-${pad(dt.hour)}${pad(dt.minute)}${pad(dt.second)}`
  );
}

function handleDbBackupRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  state: BridgeState,
  resolvedUser: { readonly username: string; readonly role: AuthRole } | null
): boolean {
  if (pathname !== '/topology/admin/db-backup' || method !== 'POST') return false;
  if (!resolvedUser || resolvedUser.role !== 'admin') {
    sendJson(res, HTTP_FORBIDDEN, { detail: 'Admin role required' });
    return true;
  }
  if (!passesJsonCsrfGates(req, res)) return true;
  if (dbBackupInFlight) {
    sendJson(res, HTTP_CONFLICT, { detail: 'A database backup is already in progress.' });
    return true;
  }
  dbBackupInFlight = true;
  const stamp = formatBackupStamp();
  const downloadName = `snmp-bridge-backup-${stamp}.db`;
  const tmpPath = join(
    dirname(state.db.dbPath),
    '.tmp',
    `snmp-bridge-backup-${stamp}-${randomUUID()}.db`
  );
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    dbBackupInFlight = false;
    unlink(tmpPath, (unlinkErr) => {
      if (unlinkErr && unlinkErr.code !== 'ENOENT') {
        recordServerError(state.db.getConnection(), 'db-backup-cleanup', unlinkErr);
      }
    });
  };
  try {
    state.db.createBackupSnapshot(tmpPath);
    const { size } = statSync(tmpPath);
    res.writeHead(HTTP_OK, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${downloadName}"`,
      'content-length': size,
      'cache-control': 'no-store'
    });
    const stream = createReadStream(tmpPath);
    stream.on('error', (streamErr) => {
      recordServerError(state.db.getConnection(), 'db-backup-stream', streamErr);
      cleanup();
      if (!res.headersSent) {
        sendJson(res, HTTP_INTERNAL_ERROR, { detail: 'Error reading backup snapshot' });
      } else {
        res.destroy();
      }
    });
    res.on('close', cleanup);
    stream.on('end', cleanup);
    stream.pipe(res);
  } catch (err) {
    cleanup();
    recordServerError(state.db.getConnection(), 'db-backup', err);
    if (!res.headersSent) {
      sendJson(res, HTTP_INTERNAL_ERROR, { detail: 'Failed to create database backup' });
    }
  }
  return true;
}

export interface AppServerDeps {
  readonly auth?: AuthService;
  readonly historyExecutor?: HistoryExecutor;
  readonly vault?: CredentialVault;
}

function withRenewedCookie(
  auth: AuthService,
  req: IncomingMessage,
  resolved: ResolvedSession | null,
  extraHeaders: OutgoingHttpHeaders = {}
): OutgoingHttpHeaders {
  if (!resolved?.shouldRenewCookie) return extraHeaders;
  return {
    ...extraHeaders,
    'Set-Cookie': auth.buildSessionCookie(resolved.rawToken, req)
  };
}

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
  cacheControl: string,
  extraHeaders: OutgoingHttpHeaders = {}
): void {
  if (matchesIfNoneMatch(req.headers['if-none-match'], entry.etag)) {
    res.writeHead(HTTP_NOT_MODIFIED, {
      ETag: entry.etag,
      Vary: 'Accept-Encoding',
      'cache-control': cacheControl,
      ...extraHeaders
    });
    res.end();
    return;
  }
  const useGzip = entry.gzip !== null && acceptsGzip(req);
  const body = useGzip ? entry.gzip : entry.raw;
  res.writeHead(HTTP_OK, {
    'content-type': contentType,
    'cache-control': cacheControl,
    ETag: entry.etag,
    Vary: 'Accept-Encoding',
    ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
    'content-length': body.byteLength,
    ...extraHeaders
  });
  res.end(body);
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

async function readRawJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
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

async function serveStaticAsset(
  req: IncomingMessage,
  reqPath: string,
  res: ServerResponse
): Promise<boolean> {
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
    let pending = staticAssetInFlight.get(full);
    if (!pending) {
      pending = (async () => {
        const raw = await readFile(full);
        const compressed = await gzipAsync(raw, { level: GZIP_LEVEL });
        const entry: StaticCacheEntry = {
          raw,
          gzip: compressed,
          etag: `"${createHash('sha256').update(raw).digest('hex').slice(0, ETAG_HEX_LEN)}"`,
          mime: MIME_BY_EXT.get(ext) ?? 'application/octet-stream',
          mtimeMs: st.mtimeMs,
          immutable: HASHED_ASSET_RE.test(rel)
        };
        staticAssetCache.set(full, entry);
        return entry;
      })().finally(() => {
        staticAssetInFlight.delete(full);
      });
      staticAssetInFlight.set(full, pending);
    }
    cached = await pending;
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
  ['/api/printers', (state) => state.getPrintersPayload()],
  ['/api/topology', (state) => state.getTopologyPayload()]
]);

async function serveHistoryResponse(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState,
  historyExecutor: HistoryExecutor,
  url: URL,
  extraHeaders: OutgoingHttpHeaders = {}
): Promise<void> {
  try {
    const hours = clampHours(url, state.getEffectiveRuntimeSettings().retentionDays);
    const entry = await historyExecutor.getOrBuild(
      state.historyVersion,
      state.buildHistorySnapshotInput(hours)
    );
    sendCachedBuffer(req, res, entry, 'application/json; charset=utf-8', 'no-store', extraHeaders);
  } catch (err) {
    const status = err instanceof HistoryExecutorError ? err.status : HTTP_SERVICE_UNAVAILABLE;
    sendJson(
      res,
      status,
      { detail: err instanceof Error ? err.message : 'History service unavailable' },
      extraHeaders
    );
  }
}

async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  settings: Settings,
  state: BridgeState,
  historyExecutor: HistoryExecutor
): Promise<void> {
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
      {
        raw: state.topologyJson,
        gzip: state.topologyGzipEtag === state.topologyEtag ? state.topologyGzip : null,
        etag: state.topologyEtag
      },
      'application/json; charset=utf-8',
      'no-store'
    );
    return;
  }
  if (url.pathname === '/api/history') {
    await serveHistoryResponse(req, res, state, historyExecutor, url);
    return;
  }
  const handler = API_GET_ROUTES.get(url.pathname);
  if (!handler) {
    sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
    return;
  }
  sendJson(res, HTTP_OK, handler(state, url, settings));
}

async function inlineLinkedStylesheet(
  html: string
): Promise<{ html: string; cssPath: string | null; cssMtimeMs: number }> {
  const match = STYLESHEET_LINK_RE.exec(html);
  const href = match?.[1];
  if (!match || !href) return { html, cssPath: null, cssMtimeMs: 0 };
  const rel = href.replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\\')) {
    return { html, cssPath: null, cssMtimeMs: 0 };
  }
  const cssPath = resolve(DIST_UI_DIR, rel);
  if (cssPath !== DIST_UI_DIR && !cssPath.startsWith(DIST_UI_DIR + sep)) {
    return { html, cssPath: null, cssMtimeMs: 0 };
  }
  const cssStat = statSync(cssPath, { throwIfNoEntry: false });
  if (!cssStat?.isFile()) return { html, cssPath: null, cssMtimeMs: 0 };
  const css = await readFile(cssPath, 'utf8');
  const safeCss = css.replaceAll(/<\/style/gi, '<\\/style');
  return {
    html: html.replace(match[0], `<style>${safeCss}</style>`),
    cssPath,
    cssMtimeMs: cssStat.mtimeMs
  };
}

async function serveTopologyHtml(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState,
  auth: AuthService
): Promise<void> {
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
  const currentCssMtimeMs = cachedHtml?.cssPath
    ? (statSync(cachedHtml.cssPath, { throwIfNoEntry: false })?.mtimeMs ?? 0)
    : 0;
  if (
    !cachedHtml ||
    cachedHtml.mtimeMs !== st.mtimeMs ||
    cachedHtml.cssMtimeMs !== currentCssMtimeMs ||
    cachedHtml.key !== key
  ) {
    htmlInFlight ??= (async () => {
      const rawTemplate = await readFile(indexPath, 'utf8');
      const substituted = rawTemplate
        .replaceAll('__REFRESH_SECONDS__', String(eff.topologyUiRefresh))
        .replaceAll('__SITE_NAME__', escapeHtmlAttr(eff.siteName));
      const inlined = await inlineLinkedStylesheet(substituted);
      const entry: CachedHtmlTemplate = {
        template: inlined.html,
        mtimeMs: st.mtimeMs,
        cssPath: inlined.cssPath,
        cssMtimeMs: inlined.cssMtimeMs,
        key
      };
      cachedHtml = entry;
      return entry;
    })().finally(() => {
      htmlInFlight = null;
    });
    cachedHtml = await htmlInFlight;
  }
  const resolved = auth.resolveSession(req.headers.cookie);
  const sessionPayload = auth.toSessionPayload(resolved);
  const sessionAttr = escapeHtmlAttr(JSON.stringify(sessionPayload));
  const personalized = cachedHtml.template.replace(
    '<div id="app"',
    `<div id="app" data-auth-session="${sessionAttr}"`
  );
  const raw = Buffer.from(personalized, 'utf8');
  const useGzip = acceptsGzip(req);
  const body = useGzip ? await gzipAsync(raw, { level: GZIP_LEVEL }) : raw;
  res.writeHead(HTTP_OK, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private, no-cache',
    Vary: 'Accept-Encoding, Cookie',
    ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
    'content-length': body.byteLength,
    ...withRenewedCookie(auth, req, resolved)
  });
  res.end(body);
}

async function handleTopologySettings(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  extraHeaders: OutgoingHttpHeaders = {}
): Promise<void> {
  if (method === 'GET') {
    sendJson(res, HTTP_OK, state.getSettingsPayload(), extraHeaders);
    return;
  }
  let raw: unknown;
  try {
    raw = await readRawJsonBody(req);
  } catch (err) {
    sendJson(
      res,
      HTTP_BAD_REQUEST,
      { detail: err instanceof Error ? err.message : 'Invalid JSON body' },
      extraHeaders
    );
    return;
  }
  try {
    const patch = validateSettingsUpdatePatch(raw);
    const updated = state.applySettingsPatch(patch);
    sendJson(res, HTTP_OK, updated, extraHeaders);
  } catch (err) {
    sendJson(
      res,
      HTTP_BAD_REQUEST,
      { detail: err instanceof Error ? err.message : 'Invalid settings payload' },
      extraHeaders
    );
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
  if (pathname === '/topology/node-custom-name' && method === 'PUT') {
    await handleSetNodeCustomName(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-name-source' && method === 'PUT') {
    await handleSetNodeNameSource(req, res, state);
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
  if (pathname === '/topology/node/approve-description' && method === 'POST') {
    await handleApproveNodeDescription(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-wol' && method === 'PUT') {
    await handleSetNodeWolEnabled(req, res, state);
    return true;
  }
  if (pathname === '/topology/node-ignore-label-drift' && method === 'PUT') {
    await handleSetNodeIgnoreLabelDrift(req, res, state);
    return true;
  }
  if (await dispatchLocationRoute(req, res, pathname, method, state)) {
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

async function handleAuthRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  auth: AuthService,
  remoteIp: string
): Promise<boolean> {
  if (pathname === '/topology/auth/session' && method === 'GET') {
    const resolved = auth.resolveSession(req.headers.cookie);
    sendJson(res, HTTP_OK, auth.toSessionPayload(resolved), withRenewedCookie(auth, req, resolved));
    return true;
  }
  if (pathname === '/topology/auth/login' && method === 'POST') {
    if (!passesJsonCsrfGates(req, res)) return true;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid JSON body' });
      return true;
    }
    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (
      username.trim().length === 0 ||
      username.length > MAX_AUTH_USERNAME_LEN ||
      password.length === 0 ||
      password.length > MAX_AUTH_PASSWORD_LEN
    ) {
      sendJson(res, HTTP_BAD_REQUEST, {
        detail: 'Expected { username: string, password: string }'
      });
      return true;
    }
    const result = await auth.authenticate(username, password, remoteIp);
    if (result.status !== 'ok') {
      if (result.status === 'rate_limited') {
        sendJson(
          res,
          HTTP_TOO_MANY_REQUESTS,
          { detail: 'Demasiados intentos fallidos', retry_after_sec: result.retryAfterSec },
          { 'Retry-After': String(result.retryAfterSec) }
        );
        return true;
      }
      sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Usuario o contraseña incorrectos' });
      return true;
    }
    sendJson(
      res,
      HTTP_OK,
      auth.toSessionPayload({
        session: result.session,
        rawToken: result.rawToken,
        tokenHash: createHash('sha256').update(result.rawToken, 'utf8').digest('hex'),
        shouldRenewCookie: false
      }),
      { 'Set-Cookie': auth.buildSessionCookie(result.rawToken, req) }
    );
    return true;
  }
  if (pathname === '/topology/auth/logout' && method === 'POST') {
    if (!passesJsonCsrfGates(req, res)) return true;
    auth.logout(req.headers.cookie);
    sendJson(res, HTTP_OK, auth.toSessionPayload(null), {
      'Set-Cookie': auth.buildClearCookie(req)
    });
    return true;
  }
  return false;
}

async function dispatchAdminAndAccountRoutes(opts: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly method: string;
  readonly state: BridgeState;
  readonly auth: AuthService;
  readonly resolvedUser: { readonly username: string; readonly role: 'admin' | 'viewer' } | null;
  readonly jsonRouteCtx: Parameters<typeof handleErrorLogRoute>[6];
}): Promise<boolean> {
  const { req, res, url, method, state, auth, resolvedUser, jsonRouteCtx } = opts;
  if (await handleErrorLogRoute(req, res, url, method, state, resolvedUser, jsonRouteCtx)) {
    return true;
  }
  if (await handleTopologyMoveLogRoute(req, res, url, method, state, resolvedUser, jsonRouteCtx)) {
    return true;
  }
  if (
    await handleSecurityAnomalyLogRoute(req, res, url, method, state, resolvedUser, jsonRouteCtx)
  ) {
    return true;
  }
  if (handleActivityRoute(res, url, method, state, jsonRouteCtx)) {
    return true;
  }
  if (await handleTelegramSendLogRoute(req, res, url, method, state, resolvedUser, jsonRouteCtx)) {
    return true;
  }
  if (handleDbBackupRoute(req, res, url.pathname, method, state, resolvedUser)) {
    return true;
  }
  if (
    await handleTelegramRoute(req, res, url.pathname, method, state, resolvedUser, jsonRouteCtx)
  ) {
    return true;
  }
  return handleUserRoute(req, res, url.pathname, method, state, auth, resolvedUser, jsonRouteCtx);
}

function buildJsonRouteCtx(): Parameters<typeof dispatchAdminAndAccountRoutes>[0]['jsonRouteCtx'] {
  return {
    sendJson,
    readRawJsonBody: async (r: IncomingMessage, maxBytes?: number) => {
      try {
        return { status: HTTP_OK, body: await readRawJsonBody(r, maxBytes) };
      } catch (err: unknown) {
        if (err instanceof Error && err.message === 'Request body too large') {
          return { status: HTTP_PAYLOAD_TOO_LARGE, body: null };
        }
        return { status: HTTP_BAD_REQUEST, body: null };
      }
    },
    passesJsonCsrfGates
  };
}

async function dispatchVaultRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  resolved: ReturnType<AuthService['resolveSession']>,
  settings: Settings,
  state: BridgeState,
  auth: AuthService,
  vault: CredentialVault,
  jsonRouteCtx: Parameters<typeof dispatchAdminAndAccountRoutes>[0]['jsonRouteCtx']
): Promise<boolean> {
  return handleVaultRoute(req, res, url, req.socket.remoteAddress ?? '', resolved, {
    auth,
    db: state.db,
    vault,
    jsonCtx: jsonRouteCtx,
    getLanCidrs: () => state.s.lanCidrs.map((c) => c.raw),
    reloadAfterMutation: async (scope) => {
      const next = materializeSettingsFromVault(settings, vault, state.db.getSensorDhcpAllowlist());
      state.reloadVaultSettings(next, scope);
    }
  });
}

async function handleTopologyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  settings: Settings,
  state: BridgeState,
  auth: AuthService,
  historyExecutor: HistoryExecutor,
  vault?: CredentialVault
): Promise<void> {
  const remoteIp = req.socket.remoteAddress ?? '';
  if (!isIpAllowed(remoteIp, settings.allowedCidrs)) {
    sendJson(res, HTTP_FORBIDDEN, { detail: 'Forbidden' });
    return;
  }
  const { pathname } = url;
  if (pathname === '/topology' && method === 'GET') {
    await serveTopologyHtml(req, res, state, auth);
    return;
  }
  if (await handleAuthRoute(req, res, pathname, method, auth, remoteIp)) {
    return;
  }
  const resolved = auth.resolveSession(req.headers.cookie);
  const role = resolved?.session.role ?? (auth.publicViewerEnabled ? 'viewer' : null);
  if (role === null) {
    sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Authentication required' });
    return;
  }
  if (resolved?.shouldRenewCookie) {
    res.setHeader('Set-Cookie', auth.buildSessionCookie(resolved.rawToken, req));
  }
  const jsonRouteCtx = buildJsonRouteCtx();
  const resolvedUser = resolved
    ? { username: resolved.session.username, role: resolved.session.role }
    : null;
  if (
    await handleDeviceProfileRoute(req, res, url, resolved, {
      db: state.db,
      jsonCtx: jsonRouteCtx,
      getLanCidrs: () => state.s.lanCidrs.map((c) => c.raw),
      afterMutation: async (reloadVault) => {
        state.reloadPersistedState();
        if (reloadVault && vault) {
          const next = materializeSettingsFromVault(
            settings,
            vault,
            state.db.getSensorDhcpAllowlist()
          );
          state.reloadVaultSettings(next, 'all');
        }
        state.rebuildTopology();
      }
    })
  ) {
    return;
  }
  if (
    vault &&
    (await dispatchVaultRequest(
      req,
      res,
      url,
      resolved,
      settings,
      state,
      auth,
      vault,
      jsonRouteCtx
    ))
  ) {
    return;
  }
  if (
    await dispatchAdminAndAccountRoutes({
      req,
      res,
      url,
      method,
      state,
      auth,
      resolvedUser,
      jsonRouteCtx
    })
  ) {
    return;
  }
  const isMutating = method === 'POST' || method === 'PUT' || method === 'DELETE';
  if (isMutating && role !== 'admin') {
    sendJson(res, HTTP_FORBIDDEN, { detail: 'Admin role required' });
    return;
  }
  if (await dispatchTopologyDataRoutes(req, res, url, pathname, method, state, historyExecutor)) {
    return;
  }
  sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
}

async function dispatchTopologyDataRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  state: BridgeState,
  historyExecutor: HistoryExecutor
): Promise<boolean> {
  if (pathname === '/topology/data' && method === 'GET') {
    sendCachedBuffer(
      req,
      res,
      {
        raw: state.topologyJson,
        gzip: state.topologyGzipEtag === state.topologyEtag ? state.topologyGzip : null,
        etag: state.topologyEtag
      },
      'application/json; charset=utf-8',
      'no-store'
    );
    return true;
  }
  if (pathname === '/topology/refresh' && method === 'POST') {
    const result = await state.forceRefresh();
    sendJson(
      res,
      HTTP_OK,
      { ...result, topology: state.getTopologyPayload() },
      { ETag: state.topologyEtag }
    );
    return true;
  }
  if (dispatchTopologyReadRoute(res, pathname, method, state)) {
    return true;
  }
  if (pathname === '/topology/settings' && (method === 'GET' || method === 'PUT')) {
    if (method === 'PUT' && !passesJsonCsrfGates(req, res)) return true;
    await handleTopologySettings(req, res, method, state);
    return true;
  }
  if (await dispatchTopologyNodeMutation(req, res, pathname, method, state)) {
    return true;
  }
  if (pathname === '/topology/history' && method === 'GET') {
    await serveHistoryResponse(req, res, state, historyExecutor, url);
    return true;
  }
  return false;
}

function dispatchTopologyReadRoute(
  res: ServerResponse,
  pathname: string,
  method: string,
  state: BridgeState
): boolean {
  if (pathname === '/topology/locations' && method === 'GET') {
    sendJson(res, HTTP_OK, { locations: state.listLocations() });
    return true;
  }
  if (pathname === '/topology/sensors' && method === 'GET') {
    handleTopologySensorsGet(res, state, sendJson);
    return true;
  }
  return false;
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

async function handleSetNodeIgnoreLabelDrift(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  if (typeof parsed.body.ignore_label_drift !== 'boolean') {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, ignore_label_drift: boolean }'
    });
    return;
  }
  const ignoreLabelDrift = parsed.body.ignore_label_drift;
  sendNodeMutationResult(res, () =>
    state.setNodeIgnoreLabelDrift(parsed.validId, ignoreLabelDrift)
  );
}

function sendLocationMutationError(res: ServerResponse, err: unknown): void {
  if (err instanceof LocationMutationError) {
    const status =
      err.code === 'conflict'
        ? HTTP_CONFLICT
        : err.code === 'not_found'
          ? HTTP_NOT_FOUND
          : HTTP_BAD_REQUEST;
    sendJson(res, status, { detail: err.message });
    return;
  }
  if (err instanceof NodeMutationError) {
    sendJson(res, err.status, { detail: err.message });
    return;
  }
  throw err;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

async function dispatchLocationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  state: BridgeState
): Promise<boolean> {
  if (pathname === '/topology/node-location' && method === 'PUT') {
    await handleSetNodeLocation(req, res, state);
    return true;
  }
  if (pathname === '/topology/admin/locations' && method === 'POST') {
    await handleCreateLocation(req, res, state);
    return true;
  }
  if (pathname === '/topology/admin/locations' && method === 'PUT') {
    await handleUpdateLocation(req, res, state);
    return true;
  }
  if (pathname === '/topology/admin/locations/reorder' && method === 'PUT') {
    await handleReorderLocations(req, res, state);
    return true;
  }
  if (pathname === '/topology/admin/locations' && method === 'DELETE') {
    await handleDeleteLocation(req, res, state);
    return true;
  }
  return false;
}

async function readLocationJsonBody(
  req: IncomingMessage,
  res: ServerResponse
): Promise<Record<string, unknown> | null> {
  if (!passesJsonCsrfGates(req, res)) return null;
  try {
    return await readJsonBody(req);
  } catch {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid JSON body' });
    return null;
  }
}

function parseOptionalParentId(res: ServerResponse, rawParent: unknown): number | null | undefined {
  if (rawParent === undefined) return null;
  if (rawParent === null || isPositiveInt(rawParent)) return rawParent;
  sendJson(res, HTTP_BAD_REQUEST, { detail: 'parent_id must be a positive integer or null' });
  return undefined;
}

async function handleCreateLocation(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const body = await readLocationJsonBody(req, res);
  if (!body) return;
  if (typeof body.name !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { name: string, parent_id?: number | null }'
    });
    return;
  }
  const parentId = parseOptionalParentId(res, body.parent_id);
  if (parentId === undefined) return;
  try {
    const result = state.createLocation(body.name, parentId);
    sendJson(res, HTTP_CREATED, result);
  } catch (err) {
    sendLocationMutationError(res, err);
  }
}

async function handleReorderLocations(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const body = await readLocationJsonBody(req, res);
  if (!body) return;
  const rawParent = body.parent_id;
  if (rawParent !== null && !isPositiveInt(rawParent)) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected parent_id to be a positive integer or null'
    });
    return;
  }
  const rawIds = body.ordered_ids;
  if (!Array.isArray(rawIds) || rawIds.length === 0 || !rawIds.every(isPositiveInt)) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected ordered_ids to be a non-empty array of positive integers'
    });
    return;
  }
  try {
    const locations = state.reorderLocations(rawParent, rawIds);
    sendJson(res, HTTP_OK, { locations });
  } catch (err) {
    sendLocationMutationError(res, err);
  }
}

async function readLocationIdBody(
  req: IncomingMessage,
  res: ServerResponse,
  expectedMsg: string
): Promise<{ readonly id: number; readonly body: Record<string, unknown> } | null> {
  const body = await readLocationJsonBody(req, res);
  if (!body) return null;
  if (!isPositiveInt(body.id)) {
    sendJson(res, HTTP_BAD_REQUEST, { detail: expectedMsg });
    return null;
  }
  return { id: body.id, body };
}

async function handleUpdateLocation(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readLocationIdBody(
    req,
    res,
    'Expected { id: positive integer, name?, parent_id? }'
  );
  if (!parsed) return;
  const { id, body } = parsed;
  if (body.name !== undefined && typeof body.name !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, { detail: 'name must be a string' });
    return;
  }
  const patch: { name?: string; parent_id?: number | null } = {};
  if (typeof body.name === 'string') patch.name = body.name;
  if (body.parent_id !== undefined) {
    const nextParent = parseOptionalParentId(res, body.parent_id);
    if (nextParent === undefined) return;
    patch.parent_id = nextParent;
  }
  try {
    const result = state.updateLocation(id, patch);
    sendJson(res, HTTP_OK, result);
  } catch (err) {
    sendLocationMutationError(res, err);
  }
}

async function handleDeleteLocation(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readLocationIdBody(req, res, 'Expected { id: positive integer }');
  if (!parsed) return;
  try {
    const result = state.deleteLocation(parsed.id);
    sendJson(res, HTTP_OK, result);
  } catch (err) {
    sendLocationMutationError(res, err);
  }
}

async function handleSetNodeLocation(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  if (!passesJsonCsrfGates(req, res)) return;
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  const rawLocId = parsed.body.location_id;
  if (rawLocId !== null && !isPositiveInt(rawLocId)) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, location_id: positive integer | null }'
    });
    return;
  }
  try {
    const result = state.setNodeLocation(parsed.validId, rawLocId);
    sendJson(
      res,
      HTTP_OK,
      { id: result.id, location_id: result.location_id },
      { ETag: result.etag }
    );
  } catch (err) {
    sendLocationMutationError(res, err);
  }
}

async function handleApproveNodeDescription(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  sendNodeMutationResult(res, () => state.approveNodeHostDescription(parsed.validId));
}

async function handleSetNodeCustomName(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  const rawCustomName = parsed.body.custom_name;
  if (rawCustomName !== null && typeof rawCustomName !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Expected { id: string, custom_name: string | null }'
    });
    return;
  }
  let normalizedCustomName: string | null;
  try {
    normalizedCustomName = normalizeNodeText(rawCustomName);
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Invalid node custom name'
    });
    return;
  }
  sendNodeMutationResult(res, () => state.setNodeCustomName(parsed.validId, normalizedCustomName));
}

async function handleSetNodeNameSource(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState
): Promise<void> {
  if (!passesJsonCsrfGates(req, res)) return;
  const parsed = await readValidatedNodeBody(req, res);
  if (!parsed) return;
  const rawNameSource = parsed.body.name_source;
  if (!isNodeNamePreference(rawNameSource)) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: "Expected { id: string, name_source: 'auto' | 'custom' | 'router' | 'host' }"
    });
    return;
  }
  sendNodeMutationResult(res, () => state.setNodeNameSource(parsed.validId, rawNameSource));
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
    hv = normalizeNodeText(rawHv ?? null);
    if (rawNotes === undefined) {
      notes = state.nodeOverrides.get(parsed.validId)?.notes ?? null;
    } else {
      notes = normalizeNodeText(rawNotes);
    }
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Invalid hypervisor metadata'
    });
    return;
  }
  sendNodeMutationResult(res, () => state.setNodeHypervisor(parsed.validId, hv, notes));
}

function passesJsonCsrfGates(req: IncomingMessage, res: ServerResponse): boolean {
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
  if (!passesJsonCsrfGates(req, res)) return;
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
  if (!passesJsonCsrfGates(req, res)) return;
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
  state: BridgeState,
  auth: AuthService,
  historyExecutor: HistoryExecutor,
  vault?: CredentialVault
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
  if (pathname === '/api/sensor/events' && method === 'POST') {
    await handleSensorEventsPost(
      req,
      res,
      state.s,
      state,
      readRawJsonBody,
      sendJson,
      vault ? (sensorId, token) => vault.verifySensorTokenHash(sensorId, token) : undefined
    );
    return;
  }
  if (pathname.startsWith('/api/')) {
    await handleApiRequest(req, res, url, method, settings, state, historyExecutor);
    return;
  }
  if (pathname.startsWith('/topology')) {
    await handleTopologyRequest(
      req,
      res,
      url,
      method,
      settings,
      state,
      auth,
      historyExecutor,
      vault
    );
    return;
  }
  if (
    pathname.startsWith('/assets/') &&
    method === 'GET' &&
    (await serveStaticAsset(req, pathname, res))
  ) {
    return;
  }
  sendJson(res, HTTP_NOT_FOUND, { detail: 'Not Found' });
}

export function createAppServer(
  settings: Settings,
  state: BridgeState,
  deps?: AppServerDeps
): Server {
  const auth = deps?.auth ?? new AuthService(settings, state.db);
  state.setAuthAccountHooks(
    () => auth.listActiveAccountContacts(),
    (usernameLower, chatId) => auth.isDeliveryAuthorized(usernameLower, chatId)
  );
  const historyExecutor = deps?.historyExecutor ?? createInlineHistoryExecutor(state.db);
  const vault = deps?.vault;
  return createServer((req, res) => {
    void dispatchRequest(req, res, settings, state, auth, historyExecutor, vault).catch(
      (err: unknown) => {
        console.error('[http] Unhandled request error:', err);
        const loggedId = recordServerError(state.db.getConnection(), 'http', err, {
          method: req.method ?? 'UNKNOWN',
          url: req.url ?? '/'
        });
        if (!res.headersSent) {
          sendJson(
            res,
            HTTP_INTERNAL_ERROR,
            { detail: 'Internal error' },
            loggedId !== null ? { 'X-Error-Logged': '1' } : undefined
          );
        }
      }
    );
  });
}

export async function startServer(): Promise<void> {
  const baseSettings = loadSettings();
  const db = new MetricsDB(baseSettings.dbPath, baseSettings.retentionDays);
  db.open();
  const vault = new CredentialVault(
    db.getConnection(),
    baseSettings.vaultMasterKey,
    baseSettings.vaultMasterKeyPrevious
  );
  vault.rewrapAllIfNeeded('system', 'local');
  const settings = materializeSettingsFromVault(baseSettings, vault, db.getSensorDhcpAllowlist());
  const snmp = new SnmpClient(settings);
  const tplink = new TplinkClient(settings);
  const state = new BridgeState(settings, db, snmp, tplink);

  const auth = new AuthService(settings, db);
  state.setAuthAccountHooks(
    () => auth.listActiveAccountContacts(),
    (usernameLower, chatId) => auth.isDeliveryAuthorized(usernameLower, chatId)
  );
  const historyExecutor = new WorkerHistoryExecutor(settings.dbPath);
  snmp.setup();
  state.start();

  const server = createAppServer(baseSettings, state, { auth, historyExecutor, vault });
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    state.stop();
    await state.waitForTelegramStop();
    await state.waitForPendingCleanup();
    await state.waitForPrinterPoll();
    await historyExecutor.close();
    await tplink.shutdown();
    await snmp.cleanup();
    vault.dispose();
    db.close();
    server.close();
  };
  const onSignal = (): void => {
    void shutdown();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  await new Promise<void>((resolveListen) => {
    server.listen(settings.port, settings.bindHost, resolveListen);
  });
}

if (import.meta.main) {
  await startServer();
}
