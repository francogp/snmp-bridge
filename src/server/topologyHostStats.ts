/**
 * Pure host SNMP/Windows-Exporter IP ownership and hostname extraction helpers.
 */
import { normalizeMac } from '../shared/mac.ts';
import { isIpInCidr, type Settings } from './config.ts';

export function buildHostStatsIpsByMac(
  lanCidrs: Settings['lanCidrs'],
  ...sources: Array<ReadonlyMap<string, Record<string, unknown>> | undefined>
): Map<string, readonly string[]> {
  const index = new Map<string, Set<string>>();
  for (const map of sources) {
    if (!map) continue;
    for (const [ip, stats] of map) {
      if (!Array.isArray(stats.macs)) continue;
      if (!lanCidrs.some((c) => isIpInCidr(ip, c))) continue;
      for (const rawMac of stats.macs) {
        if (typeof rawMac !== 'string') continue;
        const mac = normalizeMac(rawMac);
        if (!mac) continue;
        let ips = index.get(mac);
        if (!ips) {
          ips = new Set<string>();
          index.set(mac, ips);
        }
        ips.add(ip);
      }
    }
  }
  const result = new Map<string, readonly string[]>();
  for (const [mac, ips] of index) {
    result.set(mac, [...ips]);
  }
  return result;
}

export function linuxHostname(hstats: Record<string, unknown> | undefined): string | null {
  if (typeof hstats?.sys_name === 'string' && hstats.sys_name.trim()) return hstats.sys_name.trim();
  const parts = (typeof hstats?.sys_descr === 'string' ? hstats.sys_descr.trim() : '').split(/\s+/);
  return parts.length >= 2 && parts[0]?.toLowerCase() === 'linux' && parts[1] ? parts[1] : null;
}
