/**
 * Pure ARP indexing and override-enriched node-pusher helpers for topology assembly.
 */
import {
  buildIpMacPairs,
  canonicalEndpointId,
  isEligiblePhysicalMac
} from '../shared/deviceIdentity.ts';
import { isDeviceKind } from '../shared/deviceKinds.ts';
import { shortPortLabel } from '../shared/format.ts';
import { mergeLinkedMacs, normalizeMac } from '../shared/mac.ts';
import type { IpMacPair, TopologyLink, TopologyNode } from '../shared/types.ts';
import { detectVmNicVendor } from '../shared/vmVendor.ts';
import { isIpInCidr, type Settings } from './config.ts';
import type { DbNodeIdentity, DbNodeOverride } from './db.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { OuiResolver } from './portClassifier.ts';

export function resolveEndpointNodeId(
  mac: string,
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): string {
  const norm = normalizeMac(mac);
  if (!norm) return canonicalEndpointId(mac);
  const ident = nodeIdentities?.get(`mac:${norm}`);
  return ident ? ident.node_id : canonicalEndpointId(norm);
}

export function collectManualLinkedMacsByNodeId(
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!nodeIdentities) return out;
  for (const ident of nodeIdentities.values()) {
    if (ident.id_type !== 'mac' || ident.source !== 'manual') continue;
    const mac = normalizeMac(ident.id_value);
    if (!mac) continue;
    const list = out.get(ident.node_id);
    if (list) list.push(mac);
    else out.set(ident.node_id, [mac]);
  }
  for (const list of out.values()) list.sort();
  return out;
}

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

export function setParentLink(links: TopologyLink[], link: TopologyLink): void {
  if (link.source === link.target) return;
  const idx = links.findIndex((l) => l.target === link.target);
  if (idx >= 0) {
    links[idx] = link;
  } else {
    links.push(link);
  }
}

function nodeSourceRank(node: TopologyNode): number {
  if (node.type === 'host' && node.source?.startsWith('fdb')) return 4;
  if (
    node.type === 'host' &&
    (node.source === 'anchored+snmpv3' || node.source === 'anchored+win_exporter')
  ) {
    return 3;
  }
  if (node.type === 'wifi_client') return 2;
  if (node.type === 'host' && (node.source === 'anchored+arp' || node.source === 'anchored_wol')) {
    return 1;
  }
  return 0;
}

function isPrimaryMacMatch(node: TopologyNode): boolean {
  if (!node.id.startsWith('dev:')) return false;
  const primaryMac = normalizeMac(node.id.slice('dev:'.length));
  const nodeMac = normalizeMac(node.mac);
  return primaryMac !== null && nodeMac === primaryMac;
}

function collectSeedPairs(node: TopologyNode): IpMacPair[] {
  const out: IpMacPair[] = [];
  if (node.ip_mac_pairs) out.push(...node.ip_mac_pairs);
  const mac = normalizeMac(node.mac);
  if (node.ip && mac) out.push({ ip: node.ip, mac });
  return out;
}

function enrichNodeForPush(
  node: TopologyNode,
  nodeOverrides: ReadonlyMap<string, DbNodeOverride> | undefined,
  oui: OuiResolver
): TopologyNode {
  const ov = nodeOverrides?.get(node.id);
  const customName = ov?.display_name?.trim() || undefined;
  const saved = ov?.saved === true;
  const alertMode = ov?.alert_mode ?? 'normal';
  const wolEnabled = ov?.wol_enabled === true;
  const isRouter = node.type === 'router';
  const detectIntruders = isRouter ? ov?.detect_intruders === true : false;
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
  const realName = node.real_name ?? node.name;
  return {
    ...node,
    ...(customName ? { name: customName, custom_name: customName, real_name: realName } : {}),
    saved,
    alert_mode: alertMode,
    ...(wolEnabled ? { wol_enabled: true } : {}),
    ...(isRouter ? { detect_intruders: detectIntruders } : {}),
    ...(iconKind ? { icon_kind: iconKind } : {}),
    ...(addVendor ? { vendor: resolvedVendor } : {}),
    ...(addVmVendor ? { vm_nic_vendor: vmNicVendor } : {}),
    ...(hypervisorName ? { hypervisor_name: hypervisorName } : {}),
    ...(vmNotes ? { vm_notes: vmNotes } : {})
  };
}

function pickFallback<T>(
  primary: T | null | undefined,
  secondary: T | null | undefined
): T | undefined {
  if (primary !== null && primary !== undefined) return primary;
  if (secondary !== null && secondary !== undefined) return secondary;
  return undefined;
}

type FallbackMetricFields = Pick<
  TopologyNode,
  | 'serial_number'
  | 'cpu_pct'
  | 'mem_used_pct'
  | 'temp_c'
  | 'fan_rpm'
  | 'storage_used_pct'
  | 'storage'
