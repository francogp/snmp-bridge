/**
 * MikroTik RouterOS REST API DHCP lease collector.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { Settings } from './config.ts';
import { httpGetText } from './httpClient.ts';

const HTTP_OK = 200;

export interface DhcpLeaseEntry {
  readonly ip: string | null;
  readonly hostname: string | null;
  readonly comment: string | null;
  readonly status: string;
}

function toTrimmedOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

function parseSingleLease(row: unknown): { mac: string; entry: DhcpLeaseEntry } | null {
  if (!row || typeof row !== 'object') return null;
  const rec = row as Record<string, unknown>;
  const rawStatus = typeof rec.status === 'string' ? rec.status : null;
  if (rawStatus === null) return null;
  const status = rawStatus.trim().toLowerCase();
  if (status === 'conflict' || status === 'busy') return null;
  const mac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
  if (!mac) return null;
  return {
    mac,
    entry: {
      ip: toTrimmedOrNull(rec.address),
      hostname: toTrimmedOrNull(rec['host-name']),
      comment: toTrimmedOrNull(rec.comment),
      status
    }
  };
}

export function parseDhcpLeases(rawLeases: readonly unknown[]): Map<string, DhcpLeaseEntry> {
  const result = new Map<string, DhcpLeaseEntry>();
  for (const row of rawLeases) {
    const parsed = parseSingleLease(row);
    if (!parsed) continue;
    const { mac, entry } = parsed;
    const existing = result.get(mac);
    if (!existing) {
      if (entry.status === 'bound' || entry.comment) {
        result.set(mac, entry);
      }
    } else if (entry.status === 'bound' && existing.status !== 'bound') {
      result.set(mac, {
        ip: entry.ip ?? existing.ip,
        hostname: entry.hostname ?? existing.hostname,
        comment: entry.comment ?? existing.comment,
        status: entry.status
      });
    }
  }
  return result;
}

export async function collectDhcpLeases(settings: Settings): Promise<Map<string, DhcpLeaseEntry>> {
  const baseUrl = settings.routerRestUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/rest/ip/dhcp-server/lease`;
  const basic = Buffer.from(
    `${settings.routerRestUser}:${settings.routerRestPass}`,
    'utf8'
  ).toString('base64');
  const { status, text } = await httpGetText(
    url,
    { verifyTls: settings.routerRestVerifyTls, timeoutMs: settings.routerRestTimeout * 1000 },
    { Authorization: `Basic ${basic}` }
  );
  if (status !== HTTP_OK) {
    throw new Error(`RouterOS REST HTTP ${String(status)}`);
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error('RouterOS REST returned non-array DHCP leases');
  }
  return parseDhcpLeases(parsed);
}
