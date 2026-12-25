/**
 * RouterOS DHCP conflict/busy row extraction helper.
 */
import { isEligiblePhysicalMac } from '../shared/deviceIdentity.ts';
import type { DhcpConflictEntry } from '../shared/ipConflicts.ts';
import { normalizeMac } from '../shared/mac.ts';
import { toTrimmedOrNull } from './routerRestHttp.ts';

export type RawDhcpConflict = Omit<DhcpConflictEntry, 'scope'>;

export function parseDhcpConflictRow(row: unknown): RawDhcpConflict | null {
  if (!row || typeof row !== 'object') return null;
  const rec = row as Record<string, unknown>;
  const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  if (rawStatus !== 'conflict' && rawStatus !== 'busy') return null;
  const ip = toTrimmedOrNull(rec.address);
  if (!ip) return null;
  const normMac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
  return {
    ip,
    mac: normMac && isEligiblePhysicalMac(normMac) ? normMac : null,
    status: rawStatus
  };
}
