/**
 * Shared admin-only HTTP log route dispatcher (`GET`/`DELETE` with CSRF) reused by
 * `topologyMoveLogRoutes.ts` and `securityAnomalyLogRoutes.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ResolvedErrorRouteUser } from './errorLogRoutes.ts';
import { type JsonRouteContext, readCsrfJsonObject } from './httpJson.ts';
import { clampLogLimit } from './logDbHelpers.ts';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_METHOD_NOT_ALLOWED = 405;

export function parseAdminLogFilter<T extends string>(opts: {
  readonly res: ServerResponse;
  readonly url: URL;
  readonly ctx: JsonRouteContext;
  readonly paramName: string;
  readonly guard: (val: string) => val is T;
  readonly invalidDetail: string;
}): T | undefined | null {
  const raw = opts.url.searchParams.get(opts.paramName)?.trim() ?? '';
  if (raw.length === 0) return undefined;
  if (!opts.guard(raw)) {
    opts.ctx.sendJson(opts.res, HTTP_BAD_REQUEST, { detail: opts.invalidDetail });
    return null;
  }
  return raw;
}

export function parseAdminLogSearchAndLimit(
  url: URL,
  defaultLimit: number,
  maxRows: number
): { readonly q: string | undefined; readonly limit: number } {
  const q = url.searchParams.get('q') ?? undefined;
  const rawLimit = url.searchParams.get('limit')?.trim() ?? '';
  const parsedLimit = rawLimit.length > 0 ? Number.parseInt(rawLimit, 10) : Number.NaN;
  const limit = clampLogLimit(
    Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    defaultLimit,
    maxRows
  );
  return { q, limit };
}

export async function dispatchAdminLogRoute(opts: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly method: string;
  readonly pathname: string;
  readonly resolvedUser: ResolvedErrorRouteUser | null;
  readonly ctx: JsonRouteContext;
  readonly onGet: () => void;
  readonly onDelete: () => number;
}): Promise<boolean> {
  if (opts.url.pathname !== opts.pathname) return false;
  if (!opts.resolvedUser || opts.resolvedUser.role !== 'admin') {
    const status = opts.resolvedUser ? HTTP_FORBIDDEN : HTTP_UNAUTHORIZED;
    const detail = opts.resolvedUser ? 'Admin role required' : 'Authentication required';
    opts.ctx.sendJson(opts.res, status, { detail });
    return true;
  }
  if (opts.method === 'GET') {
    opts.onGet();
    return true;
  }
  if (opts.method === 'DELETE') {
    const body = await readCsrfJsonObject(opts.req, opts.res, opts.ctx, opts.method, 'DELETE');
    if (!body) return true;
    const deleted = opts.onDelete();
    opts.ctx.sendJson(opts.res, HTTP_OK, { ok: true, deleted });
    return true;
  }
  opts.ctx.sendJson(opts.res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
  return true;
}
