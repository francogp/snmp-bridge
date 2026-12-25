/**
 * MikroTik RouterOS REST API DHCP lease collector.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { RouterRestTarget } from './config.ts';
import { parseDhcpConflictRow, type RawDhcpConflict } from './dhcpConflictParser.ts';
import { fetchRouterRestArray, toTrimmedOrNull } from './routerRestHttp.ts';

export type { RawDhcpConflict };

export interface DhcpCollectionResult {
  readonly leases: Map<string, DhcpLeaseEntry>;
  readonly conflicts: RawDhcpConflict[];
}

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

export function parseDhcpLeasesWithConflicts(rawLeases: readonly unknown[]): DhcpCollectionResult {
  const leases = new Map<string, DhcpLeaseEntry>();
  const conflicts: RawDhcpConflict[] = [];
  for (const row of rawLeases) {
    const conflict = parseDhcpConflictRow(row);
    if (conflict) {
      conflicts.push(conflict);
      continue;
    }
    const parsed = parseSingleLease(row);
    if (!parsed) continue;
    const { mac, entry } = parsed;
    const existing = leases.get(mac);
    if (!existing) {
      if (entry.status === 'bound' || entry.comment) {
        leases.set(mac, entry);
      }
    } else if (entry.status === 'bound' && existing.status !== 'bound') {
      leases.set(mac, {
        ip: entry.ip ?? existing.ip,
        hostname: entry.hostname ?? existing.hostname,
        comment: entry.comment ?? existing.comment,
        status: entry.status
      });
    }
  }
  return { leases, conflicts };
}

export function parseDhcpLeases(rawLeases: readonly unknown[]): Map<string, DhcpLeaseEntry> {
  return parseDhcpLeasesWithConflicts(rawLeases).leases;
}

export async function collectDhcpLeasesWithConflicts(
  target: RouterRestTarget
): Promise<DhcpCollectionResult> {
  const parsed = await fetchRouterRestArray(target, '/rest/ip/dhcp-server/lease', 'DHCP leases');
  return parseDhcpLeasesWithConflicts(parsed);
}

export async function collectDhcpLeases(
  target: RouterRestTarget
): Promise<Map<string, DhcpLeaseEntry>> {
  return (await collectDhcpLeasesWithConflicts(target)).leases;
}
