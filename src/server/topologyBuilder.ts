/**
 * Multi-device tree inference and topology payload assembly helpers.
 */
import { createHash } from 'node:crypto';

import { buildIpMacPairs } from '../shared/deviceIdentity.ts';
import { resolveNearestRouterIntruders } from '../shared/intruder.ts';
import {
  type DhcpConflictEntry,
  type IpMacObservation,
  detectIpConflicts
} from '../shared/ipConflicts.ts';
import { normalizeMac } from '../shared/mac.ts';
import {
  type CollectorStatus,
  type DiscoveryProgress,
  type IpMacPair,
  isRetainedState,
  type MeshAp,
  type MeshClient,
  type TopologyLink,
  type TopologyNode,
  type TopologyPayload
} from '../shared/types.ts';
import type { Settings } from './config.ts';
import type {
  CameraHistoryEntry,
  DbNodeIdentity,
  DbNodeOverride,
  DbOfflineNode,
  DbPortAnchor
} from './db.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { collapseLaaFdbDuplicates, seedExplicitLinkedMacs } from './mloCorrelation.ts';
import type { NvrPayload } from './nvrClient.ts';
import type { PrinterDataEntry } from './pollerPrinterCollector.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { OuiResolver } from './portClassifier.ts';
import type { RouterWifiClient } from './routerWifi.ts';
import type { LldpNeighbor } from './snmpTypes.ts';
import {
  collectLanArp,
  createNodePusher,
  enrichHypervisorAndUplinkPorts,
  resolveEndpointNodeId
} from './topologyAssembly.ts';
import {
  appendAnchoredHosts,
  appendArpFallbackHosts,
  appendNvrNodes,
  appendRouterNodes,
  appendSwitchNodes,
  appendWifiNodes,
  extractHostFromSetting,
  type HostBuildCtx,
  MAX_STALE_MISSES,
  type PortLinkCtx
} from './topologyNodes.ts';
import { applyPrinterEnrichment } from './topologyPrinter.ts';
import { appendRetainedOfflineNodes } from './topologyRetained.ts';
import {
  buildUniqueNameToId,
  inferMultiDeviceTree,
  type ParentTuple,
  type TreeDeviceInput,
  WAN_NAME_RE
} from './topologyTree.ts';
export { inferMultiDeviceTree, type TreeDeviceInput, WAN_NAME_RE };

const ETAG_HEX_LEN = 16;
const MS_PER_SECOND = 1000;

export interface TopologyBuildInput {
  readonly settings: Settings;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly lldpById: ReadonlyMap<string, readonly LldpNeighbor[]>;
  readonly lastParents: Map<string, readonly [string, string | null, string | null]>;
  readonly oui: OuiResolver;
  readonly nvrData: NvrPayload | null;
  readonly nvrLastErr: string | null;
  readonly cameraHistory?: ReadonlyMap<string, CameraHistoryEntry>;
  readonly wifiData: {
    readonly aps: readonly MeshAp[];
    readonly clients: readonly MeshClient[];
    readonly stale: boolean;
  };
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly routerWifiClients?: ReadonlyMap<string, RouterWifiClient>;
  readonly hostSnmpStats?: ReadonlyMap<string, Record<string, unknown>>;
  readonly winHostData?: ReadonlyMap<string, Record<string, unknown>>;
  readonly printerData?: ReadonlyMap<string, PrinterDataEntry>;
  readonly printerCollectorStatus?: CollectorStatus;
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>;
  readonly portAnchors?: ReadonlyMap<string, DbPortAnchor>;
  readonly dhcpConflicts?: readonly DhcpConflictEntry[];
  readonly ipMacHistory?: ReadonlyMap<string, readonly IpMacObservation[]>;
  readonly lastKnownNodes?: ReadonlyMap<string, TopologyNode>;
  readonly lastKnownLinks?: ReadonlyMap<string, TopologyLink>;
  readonly offlineNodes?: ReadonlyMap<string, DbOfflineNode>;
  readonly lastOnlineTs?: ReadonlyMap<string, number>;
  readonly offlineRetentionHours?: number;
  readonly nowTs?: number;
  readonly localArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>;
  readonly freshLocalArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>;
  readonly initialDiscoveryDone?: boolean;
  readonly discovery?: DiscoveryProgress;
}

