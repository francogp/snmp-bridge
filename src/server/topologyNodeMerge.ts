/**
 * Node override enrichment, deduplication merging, and pusher helpers for topology assembly.
 */
import { buildIpMacPairs } from '../shared/deviceIdentity.ts';
import { isDeviceKind } from '../shared/deviceKinds.ts';
import type { DeviceProfile } from '../shared/deviceProfiles.ts';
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
import { HOST_STATS_SOURCE_PRIORITY, mergeHardwareInventory } from './topologyNodeUtils.ts';

const HOST_STATS_TOKEN_SET: ReadonlySet<string> = new Set(HOST_STATS_SOURCE_PRIORITY);

function hasHostStatsToken(source: string | undefined): boolean {
  if (!source) return false;
  return source.split('+').some((tok) => HOST_STATS_TOKEN_SET.has(tok));
}

function nodeSourceRank(node: TopologyNode): number {
  if (node.type === 'host' && node.source?.startsWith('fdb')) return 4;
  if (
    node.type === 'host' &&
    node.source?.startsWith('anchored+') &&
    hasHostStatsToken(node.source)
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

function resolveOverrideHostDescMeta(
  node: TopologyNode,
  ov: DbNodeOverride | undefined
): { readonly approved_host_description?: string; readonly host_description_changed?: boolean } {
  const approvedDesc =
    ov?.approved_host_description !== undefined ? ov.approved_host_description : null;
  const observedPresent = node.host_description_present === true;
  const observedDesc = observedPresent ? (node.host_description ?? '').trim() : null;
  const changed =
    ov?.saved === true && approvedDesc !== null && observedPresent && observedDesc !== approvedDesc;
  return {
    ...(approvedDesc !== null ? { approved_host_description: approvedDesc } : {}),
    ...(changed ? { host_description_changed: true } : {})
  };
}

function enrichNodeForPush(
  node: TopologyNode,
  nodeOverrides: ReadonlyMap<string, DbNodeOverride> | undefined,
  locationMetaMap: ReadonlyMap<number, LocationMeta> | undefined,
  oui: OuiResolver,
  nameOrder: readonly NodeNameSource[],
  deviceProfilesById?: ReadonlyMap<string, DeviceProfile>
): TopologyNode {
  const ov = nodeOverrides?.get(node.id);
  const locMeta =
    ov?.location_id !== null && ov?.location_id !== undefined
      ? locationMetaMap?.get(ov.location_id)
      : undefined;
  const profileId = ov?.device_profile_id ?? null;
  const profile = profileId ? deviceProfilesById?.get(profileId) : undefined;
  const profileIconKind =
    profile?.icon_kind && isDeviceKind(profile.icon_kind) ? profile.icon_kind : null;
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
    ...(profileId
      ? { device_profile_id: profileId, device_profile_icon_kind: profileIconKind }
      : {}),
    ...resolveOverrideHostDescMeta(node, ov),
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
  | 'sys_contact'
  | 'host_description'
  | 'host_description_present'
  | 'approved_host_description'
  | 'host_description_changed'
  | 'load_avg'
  | 'model'
  | 'firmware_version'
  | 'hardware'
  | 'host_name'
  | 'router_comment'
  | 'name_source'
  | 'cpu_pct'
  | 'mem_used_pct'
  | 'memory_used_mb'
  | 'memory_avail_mb'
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

function mergeHostDescriptionFields(
  winner: TopologyNode,
  loser: TopologyNode
): Partial<FallbackMetricFields> {
  const winnerHasDesc = winner.host_description_present === true;
  const loserHasDesc = loser.host_description_present === true;
  const hostDesc = winnerHasDesc
    ? winner.host_description
    : loserHasDesc
      ? loser.host_description
      : pickFallback(winner.host_description, loser.host_description);
  const approvedDesc = winnerHasDesc
    ? winner.approved_host_description
    : loserHasDesc
      ? loser.approved_host_description
      : pickFallback(winner.approved_host_description, loser.approved_host_description);
  const hostDescChanged = winnerHasDesc
    ? winner.host_description_changed === true
    : loser.host_description_changed === true;
  return {
    ...(hostDesc !== undefined ? { host_description: hostDesc } : {}),
    ...(winnerHasDesc || loserHasDesc ? { host_description_present: true } : {}),
    ...(approvedDesc !== undefined ? { approved_host_description: approvedDesc } : {}),
    ...(hostDescChanged ? { host_description_changed: true } : {})
  };
}

function mergeStorageFields(
  winner: TopologyNode,
  loser: TopologyNode
): Partial<FallbackMetricFields> {
  const winnerHasStorage = Array.isArray(winner.storage) && winner.storage.length > 0;
  const winnerHasPct = typeof winner.storage_used_pct === 'number';
  const storage =
    winnerHasStorage || winnerHasPct
      ? winner.storage
      : Array.isArray(loser.storage) && loser.storage.length > 0
        ? loser.storage
        : pickFallback(winner.storage, loser.storage);
  const storagePct =
    winnerHasStorage || winnerHasPct ? winner.storage_used_pct : loser.storage_used_pct;
  return {
    ...(storagePct !== undefined ? { storage_used_pct: storagePct } : {}),
    ...(storage !== undefined ? { storage } : {})
  };
}

function pickDefined<K extends keyof FallbackMetricFields>(
  key: K,
  winner: TopologyNode,
  loser: TopologyNode
): Partial<FallbackMetricFields> {
  const val = pickFallback(winner[key], loser[key]);
  return val !== undefined ? { [key]: val } : {};
}

function mergeFallbackMetrics(winner: TopologyNode, loser: TopologyNode): FallbackMetricFields {
  const hostName = pickHostName(winner, loser);
  const hardware = mergeHardwareInventory(winner.hardware, loser.hardware);
  return {
    ...pickDefined('serial_number', winner, loser),
    ...pickDefined('sys_descr', winner, loser),
    ...pickDefined('sys_contact', winner, loser),
    ...mergeHostDescriptionFields(winner, loser),
    ...pickDefined('load_avg', winner, loser),
    ...pickDefined('model', winner, loser),
    ...pickDefined('firmware_version', winner, loser),
    ...(hardware !== undefined ? { hardware } : {}),
    ...(hostName !== undefined ? { host_name: hostName } : {}),
    ...pickDefined('router_comment', winner, loser),
    ...pickDefined('name_source', winner, loser),
    ...pickDefined('cpu_pct', winner, loser),
    ...pickDefined('mem_used_pct', winner, loser),
    ...pickDefined('memory_used_mb', winner, loser),
    ...pickDefined('memory_avail_mb', winner, loser),
    ...pickDefined('temp_c', winner, loser),
    ...pickDefined('hdd_temp_c', winner, loser),
    ...pickDefined('fan_rpm', winner, loser),
    ...pickDefined('uptime_sec', winner, loser),
    ...mergeStorageFields(winner, loser)
  };
}

function mergeHostSource(winner: TopologyNode, loser: TopologyNode): string | undefined {
  const ls = loser.source;
  if (!ls || winner.type !== 'host') return undefined;
  const winnerTokens = (winner.source ?? '')
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean);
  const loserTokens = ls
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean);
  const winnerStats = new Set(winnerTokens.filter((t) => HOST_STATS_TOKEN_SET.has(t)));
  const combinedStats = new Set(winnerStats);
  let added = false;
  for (const tok of loserTokens) {
    if (HOST_STATS_TOKEN_SET.has(tok) && !combinedStats.has(tok)) {
      combinedStats.add(tok);
      added = true;
    }
  }
  if (!added) return undefined;
  const prefixes = winnerTokens.filter((t) => !HOST_STATS_TOKEN_SET.has(t));
  const orderedStats = HOST_STATS_SOURCE_PRIORITY.filter((t) => combinedStats.has(t));
  return [...prefixes, ...orderedStats].join('+');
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
  nameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER,
  deviceProfilesById?: ReadonlyMap<string, DeviceProfile>
): (node: TopologyNode) => boolean {
  const indexById = new Map<string, number>();
  return (node: TopologyNode): boolean => {
    const enriched = enrichNodeForPush(
      node,
      nodeOverrides,
      locationMetaMap,
      oui,
      nameOrder,
      deviceProfilesById
    );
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
