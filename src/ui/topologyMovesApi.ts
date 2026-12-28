/**
 * Client fetch wrappers for `/topology/admin/topology-moves`.
 */
import type { TopologyMoveLogListPayload, TopologyMoveOutcome } from '../shared/topologyMoveLog.ts';
import { requestLogClear, requestLogList } from './logApiHelpers.ts';

export interface TopologyMovesQuery {
  readonly outcome?: TopologyMoveOutcome;
  readonly q?: string;
  readonly limit?: number;
}

export async function requestTopologyMoveLogs(
  fetchFn: typeof fetch,
  baseUrl: string,
  query: TopologyMovesQuery = {}
): Promise<TopologyMoveLogListPayload> {
  const params = new URLSearchParams();
  if (query.outcome) params.set('outcome', query.outcome);
  if (query.q && query.q.trim().length > 0) params.set('q', query.q.trim());
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return requestLogList<TopologyMoveLogListPayload>(
    fetchFn,
    baseUrl,
    '/topology/admin/topology-moves',
    params,
    'Error al cargar cambios de puerto.'
  );
}

export async function requestClearTopologyMoveLogs(
  fetchFn: typeof fetch,
  baseUrl: string
): Promise<{ ok: boolean; deleted: number }> {
  return requestLogClear(
    fetchFn,
    baseUrl,
    '/topology/admin/topology-moves',
    'Error al limpiar cambios de puerto.'
  );
}
