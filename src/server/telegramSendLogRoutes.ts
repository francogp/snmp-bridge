/**
 * HTTP routes for general Telegram send history logs:
 * - GET /topology/telegram-logs (authenticated users; viewer strictly scoped to own username)
 * - DELETE /topology/admin/telegram-logs (admin only, CSRF protected)
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { isTelegramSendKind, TELEGRAM_SEND_LOG_DEFAULT_LIMIT } from '../shared/telegramSendLog.ts';
import type { ResolvedErrorRouteUser } from './errorLogRoutes.ts';
import { type JsonRouteContext, readCsrfJsonObject } from './httpJson.ts';
import { parseAdminLogFilter, parseAdminLogSearchAndLimit } from './logRouteHelpers.ts';
import type { BridgeState } from './poller.ts';

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_METHOD_NOT_ALLOWED = 405;

export async function handleTelegramSendLogRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  state: BridgeState,
  resolvedUser: ResolvedErrorRouteUser | null,
  ctx: JsonRouteContext
): Promise<boolean> {
  if (url.pathname === '/topology/telegram-logs') {
    if (!resolvedUser) {
      // Fail closed even when AUTH_PUBLIC_VIEWER=true (public viewer has no account identity).
      ctx.sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Authentication required' });
      return true;
    }
    if (method !== 'GET') {
      ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
      return true;
    }
    const kind = parseAdminLogFilter({
      res,
      url,
      ctx,
      paramName: 'kind',
      guard: isTelegramSendKind,
      invalidDetail: 'Invalid kind filter'
    });
    if (kind === null) return true;
    const maxRows = state.s.telegramLogMaxRows;
    const { q, limit } = parseAdminLogSearchAndLimit(url, TELEGRAM_SEND_LOG_DEFAULT_LIMIT, maxRows);
    const isAdmin = resolvedUser.role === 'admin';
    const payload = state.db.queryTelegramSendLogs(
      {
        ...(isAdmin ? {} : { usernameLower: resolvedUser.username.trim().toLowerCase() }),
        ...(kind !== undefined ? { kind } : {}),
        ...(q !== undefined ? { q } : {}),
        limit
      },
      isAdmin,
      maxRows
    );
    ctx.sendJson(res, HTTP_OK, payload);
    return true;
  }

  if (url.pathname === '/topology/admin/telegram-logs') {
    if (!resolvedUser || resolvedUser.role !== 'admin') {
      ctx.sendJson(res, resolvedUser ? HTTP_FORBIDDEN : HTTP_UNAUTHORIZED, {
        detail: resolvedUser ? 'Admin role required' : 'Authentication required'
      });
      return true;
    }
    if (method !== 'DELETE') {
      ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
      return true;
    }
    const body = await readCsrfJsonObject(req, res, ctx, method, 'DELETE');
    if (!body) return true;
    const deleted = state.db.clearTelegramSendLogs();
    ctx.sendJson(res, HTTP_OK, { ok: true, deleted });
    return true;
  }

  return false;
}
