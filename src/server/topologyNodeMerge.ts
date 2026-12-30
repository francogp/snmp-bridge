/**
 * Node override enrichment, deduplication merging, and pusher helpers for topology assembly.
 */
import { buildIpMacPairs } from '../shared/deviceIdentity.ts';
import { isDeviceKind } from '../shared/deviceKinds.ts';
import type { LocationMeta } from '../shared/locations.ts';
import { mergeLinkedMacs, normalizeMac } from '../shared/mac.ts';
import {
  DEFAULT_NODE_NAME_ORDER,
  type NodeNameSource,
  resolveDisplayNodeName
} from '../shared/nodeDisplayName.ts';
import type { IpMacPair, TopologyNode } from '../shared/types.ts';
import { detectVmNicVendor } from '../shared/vmVendor.ts';
import type { DbNodeOverride } from './db.ts';
import type { OuiResolver } from './portClassifier.ts';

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

function resolveOverrideVendorFields(
  node: TopologyNode,
  oui: OuiResolver
): { readonly vendor?: string | null; readonly vm_nic_vendor?: TopologyNode['vm_nic_vendor'] } {
  const resolvedVendor =
    node.vendor ?? (node.mac ? (oui.lookup(node.mac) ?? undefined) : undefined);
  const addVendor = resolvedVendor !== undefined && resolvedVendor !== node.vendor;
  const vmNicVendor =
    node.vm_nic_vendor ??
    (node.type === 'host' || node.type === 'wifi_client'
      ? detectVmNicVendor(resolvedVendor, node.mac)
      : 'unknown');
  const addVmVendor = vmNicVendor !== 'unknown' && node.vm_nic_vendor !== vmNicVendor;
  return {
    ...(addVendor ? { vendor: resolvedVendor } : {}),
    ...(addVmVendor ? { vm_nic_vendor: vmNicVendor } : {})
  };
}

