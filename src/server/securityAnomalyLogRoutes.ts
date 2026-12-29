/**
 * Admin-only HTTP routes for security anomaly logs
 * (`GET`/`DELETE /topology/admin/security-anomalies`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  isSecurityAnomalyKind,
  isSecurityAnomalySeverity,
  SECURITY_LOG_DEFAULT_LIMIT
} from '../shared/securityAnomalies.ts';
import type { ResolvedErrorRouteUser } from './errorLogRoutes.ts';
import type { JsonRouteContext } from './httpJson.ts';
import {
  dispatchAdminLogRoute,
  parseAdminLogFilter,
  parseAdminLogSearchAndLimit
} from './logRouteHelpers.ts';
import type { BridgeState } from './poller.ts';
import { clearSecurityAnomalyLogs, querySecurityAnomalyLogs } from './securityAnomalyLogDb.ts';

const HTTP_OK = 200;

function handleAdminSecurityAnomalyGet(
  res: ServerResponse,
  url: URL,
  state: BridgeState,
  ctx: JsonRouteContext
): void {
  const kind = parseAdminLogFilter({
    res,
    url,
    ctx,
    paramName: 'kind',
    guard: isSecurityAnomalyKind,
    invalidDetail: 'Invalid kind filter'
  });
  if (kind === null) return;
  const severity = parseAdminLogFilter({
    res,
    url,
    ctx,
    paramName: 'severity',
    guard: isSecurityAnomalySeverity,
    invalidDetail: 'Invalid severity filter'
  });
  if (severity === null) return;
  const { q, limit } = parseAdminLogSearchAndLimit(
    url,
    SECURITY_LOG_DEFAULT_LIMIT,
    state.s.securityLogMaxRows
  );
  const payload = querySecurityAnomalyLogs(
    state.db.getConnection(),
    {
      ...(kind !== undefined ? { kind } : {}),
      ...(severity !== undefined ? { severity } : {}),
      ...(q ? { q } : {}),
      limit
    },
    state.s.securityLogMaxRows
  );
  ctx.sendJson(res, HTTP_OK, payload);
}

export function handleSecurityAnomalyLogRoute(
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
    pathname: '/topology/admin/security-anomalies',
    resolvedUser,
    ctx,
    onGet: () => handleAdminSecurityAnomalyGet(res, url, state, ctx),
    onDelete: () => clearSecurityAnomalyLogs(state.db.getConnection())
  });
}
