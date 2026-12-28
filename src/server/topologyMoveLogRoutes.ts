/**
 * Admin-only HTTP routes for topology-move diagnostic logs
 * (`GET`/`DELETE /topology/admin/topology-moves`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  isTopologyMoveOutcome,
  TOPOLOGY_MOVE_LOG_DEFAULT_LIMIT
} from '../shared/topologyMoveLog.ts';
import type { ResolvedErrorRouteUser } from './errorLogRoutes.ts';
import { type JsonRouteContext, readCsrfJsonObject } from './httpJson.ts';
import { clampLogLimit } from './logDbHelpers.ts';
import type { BridgeState } from './poller.ts';
import { clearTopologyMoveLogs, queryTopologyMoveLogs } from './topologyMoveLogDb.ts';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_METHOD_NOT_ALLOWED = 405;

function handleAdminTopologyMoveGet(
  res: ServerResponse,
  url: URL,
  state: BridgeState,
  ctx: JsonRouteContext
): void {
  const rawOutcome = url.searchParams.get('outcome')?.trim() ?? '';
  const outcome = rawOutcome.length > 0 ? rawOutcome : undefined;
  if (outcome !== undefined && !isTopologyMoveOutcome(outcome)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid outcome filter' });
    return;
  }
  const q = url.searchParams.get('q') ?? undefined;
  const rawLimit = url.searchParams.get('limit')?.trim() ?? '';
  const parsedLimit = rawLimit.length > 0 ? Number.parseInt(rawLimit, 10) : Number.NaN;
  const limit = clampLogLimit(
    Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    TOPOLOGY_MOVE_LOG_DEFAULT_LIMIT,
    state.s.topologyMoveLogMaxRows
  );
  const payload = queryTopologyMoveLogs(
    state.db.getConnection(),
    {
      ...(outcome !== undefined ? { outcome } : {}),
      ...(q ? { q } : {}),
      limit
    },
    state.s.topologyMoveLogMaxRows
  );
  ctx.sendJson(res, HTTP_OK, payload);
}

async function handleAdminTopologyMoveDelete(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  ctx: JsonRouteContext
): Promise<void> {
  const body = await readCsrfJsonObject(req, res, ctx, method, 'DELETE');
  if (!body) return;
  const deleted = clearTopologyMoveLogs(state.db.getConnection());
  ctx.sendJson(res, HTTP_OK, { ok: true, deleted });
}

export async function handleTopologyMoveLogRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  state: BridgeState,
  resolvedUser: ResolvedErrorRouteUser | null,
  ctx: JsonRouteContext
): Promise<boolean> {
  if (url.pathname !== '/topology/admin/topology-moves') return false;
  if (!resolvedUser || resolvedUser.role !== 'admin') {
    const status = resolvedUser ? HTTP_FORBIDDEN : HTTP_UNAUTHORIZED;
    const detail = resolvedUser ? 'Admin role required' : 'Authentication required';
    ctx.sendJson(res, status, { detail });
    return true;
  }
  if (method === 'GET') {
    handleAdminTopologyMoveGet(res, url, state, ctx);
    return true;
  }
  if (method === 'DELETE') {
    await handleAdminTopologyMoveDelete(req, res, method, state, ctx);
    return true;
  }
  ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
  return true;
}
