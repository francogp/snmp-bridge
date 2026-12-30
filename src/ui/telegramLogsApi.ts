/**
 * Client fetch wrappers for `/topology/telegram-logs` and `/topology/admin/telegram-logs`.
 */
import type { TelegramNotificationKind } from '../shared/telegram.ts';
import type { TelegramSendLogListPayload } from '../shared/telegramSendLog.ts';
import { requestLogClear, requestLogList } from './logApiHelpers.ts';

export interface TelegramLogsQuery {
  readonly kind?: TelegramNotificationKind;
  readonly q?: string;
  readonly limit?: number;
}

export async function requestTelegramSendLogs(
  fetchFn: typeof fetch,
  baseUrl: string,
  query: TelegramLogsQuery = {}
): Promise<TelegramSendLogListPayload> {
  const params = new URLSearchParams();
  if (query.kind) params.set('kind', query.kind);
  if (query.q && query.q.trim().length > 0) params.set('q', query.q.trim());
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return requestLogList<TelegramSendLogListPayload>(
    fetchFn,
    baseUrl,
    '/topology/telegram-logs',
    params,
    'Error al cargar envíos de Telegram.'
  );
}

export async function requestClearTelegramSendLogs(
  fetchFn: typeof fetch,
  baseUrl: string
): Promise<{ ok: boolean; deleted: number }> {
  return requestLogClear(
    fetchFn,
    baseUrl,
    '/topology/admin/telegram-logs',
    'Error al limpiar envíos de Telegram.'
  );
}
