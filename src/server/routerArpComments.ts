/**
 * MikroTik RouterOS REST API static ARP comment collector and lease merger.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { Settings } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { fetchRouterRestArray, toRestBool, toTrimmedOrNull } from './routerRestHttp.ts';

export function parseArpComments(rawRows: readonly unknown[]): Map<string, DhcpLeaseEntry> {
  const result = new Map<string, DhcpLeaseEntry>();
  for (const row of rawRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    if (toRestBool(rec.disabled) || toRestBool(rec.invalid)) continue;
    const comment = toTrimmedOrNull(rec.comment);
    if (!comment) continue;
    const mac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
    if (!mac) continue;
    result.set(mac, {
      ip: toTrimmedOrNull(rec.address),
      hostname: null,
      comment,
      status: 'arp'
    });
  }
  return result;
}

export async function collectArpComments(settings: Settings): Promise<Map<string, DhcpLeaseEntry>> {
  const parsed = await fetchRouterRestArray(settings, '/rest/ip/arp', 'ARP entries');
  return parseArpComments(parsed);
}

export function mergeRouterNameEntries(
  leases: ReadonlyMap<string, DhcpLeaseEntry>,
  arpComments: ReadonlyMap<string, DhcpLeaseEntry>
): Map<string, DhcpLeaseEntry> {
  const merged = new Map<string, DhcpLeaseEntry>(leases);
  for (const [mac, arp] of arpComments) {
    const existing = merged.get(mac);
    if (!existing) {
      merged.set(mac, arp);
    } else if (!existing.comment && arp.comment) {
      merged.set(mac, {
        ip: existing.ip ?? arp.ip,
        hostname: existing.hostname,
        comment: arp.comment,
        status: existing.status
      });
    }
  }
  return merged;
}
