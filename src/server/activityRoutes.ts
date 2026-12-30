/**
 * HTTP route handler for GET /topology/activity (RLE online/offline intervals).
 */
import type { ServerResponse } from 'node:http';

import {
  activityWindowStartSec,
  clipIntervalsToWindow,
  computeActivitySummary,
  DEFAULT_ACTIVITY_VIEW_DAYS,
  type NodeActivityPayload
} from '../shared/activityIntervals.ts';
import { assertValidNodeId } from './db.ts';
import type { JsonRouteContext } from './httpJson.ts';
import type { BridgeState } from './poller.ts';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_METHOD_NOT_ALLOWED = 405;
const MS_PER_SECOND = 1000;

export function handleActivityRoute(
  res: ServerResponse,
  url: URL,
  method: string,
  state: BridgeState,
  ctx: JsonRouteContext
): boolean {
  if (url.pathname !== '/topology/activity') return false;
  if (method !== 'GET') {
    ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
    return true;
  }
  const rawNodeId = url.searchParams.get('node_id');
  if (rawNodeId === null) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid or missing node_id' });
    return true;
  }
  let nodeId: string;
  try {
    nodeId = assertValidNodeId(rawNodeId.trim());
  } catch {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid or missing node_id' });
    return true;
  }
  const retentionDays = state.s.activityRetentionDays;
  const rawDays = url.searchParams.get('days')?.trim() ?? '';
  const parsedDays = rawDays.length > 0 ? Number.parseInt(rawDays, 10) : DEFAULT_ACTIVITY_VIEW_DAYS;
  const days =
    Number.isFinite(parsedDays) && parsedDays >= 1
      ? Math.min(retentionDays, Math.trunc(parsedDays))
      : Math.min(retentionDays, DEFAULT_ACTIVITY_VIEW_DAYS);

  const toTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  const fromTs = activityWindowStartSec(days, toTs);
  const intervals = state.db.queryActivityIntervals(nodeId, fromTs, toTs);
  const clipped = clipIntervalsToWindow(intervals, fromTs, toTs);
  const summary = computeActivitySummary(clipped);
  const payload: NodeActivityPayload = {
    node_id: nodeId,
    from_ts: fromTs,
    to_ts: toTs,
    retention_days: retentionDays,
    ...summary,
    intervals
  };
  ctx.sendJson(res, HTTP_OK, payload);
  return true;
}
