/**
 * Pure ARP indexing and override-enriched node-pusher helpers for topology assembly.
 */
import { isDeviceKind } from '../shared/deviceKinds.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyNode } from '../shared/types.ts';
import { detectVmNicVendor } from '../shared/vmVendor.ts';
import { isIpInCidr, type Settings } from './config.ts';
import type { DbNodeOverride } from './db.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { OuiResolver } from './portClassifier.ts';

export interface LanArpIndex {
  readonly lanArpByMac: Map<string, string>;
  readonly lanArpByIp: Map<string, string>;
  readonly allIpsByMac: Map<string, string[]>;
}

export function collectLanArp(
  routers: readonly ManagedDevice[],
  localArpRows: ReadonlyArray<{ readonly ip: string; readonly mac: string }> | undefined,
  lanCidrs: Settings['lanCidrs']
): LanArpIndex {
  const lanArpByMac = new Map<string, string>();
  const allIpsSetByMac = new Map<string, Set<string>>();
  const lanArpByIp = new Map<string, string>();
  const recordArp = (ipRaw: string, macRaw: string): void => {
    const ipStr = ipRaw.trim();
    const mac = normalizeMac(macRaw);
    if (!ipStr || !mac) return;
    if (!lanCidrs.some((c) => isIpInCidr(ipStr, c))) return;
    lanArpByMac.set(mac, ipStr);
    lanArpByIp.set(ipStr, mac);
    let set = allIpsSetByMac.get(mac);
    if (!set) {
      set = new Set<string>();
      allIpsSetByMac.set(mac, set);
    }
    set.add(ipStr);
  };
  for (const r of routers) {
    for (const row of r.topo?.arp ?? []) recordArp(row.ip, row.mac);
  }
  for (const row of localArpRows ?? []) recordArp(row.ip, row.mac);
  const allIpsByMac = new Map<string, string[]>();
  for (const [mac, set] of allIpsSetByMac) {
    allIpsByMac.set(mac, [...set]);
  }
  return { lanArpByMac, lanArpByIp, allIpsByMac };
}

export function createNodePusher(
  seen: Set<string>,
  nodes: TopologyNode[],
  nodeOverrides: ReadonlyMap<string, DbNodeOverride> | undefined,
  oui: OuiResolver
): (node: TopologyNode) => void {
  return (node: TopologyNode): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    const ov = nodeOverrides?.get(node.id);
    const customName = ov?.display_name?.trim() || undefined;
    const isCritical = ov?.critical === true;
    const ignoreAlerts = ov?.ignore_alerts === true;
    const iconKind = ov?.icon_kind && isDeviceKind(ov.icon_kind) ? ov.icon_kind : undefined;
    const resolvedVendor =
      node.vendor ?? (node.mac ? (oui.lookup(node.mac) ?? undefined) : undefined);
    const addVendor = resolvedVendor !== undefined && resolvedVendor !== node.vendor;
    const vmNicVendor =
      node.vm_nic_vendor ??
      (node.type === 'host' || node.type === 'wifi_client'
        ? detectVmNicVendor(resolvedVendor, node.mac)
        : 'unknown');
    const addVmVendor = vmNicVendor !== 'unknown' && node.vm_nic_vendor !== vmNicVendor;
    const hypervisorName = ov?.hypervisor_name?.trim() || undefined;
    const vmNotes = ov?.notes?.trim() || undefined;
    if (
      !customName &&
      !isCritical &&
      !ignoreAlerts &&
      !addVendor &&
      !iconKind &&
      !addVmVendor &&
      !hypervisorName &&
      !vmNotes
    ) {
      nodes.push(node);
      return;
    }
    const realName = node.real_name ?? node.name;
    nodes.push({
      ...node,
      ...(customName ? { name: customName, custom_name: customName, real_name: realName } : {}),
      ...(isCritical ? { critical: true } : {}),
      ...(ignoreAlerts ? { ignore_alerts: true } : {}),
      ...(iconKind ? { icon_kind: iconKind } : {}),
      ...(addVendor ? { vendor: resolvedVendor } : {}),
      ...(addVmVendor ? { vm_nic_vendor: vmNicVendor } : {}),
      ...(hypervisorName ? { hypervisor_name: hypervisorName } : {}),
      ...(vmNotes ? { vm_notes: vmNotes } : {})
    });
  };
}
