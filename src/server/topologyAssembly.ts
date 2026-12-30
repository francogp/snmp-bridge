/**
 * Pure LAN ARP indexing helpers for topology assembly.
 */
import { isEligiblePhysicalMac } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import { isIpInCidr, type Settings } from './config.ts';
import type { ManagedDevice } from './pollerUtils.ts';

export interface LanArpIndex {
  readonly lanArpByMac: Map<string, string>;
  readonly lanArpByIp: Map<string, string>;
  readonly lanArpMacsByIp: Map<string, Set<string>>;
  readonly allIpsByMac: Map<string, string[]>;
  readonly macsByScopeIp: Map<string, Set<string>>;
}

export function collectLanArp(
  routers: readonly ManagedDevice[],
  localArpRows: ReadonlyArray<{ readonly ip: string; readonly mac: string }> | undefined,
  lanCidrs: Settings['lanCidrs'],
  freshLocalArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>
): LanArpIndex {
  const lanArpByMac = new Map<string, string>();
  const allIpsSetByMac = new Map<string, Set<string>>();
  const lanArpByIp = new Map<string, string>();
  const lanArpMacsByIp = new Map<string, Set<string>>();
  const macsByScopeIp = new Map<string, Set<string>>();
  const singleRouter = routers.length <= 1;

  const recordFreshConflictMac = (scope: string, ipStr: string, mac: string): void => {
    if (!isEligiblePhysicalMac(mac)) return;
    const key = `${scope}|${ipStr}`;
    let set = macsByScopeIp.get(key);
    if (!set) {
      set = new Set<string>();
      macsByScopeIp.set(key, set);
    }
    set.add(mac);
  };

  const recordArp = (ipRaw: string, macRaw: string, freshScope?: string): void => {
    const ipStr = ipRaw.trim();
    const mac = normalizeMac(macRaw);
    if (!ipStr || !mac) return;
    if (!lanCidrs.some((c) => isIpInCidr(ipStr, c))) return;
    lanArpByMac.set(mac, ipStr);
    lanArpByIp.set(ipStr, mac);
    let ipMacSet = lanArpMacsByIp.get(ipStr);
    if (!ipMacSet) {
      ipMacSet = new Set<string>();
      lanArpMacsByIp.set(ipStr, ipMacSet);
    }
    ipMacSet.add(mac);
    let set = allIpsSetByMac.get(mac);
    if (!set) {
      set = new Set<string>();
      allIpsSetByMac.set(mac, set);
    }
    set.add(ipStr);
    if (freshScope) recordFreshConflictMac(freshScope, ipStr, mac);
  };

  for (const r of routers) {
    const scope = singleRouter ? 'lan' : r.id;
    for (const row of r.topo?.arp ?? []) recordArp(row.ip, row.mac, scope);
  }
  for (const row of localArpRows ?? []) recordArp(row.ip, row.mac);
  for (const row of freshLocalArpRows ?? []) {
    const ipStr = row.ip.trim();
    const mac = normalizeMac(row.mac);
    if (!ipStr || !mac) continue;
    if (!lanCidrs.some((c) => isIpInCidr(ipStr, c))) continue;
    recordFreshConflictMac('lan', ipStr, mac);
  }

  const allIpsByMac = new Map<string, string[]>();
  for (const [mac, set] of allIpsSetByMac) {
    allIpsByMac.set(mac, [...set]);
  }
  return { lanArpByMac, lanArpByIp, lanArpMacsByIp, allIpsByMac, macsByScopeIp };
}
