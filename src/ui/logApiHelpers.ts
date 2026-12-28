/**
 * Shared HTTP fetch helpers for admin diagnostic log tabs (`errorsApi.ts`, `topologyMovesApi.ts`).
 */
import { HttpError, readErrorDetail } from './telegramApi.ts';

export async function requestLogList<T>(
  fetchFn: typeof fetch,
  baseUrl: string,
  path: string,
  params: URLSearchParams,
  fallbackError: string
): Promise<T> {
  const qs = params.toString();
  const res = await fetchFn(`${baseUrl}${path}${qs ? `?${qs}` : ''}`);
  if (!res.ok) {
    throw new HttpError(res.status, await readErrorDetail(res, fallbackError));
  }
  return (await res.json()) as T;
}

export async function requestLogClear(
  fetchFn: typeof fetch,
  baseUrl: string,
  path: string,
  fallbackError: string
): Promise<{ ok: boolean; deleted: number }> {
  const res = await fetchFn(`${baseUrl}${path}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
  if (!res.ok) {
    throw new HttpError(res.status, await readErrorDetail(res, fallbackError));
  }
  return (await res.json()) as { ok: boolean; deleted: number };
}