>;

function mergeFallbackMetrics(winner: TopologyNode, loser: TopologyNode): FallbackMetricFields {
  const serial = pickFallback(winner.serial_number, loser.serial_number);
  const cpu = pickFallback(winner.cpu_pct, loser.cpu_pct);
  const mem = pickFallback(winner.mem_used_pct, loser.mem_used_pct);
  const temp = pickFallback(winner.temp_c, loser.temp_c);
  const fan = pickFallback(winner.fan_rpm, loser.fan_rpm);
  const storagePct = pickFallback(winner.storage_used_pct, loser.storage_used_pct);
  const storage = pickFallback(winner.storage, loser.storage);
  return {
    ...(serial !== undefined ? { serial_number: serial } : {}),
    ...(cpu !== undefined ? { cpu_pct: cpu } : {}),
    ...(mem !== undefined ? { mem_used_pct: mem } : {}),
    ...(temp !== undefined ? { temp_c: temp } : {}),
    ...(fan !== undefined ? { fan_rpm: fan } : {}),
    ...(storagePct !== undefined ? { storage_used_pct: storagePct } : {}),
    ...(storage !== undefined ? { storage } : {})
  };
}

function mergeAllIps(winner: TopologyNode, loser: TopologyNode): readonly string[] | undefined {
  const allIpsSet = new Set<string>();
  if (winner.ip) allIpsSet.add(winner.ip);
  if (loser.ip) allIpsSet.add(loser.ip);
  for (const ip of winner.all_ips ?? []) allIpsSet.add(ip);
  for (const ip of loser.all_ips ?? []) allIpsSet.add(ip);
  return allIpsSet.size > 1 ? [...allIpsSet] : winner.all_ips;
}

function mergeNodes(
  existing: TopologyNode,
  incoming: TopologyNode
): { node: TopologyNode; promoted: boolean } {
  const exPrimary = isPrimaryMacMatch(existing);
  const inPrimary = isPrimaryMacMatch(incoming);
  const promoted =
    (inPrimary && !exPrimary) ||
    (inPrimary === exPrimary && nodeSourceRank(incoming) > nodeSourceRank(existing));
  const winner = promoted ? incoming : existing;
  const loser = promoted ? existing : incoming;

  const extraMacs = new Set<string>(loser.linked_macs ?? []);
  const loserMac = normalizeMac(loser.mac);
  const winnerMac = normalizeMac(winner.mac);
  if (loserMac && loserMac !== winnerMac) extraMacs.add(loserMac);
  const mergedLinked = mergeLinkedMacs(
    winner.linked_macs,
    extraMacs.size > 0 ? extraMacs : undefined
  );
  const pairs = buildIpMacPairs(winner.ip, winner.mac, [
    ...collectSeedPairs(winner),
    ...collectSeedPairs(loser)
  ]);
  const allIps = mergeAllIps(winner, loser);

  const merged: TopologyNode = {
    ...winner,
    ...(allIps ? { all_ips: allIps } : {}),
    ...(pairs ? { ip_mac_pairs: pairs } : {}),
    ...(mergedLinked ? { linked_macs: mergedLinked } : {}),
    ...mergeFallbackMetrics(winner, loser)
  };
  return { node: merged, promoted };
}

export function createNodePusher(
  seen: Set<string>,
  nodes: TopologyNode[],
  nodeOverrides: ReadonlyMap<string, DbNodeOverride> | undefined,
  oui: OuiResolver
): (node: TopologyNode) => boolean {
  const indexById = new Map<string, number>();
  return (node: TopologyNode): boolean => {
    const enriched = enrichNodeForPush(node, nodeOverrides, oui);
    if (seen.has(node.id)) {
      const idx = indexById.get(node.id);
      if (idx !== undefined && nodes[idx]) {
        const merged = mergeNodes(nodes[idx], enriched);
        nodes[idx] = merged.node;
        return merged.promoted;
      }
      return false;
    }
    seen.add(node.id);
    indexById.set(node.id, nodes.length);
    nodes.push(enriched);
    return true;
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
    if (n.is_hypervisor && n.ip && n.source?.startsWith('fdb')) {
      placedHypervisorIps.add(n.ip);
    }
  }
  for (const n of nodes) {
    if (n.is_hypervisor && n.ip && placedHypervisorIps.has(n.ip)) {
      recordNicMeta(nicMetaByIp, n);
    }
    // Drop secondary arp:* cards belonging to an already-placed physical hypervisor IP (e.g. second NIC).
    if (n.is_hypervisor && n.ip && n.source?.startsWith('arp') && placedHypervisorIps.has(n.ip)) {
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
