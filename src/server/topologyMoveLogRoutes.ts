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
import type { JsonRouteContext } from './httpJson.ts';
import {
  dispatchAdminLogRoute,
  parseAdminLogFilter,
  parseAdminLogSearchAndLimit
} from './logRouteHelpers.ts';
import type { BridgeState } from './poller.ts';
import { clearTopologyMoveLogs, queryTopologyMoveLogs } from './topologyMoveLogDb.ts';

const HTTP_OK = 200;

function handleAdminTopologyMoveGet(
  res: ServerResponse,
  url: URL,
  state: BridgeState,
  ctx: JsonRouteContext
): void {
  const outcome = parseAdminLogFilter({
    res,
    url,
    ctx,
    paramName: 'outcome',
    guard: isTopologyMoveOutcome,
    invalidDetail: 'Invalid outcome filter'
  });
  if (outcome === null) return;
  const { q, limit } = parseAdminLogSearchAndLimit(
    url,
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

export function handleTopologyMoveLogRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  state: BridgeState,
  resolvedUser: ResolvedErrorRouteUser | null,
  ctx: JsonRouteContext
): Promise<boolean> {
  return dispatchAdminLogRoute({
    req,
    res,
    url,
    method,
    pathname: '/topology/admin/topology-moves',
    resolvedUser,
    ctx,
    onGet: () => handleAdminTopologyMoveGet(res, url, state, ctx),
    onDelete: () => clearTopologyMoveLogs(state.db.getConnection())
  });
}
