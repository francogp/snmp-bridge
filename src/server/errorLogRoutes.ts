/**
 * HTTP routes for the admin error log viewer (`GET`/`DELETE /topology/admin/errors`)
 * and authenticated client error reporting (`POST /topology/errors`).
 * Always enforces explicit `resolvedUser` checks (never bypassed by `publicViewerEnabled`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { AuthRole } from '../shared/auth.ts';
import {
  ERROR_LOG_DEFAULT_LIMIT,
  ERROR_LOG_MAX_BODY_BYTES,
  isErrorLogLevel,
  isErrorLogSource,
  parseClientErrorInput
} from '../shared/errorLog.ts';
import { clearErrorLogs, insertErrorLog, queryErrorLogs } from './errorLogDb.ts';
import { type JsonRouteContext, readCsrfJsonObject } from './httpJson.ts';
import { clampLogLimit } from './logDbHelpers.ts';
import { setLruEntry } from './lruMap.ts';
import type { BridgeState } from './poller.ts';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_TOO_MANY_REQUESTS = 429;

const CLIENT_RATE_LIMIT_MAX = 20;
const CLIENT_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_CLIENT_RATE_BUCKETS = 1_024;
const MS_PER_SECOND = 1000;

interface RateBucket {
  count: number;
  resetAtMs: number;
}

const clientBuckets = new Map<string, RateBucket>();

function checkClientRateLimit(username: string): { allowed: boolean; retryAfterSec: number } {
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  const key = username.toLowerCase();
  const existing = clientBuckets.get(key);
  if (!existing || nowMs >= existing.resetAtMs) {
    setLruEntry(
      clientBuckets,
      key,
      { count: 1, resetAtMs: nowMs + CLIENT_RATE_LIMIT_WINDOW_MS },
      MAX_CLIENT_RATE_BUCKETS
    );
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= CLIENT_RATE_LIMIT_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / MS_PER_SECOND));
    return { allowed: false, retryAfterSec };
  }
  setLruEntry(
    clientBuckets,
    key,
    { count: existing.count + 1, resetAtMs: existing.resetAtMs },
    MAX_CLIENT_RATE_BUCKETS
  );
  return { allowed: true, retryAfterSec: 0 };
}

export function resetErrorLogRateLimits(): void {
  clientBuckets.clear();
}

export interface ResolvedErrorRouteUser {
  readonly username: string;
  readonly role: AuthRole;
}

async function handleClientErrorPost(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  username: string,
  ctx: JsonRouteContext
): Promise<void> {
  const body = await readCsrfJsonObject(req, res, ctx, method, 'POST', ERROR_LOG_MAX_BODY_BYTES);
  if (!body) return;
  const rate = checkClientRateLimit(username);
  if (!rate.allowed) {
    ctx.sendJson(
      res,
      HTTP_TOO_MANY_REQUESTS,
      { detail: 'Too many error reports' },
      { 'Retry-After': String(rate.retryAfterSec) }
    );
    return;
  }
  const parsed = parseClientErrorInput(body);
  if (!parsed) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid error report payload' });
    return;
  }
  const id = insertErrorLog(state.db.getConnection(), {
    source: 'client',
    level: parsed.level,
    scope: parsed.scope,
    message: parsed.message,
    stack: parsed.stack,
    context: parsed.context
  });
  ctx.sendJson(res, HTTP_CREATED, { ok: true, id });
}

function handleAdminErrorGet(
  res: ServerResponse,
  url: URL,
  state: BridgeState,
  ctx: JsonRouteContext
): void {
  const rawSource = url.searchParams.get('source')?.trim() ?? '';
  const rawLevel = url.searchParams.get('level')?.trim() ?? '';
  const q = url.searchParams.get('q') ?? undefined;
  const rawLimit = url.searchParams.get('limit')?.trim() ?? '';

  const source = rawSource.length > 0 ? rawSource : undefined;
  if (source !== undefined && !isErrorLogSource(source)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid source filter' });
    return;
  }
  const level = rawLevel.length > 0 ? rawLevel : undefined;
  if (level !== undefined && !isErrorLogLevel(level)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid level filter' });
    return;
  }
  const parsedLimit = rawLimit.length > 0 ? Number.parseInt(rawLimit, 10) : Number.NaN;
  const limit = clampLogLimit(
    Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    ERROR_LOG_DEFAULT_LIMIT,
    state.s.errorLogMaxServer + state.s.errorLogMaxClient
  );

  const payload = queryErrorLogs(state.db.getConnection(), {
    ...(source !== undefined ? { source } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(q ? { q } : {}),
    limit
  });
  ctx.sendJson(res, HTTP_OK, payload);
}

async function handleAdminErrorDelete(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  ctx: JsonRouteContext
): Promise<void> {
  const body = await readCsrfJsonObject(req, res, ctx, method, 'DELETE');
  if (!body) return;
  const deleted = clearErrorLogs(state.db.getConnection());
  ctx.sendJson(res, HTTP_OK, { ok: true, deleted });
}

export async function handleErrorLogRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  state: BridgeState,
  resolvedUser: ResolvedErrorRouteUser | null,
  ctx: JsonRouteContext
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== '/topology/errors' && pathname !== '/topology/admin/errors') {
    return false;
  }
  if (!resolvedUser) {
    ctx.sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Authentication required' });
    return true;
  }
  if (pathname === '/topology/errors') {
    await handleClientErrorPost(req, res, method, state, resolvedUser.username, ctx);
    return true;
  }
  if (resolvedUser.role !== 'admin') {
    ctx.sendJson(res, HTTP_FORBIDDEN, { detail: 'Admin role required' });
    return true;
  }
  if (method === 'GET') {
    handleAdminErrorGet(res, url, state, ctx);
    return true;
  }
  if (method === 'DELETE') {
    await handleAdminErrorDelete(req, res, method, state, ctx);
    return true;
  }
  ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
  return true;
}
