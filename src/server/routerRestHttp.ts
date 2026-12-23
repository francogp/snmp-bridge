/**
 * Shared MikroTik RouterOS REST API HTTP and primitive parsing helpers.
 */
import type { RouterRestTarget } from './config.ts';
import { httpGetText } from './httpClient.ts';

const HTTP_OK = 200;
const MS_PER_SECOND = 1000;

export async function fetchRouterRestArray(
  target: RouterRestTarget,
  endpointPath: string,
  label: string
): Promise<unknown[]> {
  const baseUrl = target.url.replace(/\/+$/, '');
  const url = `${baseUrl}${endpointPath}`;
  const basic = Buffer.from(`${target.user}:${target.pass}`, 'utf8').toString('base64');
  const { status, text } = await httpGetText(
    url,
    {
      verifyTls: target.verifyTls,
      timeoutMs: target.timeoutSec * MS_PER_SECOND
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