function collectManualLinkedMacsByNodeId(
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

function isAnchorPortHijacked(
  sw: ManagedDevice,
  mac: string,
  ifIndex: number,
  managedMacs: ReadonlySet<string>
): boolean {
  if (sw.last_ok_ts === null || sw.miss_count >= MAX_STALE_MISSES) return false;
  const isPortUp =
    sw.role === 'router'
      ? sw.metrics?.interfaces?.find((it) => it.if_index === ifIndex)?.status === 'up'
      : sw.metrics?.ports?.find((p) => p.if_index === ifIndex)?.status === 'up';
  if (!isPortUp) return false;
  const otherMacs = new Set<string>();
  let hasSelf = false;
  for (const row of sw.topo?.fdb ?? []) {
    if (row.if_index !== ifIndex || managedMacs.has(row.mac)) continue;
    if (row.mac === mac) {
      hasSelf = true;
      continue;
    }
    otherMacs.add(row.mac);
  }
  return !hasSelf && otherMacs.size === 1;
}

function collectInvalidatedAnchorMacs(
  input: TopologyBuildInput,
  managedMacs: ReadonlySet<string>,
  anchorDeletes: Set<string>
): Set<string> {
  const invalidated = new Set<string>();
  if (!input.portAnchors?.size || input.wifiData.stale) return invalidated;

  const activeWifiMacs = new Set<string>();
  for (const cl of input.wifiData.clients) {
    const m = normalizeMac(cl.mac);
    if (m) activeWifiMacs.add(m);
  }
  for (const m of input.routerWifiClients?.keys() ?? []) {
    const nm = normalizeMac(m);
    if (nm) activeWifiMacs.add(nm);
  }

  for (const [rawMac, anchor] of input.portAnchors) {
    const mac = normalizeMac(rawMac);
    if (!mac) continue;
    const sw = input.devices.get(anchor.switch_id);
    if (
      activeWifiMacs.has(mac) ||
      (sw && isAnchorPortHijacked(sw, mac, anchor.if_index, managedMacs))
    ) {
      invalidated.add(mac);
      anchorDeletes.add(mac);
    }
  }
  return invalidated;
}

export interface PortAnchorMutations {
  readonly upserts: DbPortAnchor[];
  readonly deletes: string[];
}

function seedInitialPlacedMacs(
  input: TopologyBuildInput,
  managedMacs: ReadonlySet<string>,
  lanArpByIp: ReadonlyMap<string, string>
): { placedMacs: Set<string>; apMacs: Set<string> } {
  const placedMacs = new Set<string>(managedMacs);
  const nvrHostKey = extractHostFromSetting(input.settings.nvrHost);
  if (input.nvrData && nvrHostKey) {
    const nvrMac = lanArpByIp.get(nvrHostKey);
    if (nvrMac) placedMacs.add(nvrMac);
  }
  const apMacs = new Set<string>();
  for (const ap of input.wifiData.aps) {
    const apMac = normalizeMac(ap.mac) ?? (ap.ip ? (lanArpByIp.get(ap.ip) ?? null) : null);
    if (apMac) {
      apMacs.add(apMac);
      placedMacs.add(apMac);
    }
  }
  return { placedMacs, apMacs };
}

function enrichAndPersistParentMap(
  routers: readonly ManagedDevice[],
  switches: readonly ManagedDevice[],
  lanArpByIp: ReadonlyMap<string, string>,
  input: TopologyBuildInput
): {
  managedMacs: Set<string>;
  parentMap: Map<string, ParentTuple>;
  depthMap: Map<string, number>;
} {
  const managedMacs = new Set<string>();
  for (const d of [...routers, ...switches]) {
    const arpMac = lanArpByIp.get(d.ip);
    if (arpMac) d.macs.add(arpMac);
    for (const m of d.macs) managedMacs.add(m);
  }
  const { parentMap, depthMap } = inferMultiDeviceTree(
    routers,
    switches,
    input.lldpById,
    input.lastParents
  );
  for (const [sid, [pid, pp, cp, ev]] of parentMap) {
    if (ev !== 'wan_arp') input.lastParents.set(sid, [pid, pp, cp]);
  }
  return { managedMacs, parentMap, depthMap };
}

function buildIpOwnershipIndices(
  devices: Iterable<ManagedDevice>,
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): {
  readonly managedIpToId: Map<string, string>;
  readonly dhcpOwnerNodesByIp: Map<string, Set<string>>;
} {
  const managedIpToId = new Map<string, string>();
  for (const dev of devices) {
    if (dev.ip) managedIpToId.set(dev.ip, dev.id);
    for (const altIp of dev.alt_ips ?? []) {
      if (altIp) managedIpToId.set(altIp, dev.id);
    }
  }
  const dhcpOwnerNodesByIp = new Map<string, Set<string>>();
  for (const [mac, lease] of dhcpLeases) {
    if (!lease.ip || lease.disabled || lease.invalid) continue;
    const ownerId = resolveEndpointNodeId(mac, nodeIdentities);
    let set = dhcpOwnerNodesByIp.get(lease.ip);
    if (!set) {
      set = new Set<string>();
      dhcpOwnerNodesByIp.set(lease.ip, set);
    }
    set.add(ownerId);
  }
  return { managedIpToId, dhcpOwnerNodesByIp };
}

export function buildTopologyPayload(input: TopologyBuildInput): {
  payload: TopologyPayload;
  json: Buffer;
  etag: string;
  portAnchorMutations: PortAnchorMutations;
} {
  const routers = [...input.devices.values()].filter((d) => d.role === 'router');
  const switches = [...input.devices.values()].filter((d) => d.role === 'switch');
  const { lanArpByMac, lanArpByIp, lanArpMacsByIp, allIpsByMac, macsByScopeIp } = collectLanArp(
    routers,
    input.localArpRows,
    input.settings.lanCidrs,
    input.freshLocalArpRows
  );
  const { managedMacs, parentMap, depthMap } = enrichAndPersistParentMap(
    routers,
    switches,
    lanArpByIp,
    input
  );
  const nodes: TopologyNode[] = [];
  const links: TopologyLink[] = [];
  const seen = new Set<string>();
  const { placedMacs, apMacs } = seedInitialPlacedMacs(input, managedMacs, lanArpByIp);
  const anchorUpserts = new Map<string, DbPortAnchor>();
  const anchorDeletes = new Set<string>();
  const pushNode = createNodePusher(seen, nodes, input.nodeOverrides, input.oui);

  const { managedIpToId, dhcpOwnerNodesByIp } = buildIpOwnershipIndices(
    input.devices.values(),
    input.dhcpLeases,
    input.nodeIdentities
  );
  const ctx: HostBuildCtx = {
    input,
    allIpsByMac,
    lanArpByMac,
    lanArpMacsByIp,
    managedIpToId,
    dhcpOwnerNodesByIp
  };
  const managedNameToId = buildUniqueNameToId(input.devices.values());
  const nvrLinkCtx: PortLinkCtx = {
    switches,
    routers,
    managedMacs,
    depthMap,
    defaultParentId: switches[0]?.id ?? routers[0]?.id,
    managedNameToId
  };
  const wifiLinkCtx: PortLinkCtx = {
    switches,
    routers,
    managedMacs,
    depthMap,
    defaultParentId: routers[0]?.id,
    managedNameToId
  };
  const linkedByPrimary = seedExplicitLinkedMacs(
    input.wifiData.clients,
    input.routerWifiClients,
    placedMacs,
    input.nodeIdentities
  );
  appendRouterNodes(routers, parentMap, ctx, pushNode, links);
  const natIsolatedNodeIds = appendWifiNodes(
    input,
    ctx,
    wifiLinkCtx,
    lanArpByIp,
    placedMacs,
    nodes,
    pushNode,
    links
  );
  appendSwitchNodes(
    switches,
    routers,
    parentMap,
    depthMap,
    managedMacs,
    managedNameToId,
    ctx,
    placedMacs,
    pushNode,
    links,
    apMacs,
    anchorUpserts,
    input.nowTs
  );
  const invalidatedAnchors = collectInvalidatedAnchorMacs(input, managedMacs, anchorDeletes);
  appendAnchoredHosts(
    ctx,
    input.portAnchors,
    invalidatedAnchors,
    managedMacs,
    placedMacs,
    pushNode,
    links
  );
  appendNvrNodes(input, nvrLinkCtx, lanArpByIp, placedMacs, pushNode, links);
  appendArpFallbackHosts(routers, ctx, placedMacs, pushNode, links);
  appendRetainedOfflineNodes(
    { ...input, placedMacs },
    seen,
    nodes,
    links,
    routers[0]?.id ?? switches[0]?.id
  );

  const SECONDS_PER_HOUR = 3600;
  const retentionHrs = input.offlineRetentionHours ?? input.settings.offlineRetentionHours;
  const correlated = collapseLaaFdbDuplicates(nodes, links, linkedByPrimary);
  const manualLinkedByNodeId = collectManualLinkedMacsByNodeId(input.nodeIdentities);
  const enrichedNodes = enrichHypervisorAndUplinkPorts(correlated.nodes, correlated.links).map(
    (node) => {
      const offline = input.offlineNodes?.get(node.id);
      const lastSeen =
        input.lastOnlineTs?.get(node.id) ??
        offline?.last_online_ts ??
        (node.status === 'up' ? (input.nowTs ?? null) : null);
      const retained = isRetainedState(node.saved ?? false, node.alert_mode ?? 'normal');
      const deleteAt =
        offline && retentionHrs > 0 && !retained
          ? offline.offline_since_ts + retentionHrs * SECONDS_PER_HOUR
          : null;

      // Consolidate all_ips and ip_mac_pairs across [primaryMac, ...linked_macs]
      const primaryMac = normalizeMac(node.mac);
      const extraPairs: IpMacPair[] = node.ip_mac_pairs ? [...node.ip_mac_pairs] : [];
      const macSet = new Set<string>();
      if (primaryMac) macSet.add(primaryMac);
      for (const m of node.linked_macs ?? []) {
        const nm = normalizeMac(m);
        if (nm) macSet.add(nm);
      }
      const allIpSet = new Set<string>();
      if (node.ip) allIpSet.add(node.ip);
      for (const ip of node.all_ips ?? []) allIpSet.add(ip);
      for (const m of macSet) {
        for (const ip of allIpsByMac.get(m) ?? []) {
          allIpSet.add(ip);
          extraPairs.push({ ip, mac: m });
        }
      }
      const consolidatedPairs = buildIpMacPairs(node.ip, node.mac, extraPairs);
      const consolidatedAllIps = allIpSet.size > 1 ? [...allIpSet] : node.all_ips;
      const manualMacs = manualLinkedByNodeId.get(node.id);

      return {
        ...node,
        ...(consolidatedAllIps ? { all_ips: consolidatedAllIps } : {}),
        ...(consolidatedPairs ? { ip_mac_pairs: consolidatedPairs } : {}),
        ...(manualMacs ? { manual_linked_macs: manualMacs } : {}),
        ...(lastSeen !== null ? { last_seen_ts: lastSeen } : {}),
        ...(deleteAt !== null ? { delete_at_ts: deleteAt } : {})
      };
    }
  );
  const validNodeIds = new Set(enrichedNodes.map((n) => n.id));
  const cleanLinks = correlated.links.filter(
    (l) => validNodeIds.has(l.source) && validNodeIds.has(l.target)
  );
  const enrichedWithPrinters = applyPrinterEnrichment(
    enrichedNodes,
    cleanLinks,
    input.printerData,
    input.nowTs ?? null,
    natIsolatedNodeIds
  );
  const nodesById = new Map<string, TopologyNode>(enrichedWithPrinters.nodes.map((n) => [n.id, n]));
  const conflictsByNode = detectIpConflicts({
    nowTs: input.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND),
    macsByScopeIp,
    ipMacHistory: input.ipMacHistory ?? new Map(),
    dhcpConflicts: input.dhcpConflicts ?? [],
    nodesById,
    resolveCanonicalNodeId: (mac) => resolveEndpointNodeId(mac, input.nodeIdentities)
  });
  const withConflicts = enrichedWithPrinters.nodes.map((node) => {
    const conflicts = conflictsByNode.get(node.id);
    return conflicts?.length ? { ...node, ip_conflicts: conflicts } : node;
  });
  const finalNodes = resolveNearestRouterIntruders(withConflicts, enrichedWithPrinters.links);

  const rOnline = routers.filter(
    (r) => r.last_ok_ts !== null && r.miss_count < MAX_STALE_MISSES
  ).length;
  const sOnline = switches.filter(
    (s) => s.last_ok_ts !== null && s.miss_count < MAX_STALE_MISSES
  ).length;

  const payload: TopologyPayload = {
    nodes: finalNodes,
    links: enrichedWithPrinters.links,
    collectors: {
      router: { online: rOnline > 0, online_count: rOnline, total_count: routers.length },
      switch: { online: sOnline > 0, online_count: sOnline, total_count: switches.length },
      ...(input.printerCollectorStatus ? { printer: input.printerCollectorStatus } : {}),
      ...(input.discovery ? { discovery: input.discovery } : {})
    },
    generated_at:
      input.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  };
  const serialized = JSON.stringify(payload);
  const etag = `"${createHash('sha256').update(serialized).digest('hex').slice(0, ETAG_HEX_LEN)}"`;
  return {
    payload,
    json: Buffer.from(serialized, 'utf8'),
    etag,
    portAnchorMutations: {
      upserts: [...anchorUpserts.values()],
      deletes: [...anchorDeletes]
    }
  };
}
