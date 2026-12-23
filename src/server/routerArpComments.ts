/**
 * MikroTik RouterOS REST API static ARP comment collector and lease merger.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { RouterRestTarget } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { fetchRouterRestArray, toRestBool, toTrimmedOrNull } from './routerRestHttp.ts';

export function parseArpComments(rawRows: readonly unknown[]): Map<string, DhcpLeaseEntry> {
  const result = new Map<string, DhcpLeaseEntry>();
  for (const row of rawRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    const comment = toTrimmedOrNull(rec.comment);
    if (!comment) continue;
    const mac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
    if (!mac) continue;
    const invalid = toRestBool(rec.invalid);
    // Only mark real blocks inside the router's own subnet; out-of-subnet entries are invalid:true.
    const disabled = toRestBool(rec.disabled) && !invalid;
    result.set(mac, {
      ip: toTrimmedOrNull(rec.address),
      hostname: null,
      comment,
      status: 'arp',
      ...(disabled ? { disabled: true } : {}),
      ...(invalid ? { invalid: true } : {})
    });
  }
  return result;
}

export async function collectArpComments(
  target: RouterRestTarget
): Promise<Map<string, DhcpLeaseEntry>> {
  const parsed = await fetchRouterRestArray(target, '/rest/ip/arp', 'ARP entries');
  return parseArpComments(parsed);
}

function pickMergedEntry(existing: DhcpLeaseEntry, incoming: DhcpLeaseEntry): DhcpLeaseEntry {
  const existingInvalid = Boolean(existing.invalid);
  const incomingInvalid = Boolean(incoming.invalid);
  // Valid entry from owning router always overrides invalid entry from another router.
  if (existingInvalid && !incomingInvalid) {
    return {
      ip: incoming.ip ?? existing.ip,
      hostname: incoming.hostname ?? existing.hostname,
      comment: incoming.comment ?? existing.comment,
      status: incoming.status,
      ...(incoming.disabled ? { disabled: true } : {})
    };
  }
  if (!existingInvalid && incomingInvalid) {
    return {
      ip: existing.ip ?? incoming.ip,
      hostname: existing.hostname ?? incoming.hostname,
      comment: existing.comment ?? incoming.comment,
      status: existing.status,
      ...(existing.disabled ? { disabled: true } : {})
    };
  }
  const disabled = Boolean(existing.disabled || incoming.disabled);
  const comment = existing.comment ?? incoming.comment;
  const invalid = existingInvalid && incomingInvalid;
  return {
    ip: existing.ip ?? incoming.ip,
    hostname: existing.hostname ?? incoming.hostname,
    comment,
    status: existing.status,
    ...(disabled ? { disabled: true } : {}),
    ...(invalid ? { invalid: true } : {})
  };
}

export function mergeRouterNameEntries(
  leases: ReadonlyMap<string, DhcpLeaseEntry>,
  arpComments: ReadonlyMap<string, DhcpLeaseEntry>
): Map<string, DhcpLeaseEntry> {
  const merged = new Map<string, DhcpLeaseEntry>(leases);
  for (const [mac, arp] of arpComments) {
    const existing = merged.get(mac);
    merged.set(mac, existing ? pickMergedEntry(existing, arp) : arp);
  }
  return merged;
}

export function mergeMultiRouterNameEntries(
  routerMaps: readonly ReadonlyMap<string, DhcpLeaseEntry>[]
): Map<string, DhcpLeaseEntry> {
  let merged = new Map<string, DhcpLeaseEntry>();
  for (const map of routerMaps) {
    merged = mergeRouterNameEntries(merged, map);
  }
  return merged;
}
