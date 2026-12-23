/**
 * MikroTik RouterOS REST API DHCP lease collector.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { RouterRestTarget } from './config.ts';
import { fetchRouterRestArray, toTrimmedOrNull } from './routerRestHttp.ts';

export interface DhcpLeaseEntry {
  readonly ip: string | null;
  readonly hostname: string | null;
  readonly comment: string | null;
  readonly status: string;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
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

export async function collectDhcpLeases(
  target: RouterRestTarget
): Promise<Map<string, DhcpLeaseEntry>> {
  const parsed = await fetchRouterRestArray(target, '/rest/ip/dhcp-server/lease', 'DHCP leases');
  return parseDhcpLeases(parsed);
}
