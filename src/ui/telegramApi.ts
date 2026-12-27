/**
 * Pure HTTP client helpers for per-user Telegram opt-in alert endpoints (`/topology/me/telegram*`).
 */
import {
  isTelegramMePayload,
  type BulkTelegramBody,
  type TelegramMePayload,
  type TelegramNodeAlertModeMap,
  type TelegramTestBody,
  type TelegramTestResult,
  type UserTelegramSettingsPatch
} from '../shared/telegram.ts';

export class HttpError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export async function readErrorDetail(res: Response, fallback?: string): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: unknown; error?: unknown };
    if (typeof body.detail === 'string' && body.detail.trim()) return body.detail;
    if (typeof body.error === 'string' && body.error.trim()) return body.error;
  } catch {
    // ignore malformed error body
  }
  return fallback ?? `Error HTTP ${String(res.status)}`;
}

export async function requestValidatedJson<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  label: string,
  guard: (data: unknown) => data is T
): Promise<T> {
  const res = await fetchFn(url, init);
  if (!res.ok) throw new HttpError(res.status, await readErrorDetail(res));
  const data: unknown = await res.json();
  if (!guard(data)) {
    throw new Error(`Respuesta inválida de ${label}`);
  }
  return data;
}

async function requestTelegramMe(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  label: string
): Promise<TelegramMePayload> {
  return requestValidatedJson(fetchFn, url, init, label, isTelegramMePayload);
}

export async function fetchTelegramMeApi(
  fetchFn: typeof fetch,
  baseUrl: string
): Promise<TelegramMePayload> {
  return requestTelegramMe(
    fetchFn,
    `${baseUrl}/topology/me/telegram`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    '/topology/me/telegram'
  );
}

async function sendJsonTelegramMe(
  fetchFn: typeof fetch,
  url: string,
  method: 'PUT' | 'POST',
  body: unknown
): Promise<TelegramMePayload> {
  return requestTelegramMe(
    fetchFn,
    url,
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    },
    `${method} ${url}`
  );
}

export async function saveTelegramSettingsApi(
  fetchFn: typeof fetch,
  baseUrl: string,
  patch: UserTelegramSettingsPatch
): Promise<TelegramMePayload> {
  return sendJsonTelegramMe(fetchFn, `${baseUrl}/topology/me/telegram`, 'PUT', patch);
}

export async function sendTelegramTestApi(
  fetchFn: typeof fetch,
  baseUrl: string,
  body: TelegramTestBody = {}
): Promise<TelegramTestResult & { readonly error?: string }> {
  const res = await fetchFn(`${baseUrl}/topology/me/telegram/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    return { ok: false, error: await readErrorDetail(res) };
  }
  return { ok: true };
}

export async function saveNodeTelegramAlertsApi(
  fetchFn: typeof fetch,
  baseUrl: string,
  nodeId: string,
  alerts: TelegramNodeAlertModeMap
): Promise<TelegramMePayload> {
  return sendJsonTelegramMe(fetchFn, `${baseUrl}/topology/me/telegram/node`, 'PUT', {
    id: nodeId,
    alerts
  });
}

export async function saveBulkTelegramAlertsApi(
  fetchFn: typeof fetch,
  baseUrl: string,
  body: BulkTelegramBody
): Promise<TelegramMePayload> {
  return sendJsonTelegramMe(
    fetchFn,
    `${baseUrl}/topology/me/telegram/subscriptions/bulk`,
    'POST',
    body
  );
}
