/**
 * Shared MikroTik RouterOS REST API HTTP and primitive parsing helpers.
 */
import type { Settings } from './config.ts';
import { httpGetText } from './httpClient.ts';

const HTTP_OK = 200;
const MS_PER_SECOND = 1000;

export async function fetchRouterRestArray(
  settings: Settings,
  endpointPath: string,
  label: string
): Promise<unknown[]> {
  const baseUrl = settings.routerRestUrl.replace(/\/+$/, '');
  const url = `${baseUrl}${endpointPath}`;
  const basic = Buffer.from(
    `${settings.routerRestUser}:${settings.routerRestPass}`,
    'utf8'
  ).toString('base64');
  const { status, text } = await httpGetText(
    url,
    {
      verifyTls: settings.routerRestVerifyTls,
      timeoutMs: settings.routerRestTimeout * MS_PER_SECOND
    },
    { Authorization: `Basic ${basic}` }
  );
  if (status !== HTTP_OK) {
    throw new Error(`RouterOS REST HTTP ${String(status)}`);
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error(`RouterOS REST returned non-array ${label}`);
  }
  return parsed;
}

export function toTrimmedOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

export function toRestBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' && value.trim().toLowerCase() === 'true';
}
