/**
 * Pure ARP indexing and override-enriched node-pusher helpers for topology assembly.
 */
import { isDeviceKind } from '../shared/deviceKinds.ts';
import { shortPortLabel } from '../shared/format.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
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

interface MergedNicMeta {
  readonly names: string[];
  readonly nameKeys: Set<string>;
  readonly aliases: string[];
  readonly aliasKeys: Set<string>;
}

function addUniqueText(
  list: string[],
  seen: Set<string>,
  raw: string | null | undefined,
  skipValue: string | null | undefined
): void {
  const val = raw?.trim();
  if (!val || (skipValue && val === skipValue.trim())) return;
  const key = val.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(val);
}

function recordNicMeta(map: Map<string, MergedNicMeta>, node: TopologyNode): void {
  if (!node.ip) return;
  let entry = map.get(node.ip);
  if (!entry) {
    entry = { names: [], nameKeys: new Set(), aliases: [], aliasKeys: new Set() };
    map.set(node.ip, entry);
  }
  addUniqueText(entry.names, entry.nameKeys, node.name, node.ip);
  addUniqueText(entry.aliases, entry.aliasKeys, node.alias, node.ip);
}

function resolveMergedNicLabels(
  n: TopologyNode,
  nicMetaByIp: ReadonlyMap<string, MergedNicMeta>
): { readonly name?: string; readonly alias?: string } {
  if (!n.is_hypervisor || !n.ip) return {};
  const nicMeta = nicMetaByIp.get(n.ip);
  if (!nicMeta) return {};
  const mergedName = !n.custom_name && nicMeta.names.length > 0 ? nicMeta.names.join(' · ') : '';
  const mergedAlias = nicMeta.aliases.length > 0 ? nicMeta.aliases.join(' · ') : '';
  return {
    ...(mergedName && mergedName !== n.name ? { name: mergedName } : {}),
    ...(mergedAlias && mergedAlias !== (n.alias ?? '') ? { alias: mergedAlias } : {})
  };
}

function enrichNodeWithHypervisorMeta(
  n: TopologyNode,
  nodeById: ReadonlyMap<string, TopologyNode>,
  linkByTarget: ReadonlyMap<string, TopologyLink>,
  uplinkPortsByIp: ReadonlyMap<string, ReadonlySet<string>>,
  nicMetaByIp: ReadonlyMap<string, MergedNicMeta>
): TopologyNode {
  const incoming = linkByTarget.get(n.id);
  if (!incoming) return n;
  const parent = nodeById.get(incoming.source);
  const isParentVirtualHost =
    (parent?.type === 'hub' && parent.hub_kind === 'virtual_host') ||
    parent?.is_hypervisor === true;
  const rawPort =
    incoming.label?.trim() ||
    (isParentVirtualHost ? linkByTarget.get(parent.id)?.label?.trim() : '');
  const uplinkPort = rawPort ? shortPortLabel(rawPort) : undefined;
  const hvPortsSet = n.is_hypervisor && n.ip ? uplinkPortsByIp.get(n.ip) : undefined;
  const uplinkPorts = hvPortsSet && hvPortsSet.size > 0 ? [...hvPortsSet].sort() : undefined;
  const hvId = isParentVirtualHost && !n.hypervisor_id ? parent.id : undefined;
  const hvName = isParentVirtualHost && !n.hypervisor_name ? parent.name : undefined;
  const nicLabels = resolveMergedNicLabels(n, nicMetaByIp);
  if (!uplinkPort && !uplinkPorts && !hvId && !hvName && !nicLabels.name && !nicLabels.alias) {
    return n;
  }
  return {
    ...n,
    ...nicLabels,
    ...(uplinkPort ? { uplink_port: uplinkPort } : {}),
    ...(uplinkPorts ? { uplink_ports: uplinkPorts } : {}),
    ...(hvId ? { hypervisor_id: hvId } : {}),
    ...(hvName ? { hypervisor_name: hvName } : {})
  };
}

export function enrichHypervisorAndUplinkPorts(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): TopologyNode[] {
  const placedHypervisorIps = new Set<string>();
  const nicMetaByIp = new Map<string, MergedNicMeta>();
  const dedupedNodes: TopologyNode[] = [];
  for (const n of nodes) {
    if (n.is_hypervisor && n.ip && n.id.startsWith('host:')) {
      placedHypervisorIps.add(n.ip);
    }
  }
  for (const n of nodes) {
    if (n.is_hypervisor && n.ip && placedHypervisorIps.has(n.ip)) {
      recordNicMeta(nicMetaByIp, n);
    }
    // Drop secondary arp:* cards belonging to an already-placed physical hypervisor IP (e.g. second NIC).
    if (n.is_hypervisor && n.ip && n.id.startsWith('arp:') && placedHypervisorIps.has(n.ip)) {
      continue;
    }
    dedupedNodes.push(n);
  }
  const nodeById = new Map<string, TopologyNode>(dedupedNodes.map((n) => [n.id, n]));
  const linkByTarget = new Map<string, TopologyLink>();
  for (const l of links) {
    if (!linkByTarget.has(l.target)) linkByTarget.set(l.target, l);
  }
  const uplinkPortsByIp = new Map<string, Set<string>>();
  for (const n of nodes) {
    if (!n.is_hypervisor || !n.ip) continue;
    const rawPort = linkByTarget.get(n.id)?.label?.trim();
    if (!rawPort || rawPort.toLowerCase() === 'snmpv3') continue;
    let set = uplinkPortsByIp.get(n.ip);
    if (!set) {
      set = new Set<string>();
      uplinkPortsByIp.set(n.ip, set);
    }
    set.add(shortPortLabel(rawPort));
  }
  return dedupedNodes.map((n) =>
    enrichNodeWithHypervisorMeta(n, nodeById, linkByTarget, uplinkPortsByIp, nicMetaByIp)
  );
}