function enrichNodeForPush(
  node: TopologyNode,
  nodeOverrides: ReadonlyMap<string, DbNodeOverride> | undefined,
  locationMetaMap: ReadonlyMap<number, LocationMeta> | undefined,
  oui: OuiResolver,
  nameOrder: readonly NodeNameSource[]
): TopologyNode {
  const ov = nodeOverrides?.get(node.id);
  const locMeta =
    ov?.location_id !== null && ov?.location_id !== undefined
      ? locationMetaMap?.get(ov.location_id)
      : undefined;
  const customName = ov?.display_name?.trim() || undefined;
  const nameSource = ov?.name_source && ov.name_source !== 'auto' ? ov.name_source : undefined;
  const iconKind = ov?.icon_kind && isDeviceKind(ov.icon_kind) ? ov.icon_kind : undefined;
  const hypervisorName = ov?.hypervisor_name?.trim() || undefined;
  const vmNotes = ov?.notes?.trim() || undefined;
  const enriched: TopologyNode = {
    ...node,
    ...(customName ? { custom_name: customName } : {}),
    ...(nameSource ? { name_source: nameSource } : {}),
    saved: ov?.saved === true,
    alert_mode: ov?.alert_mode ?? 'normal',
    ...(ov?.wol_enabled === true ? { wol_enabled: true } : {}),
    ...(ov?.ignore_label_drift === true ? { ignore_label_drift: true } : {}),
    ...(locMeta
      ? {
          location_id: locMeta.id,
          location_name: locMeta.name,
          location_parent_name: locMeta.parent_name,
          location_path: locMeta.path
        }
      : {}),
    ...(node.type === 'router' ? { detect_intruders: ov?.detect_intruders === true } : {}),
    ...(iconKind ? { icon_kind: iconKind } : {}),
    ...resolveOverrideVendorFields(node, oui),
    ...(hypervisorName ? { hypervisor_name: hypervisorName } : {}),
    ...(vmNotes ? { vm_notes: vmNotes } : {})
  };
  return {
    ...enriched,
    name: resolveDisplayNodeName(enriched, nameOrder)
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
  | 'sys_descr'
  | 'host_name'
  | 'router_comment'
  | 'name_source'
  | 'cpu_pct'
  | 'mem_used_pct'
  | 'temp_c'
  | 'hdd_temp_c'
  | 'fan_rpm'
  | 'uptime_sec'
  | 'storage_used_pct'
  | 'storage'
>;

function pickHostName(winner: TopologyNode, loser: TopologyNode): string | undefined {
  const winnerHost = winner.host_name?.trim() || '';
  const winnerCustom = winner.custom_name?.trim() || '';
  const loserHost = loser.host_name?.trim() || '';
  const loserCustom = loser.custom_name?.trim() || '';
  if (winnerHost.length > 0 && winnerHost !== winnerCustom) return winner.host_name ?? undefined;
  if (loserHost.length > 0 && loserHost !== loserCustom) return loser.host_name ?? undefined;
  return winner.host_name ?? undefined;
}

function mergeFallbackMetrics(winner: TopologyNode, loser: TopologyNode): FallbackMetricFields {
  const serial = pickFallback(winner.serial_number, loser.serial_number);
  const sysDescr = pickFallback(winner.sys_descr, loser.sys_descr);
  const hostName = pickHostName(winner, loser);
  const routerComment = pickFallback(winner.router_comment, loser.router_comment);
  const nameSource = pickFallback(winner.name_source, loser.name_source);
  const cpu = pickFallback(winner.cpu_pct, loser.cpu_pct);
  const mem = pickFallback(winner.mem_used_pct, loser.mem_used_pct);
  const temp = pickFallback(winner.temp_c, loser.temp_c);
  const hddTemp = pickFallback(winner.hdd_temp_c, loser.hdd_temp_c);
  const fan = pickFallback(winner.fan_rpm, loser.fan_rpm);
  const uptime = pickFallback(winner.uptime_sec, loser.uptime_sec);
  const storagePct = pickFallback(winner.storage_used_pct, loser.storage_used_pct);
  const storage = pickFallback(winner.storage, loser.storage);
  return {
    ...(serial !== undefined ? { serial_number: serial } : {}),
    ...(sysDescr !== undefined ? { sys_descr: sysDescr } : {}),
    ...(hostName !== undefined ? { host_name: hostName } : {}),
    ...(routerComment !== undefined ? { router_comment: routerComment } : {}),
    ...(nameSource !== undefined ? { name_source: nameSource } : {}),
    ...(cpu !== undefined ? { cpu_pct: cpu } : {}),
    ...(mem !== undefined ? { mem_used_pct: mem } : {}),
    ...(temp !== undefined ? { temp_c: temp } : {}),
    ...(hddTemp !== undefined ? { hdd_temp_c: hddTemp } : {}),
    ...(fan !== undefined ? { fan_rpm: fan } : {}),
    ...(uptime !== undefined ? { uptime_sec: uptime } : {}),
    ...(storagePct !== undefined ? { storage_used_pct: storagePct } : {}),
    ...(storage !== undefined ? { storage } : {})
  };
}

function mergeHostSource(winner: TopologyNode, loser: TopologyNode): string | undefined {
  const ls = loser.source;
  if (!ls || winner.type !== 'host') return undefined;
  const statsSuffix = ls.includes('snmpv3')
    ? 'snmpv3'
    : ls.includes('win_exporter')
      ? 'win_exporter'
      : null;
  if (!statsSuffix) return undefined;
  const ws = winner.source;
  if (ws?.includes(statsSuffix)) return undefined;
  return ws ? `${ws}+${statsSuffix}` : statsSuffix;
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
  incoming: TopologyNode,
  nameOrder: readonly NodeNameSource[]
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
  const mergedIp = winner.ip ?? loser.ip;
  const mergedSource = mergeHostSource(winner, loser);
  const pairs = buildIpMacPairs(mergedIp ?? null, winner.mac, [
    ...collectSeedPairs(winner),
    ...collectSeedPairs(loser)
  ]);
  const allIps = mergeAllIps(winner, loser);

  const merged: TopologyNode = {
    ...winner,
    ...(typeof mergedIp === 'string' && mergedIp !== winner.ip ? { ip: mergedIp } : {}),
    ...(mergedSource ? { source: mergedSource } : {}),
    ...(allIps ? { all_ips: allIps } : {}),
    ...(pairs ? { ip_mac_pairs: pairs } : {}),
    ...(mergedLinked ? { linked_macs: mergedLinked } : {}),
    ...mergeFallbackMetrics(winner, loser)
  };
  return {
    node: { ...merged, name: resolveDisplayNodeName(merged, nameOrder) },
    promoted
  };
}

export function createNodePusher(
  seen: Set<string>,
  nodes: TopologyNode[],
  nodeOverrides: ReadonlyMap<string, DbNodeOverride> | undefined,
  oui: OuiResolver,
  locationMetaMap?: ReadonlyMap<number, LocationMeta>,
  nameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER
): (node: TopologyNode) => boolean {
  const indexById = new Map<string, number>();
  return (node: TopologyNode): boolean => {
    const enriched = enrichNodeForPush(node, nodeOverrides, locationMetaMap, oui, nameOrder);
    if (seen.has(node.id)) {
      const idx = indexById.get(node.id);
      if (idx !== undefined && nodes[idx]) {
        const merged = mergeNodes(nodes[idx], enriched, nameOrder);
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
