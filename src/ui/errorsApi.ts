/**
 * Client fetch wrappers for `/topology/admin/errors` and `/topology/errors`.
 */
import type {
  ClientErrorInput,
  ErrorLogLevel,
  ErrorLogListPayload,
  ErrorLogSource
} from '../shared/errorLog.ts';
import { requestLogClear, requestLogList } from './logApiHelpers.ts';

export interface ErrorLogsQuery {
  readonly source?: ErrorLogSource;
  readonly level?: ErrorLogLevel;
  readonly q?: string;
  readonly limit?: number;
}

export async function requestErrorLogs(
  fetchFn: typeof fetch,
  baseUrl: string,
  query: ErrorLogsQuery = {}
): Promise<ErrorLogListPayload> {
  const params = new URLSearchParams();
  if (query.source) params.set('source', query.source);
  if (query.level) params.set('level', query.level);
  if (query.q && query.q.trim().length > 0) params.set('q', query.q.trim());
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return requestLogList<ErrorLogListPayload>(
    fetchFn,
    baseUrl,
    '/topology/admin/errors',
    params,
    'Error al cargar errores.'
  );
}

export async function requestClearErrorLogs(
  fetchFn: typeof fetch,
  baseUrl: string
): Promise<{ ok: boolean; deleted: number }> {
  return requestLogClear(fetchFn, baseUrl, '/topology/admin/errors', 'Error al limpiar errores.');
}

export async function requestReportClientError(
  fetchFn: typeof fetch,
  baseUrl: string,
  input: ClientErrorInput
): Promise<void> {
  try {
    await fetchFn(`${baseUrl}/topology/errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    });
  } catch {
    // Best-effort only: never throw, toast, or trigger recursive error logging.
  }
}
