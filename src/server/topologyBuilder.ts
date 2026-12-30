/**
 * Multi-device tree inference and topology payload assembly helpers.
 */
import { createHash } from 'node:crypto';

import { buildIpMacPairs } from '../shared/deviceIdentity.ts';
import { normalizeTopologyPortKey } from '../shared/format.ts';
import { resolveNearestRouterIntruders } from '../shared/intruder.ts';
import { detectIpConflicts } from '../shared/ipConflicts.ts';
import { mergeLinkQuality, recalcUplinkEndpointQuality } from '../shared/linkQuality.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { SecurityAnomalyEvent } from '../shared/securityAnomalies.ts';
import { DEFAULT_THRESHOLDS, type ThresholdsConfig } from '../shared/thresholds.ts';
import {
  type IpMacPair,
  isRetainedState,
  type PortQualityMetrics,
  type TopologyLink,
  type TopologyNode,
  type TopologyPayload
} from '../shared/types.ts';
import type { DbPortAnchor } from './db.ts';
import { collapseLaaFdbDuplicates, seedExplicitLinkedMacs } from './mloCorrelation.ts';
import { detectMacSpoofAnomalies } from './securityAnomalyDetector.ts';
import { appendAnchoredHosts, appendArpFallbackHosts } from './topologyAnchoredHosts.ts';
import { collectLanArp } from './topologyAssembly.ts';
import {
  buildIpOwnershipIndices,
  collectInvalidatedAnchorMacs,
  enrichAndPersistParentMap,
  seedInitialPlacedMacs
} from './topologyBuilderHelpers.ts';
import {
  collectManualLinkedMacsByNodeId,
  resolveEndpointNodeId
} from './topologyEndpointHelpers.ts';
import { enrichHypervisorAndUplinkPorts } from './topologyHypervisorEnrich.ts';
import { createNodePusher } from './topologyNodeMerge.ts';
import type { HostBuildCtx } from './topologyNodes.ts';
import { MAX_STALE_MISSES } from './topologyNodeUtils.ts';
import { iterActiveAccessPorts, type PortLinkCtx } from './topologyPortLookup.ts';
import { applyPrinterEnrichment } from './topologyPrinter.ts';
import { appendRetainedOfflineNodes } from './topologyRetained.ts';
import { appendRouterNodes } from './topologyRouterNodes.ts';
import { appendSwitchNodes } from './topologySwitchNodes.ts';
import { inferMultiDeviceTree, type TreeDeviceInput } from './topologyTree.ts';
import { buildUniqueNameToId, WAN_NAME_RE } from './topologyTreeLabels.ts';
import { appendNvrNodes, appendWifiNodes } from './topologyWifiNvrNodes.ts';
export { inferMultiDeviceTree, type TreeDeviceInput, WAN_NAME_RE };

const ETAG_HEX_LEN = 16;
const MS_PER_SECOND = 1000;

import { type TopologyBuildInput } from './topologyBuildTypes.ts';
export type { TopologyBuildInput };

export interface PortAnchorMutations {
  readonly upserts: DbPortAnchor[];
  readonly deletes: string[];
}

export function buildTopologyPayload(input: TopologyBuildInput): {
  payload: TopologyPayload;
  json: Buffer;
  etag: string;
  portAnchorMutations: PortAnchorMutations;
  securityAnomalies: SecurityAnomalyEvent[];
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
  appendRouterNodes(routers, parentMap, ctx, pushNode, links, managedMacs, managedNameToId, apMacs);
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

  const { nodes: updatedNodes, links: enrichedLinks } = enrichManagedLinkQuality(
    finalNodes,
    enrichedWithPrinters.links,
    input.thresholdsConfig ?? DEFAULT_THRESHOLDS
  );

  const generatedAt =
    input.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  const securityAnomalies: SecurityAnomalyEvent[] = [];
  if (input.macFlapState) {
    const wifiClientMacs = new Set<string>();
    const lanIpByMac = new Map<string, string>();
    const apParentIds = new Set(
      enrichedLinks.filter((l) => l.source.startsWith('ap:')).map((l) => l.target)
    );
    const uplinkPortKeys = collectUplinkPortKeys(updatedNodes);
    for (const node of updatedNodes) {
      const mac = normalizeMac(node.mac);
      if (!mac) continue;
      if (node.ip && !lanIpByMac.has(mac)) lanIpByMac.set(mac, node.ip);
      if (('band' in node && node.band !== undefined) || apParentIds.has(node.id)) {
        wifiClientMacs.add(mac);
      }
    }
    const apMacs = new Set<string>(
      updatedNodes
        .filter((n) => n.type === 'ap')
        .map((n) => normalizeMac(n.mac))
        .filter((m): m is string => m !== null)
    );
    const nodeNamesById = new Map(updatedNodes.map((n) => [n.id, n.name]));
    const accessPorts = iterActiveAccessPorts(
      switches,
      depthMap,
      managedMacs,
      managedNameToId,
      routers,
      apMacs
    ).filter((p) => !uplinkPortKeys.has(`${p.sw.id}:${String(p.ifIdx)}`));
    securityAnomalies.push(
      ...detectMacSpoofAnomalies(input.macFlapState, {
        nowTsMs: generatedAt * MS_PER_SECOND,
        accessPorts,
        managedMacs,
        apMacs,
        wifiClientMacs,
        failingManagedDeviceIds: input.failingManagedDeviceIds ?? new Set(),
        nodeIdentities: input.nodeIdentities ?? new Map(),
        lanIpByMac,
        nodeOverrides: input.nodeOverrides ?? new Map(),
        nodeNamesById
      })
    );
  }

  const payload: TopologyPayload = {
    nodes: updatedNodes,
    links: enrichedLinks,
    collectors: {
      router: { online: rOnline > 0, online_count: rOnline, total_count: routers.length },
      switch: { online: sOnline > 0, online_count: sOnline, total_count: switches.length },
      ...(input.printerCollectorStatus ? { printer: input.printerCollectorStatus } : {}),
      ...(input.discovery ? { discovery: input.discovery } : {})
    },
    generated_at: generatedAt
  };
  const serialized = JSON.stringify(payload);
  const etag = `"${createHash('sha256').update(serialized).digest('hex').slice(0, ETAG_HEX_LEN)}"`;
  return {
    payload,
    json: Buffer.from(serialized, 'utf8'),
    etag,
    securityAnomalies,
    portAnchorMutations: {
      upserts: [...anchorUpserts.values()],
      deletes: [...anchorDeletes]
    }
  };
}

function collectUplinkPortKeys(nodes: readonly TopologyNode[]): Set<string> {
  const keys = new Set<string>();
  for (const node of nodes) {
    const items =
      node.type === 'switch'
        ? (node.details?.ports ?? [])
        : node.type === 'router'
          ? (node.details?.interfaces ?? [])
          : [];
    for (const item of items) {
      if (item.is_uplink === true && item.if_index !== undefined) {
        keys.add(`${node.id}:${String(item.if_index)}`);
      }
    }
  }
  return keys;
}

function updateNodeEndpointForLink(
  node: TopologyNode,
  labelKey: string,
  preferFirstUplink: boolean,
  thresholdsConfig: ThresholdsConfig
): { node: TopologyNode; quality: PortQualityMetrics | undefined } {
  if (node.type === 'switch') {
    const ports = node.details?.ports;
    if (!ports?.length) return { node, quality: undefined };
    const idx = labelKey
      ? ports.findIndex(
          (p) =>
            normalizeTopologyPortKey(p.display ?? p.port) === labelKey ||
            normalizeTopologyPortKey(p.port) === labelKey
        )
      : preferFirstUplink
        ? ports.findIndex((p) => p.is_uplink)
        : -1;
    if (idx < 0) return { node, quality: undefined };
    const updated = recalcUplinkEndpointQuality(ports[idx]!, 'switch', thresholdsConfig);
    const nextPorts = ports.map((p, i) => (i === idx ? updated : p));
    return {
      node: { ...node, details: { ...node.details, ports: nextPorts } },
      quality: updated.quality
    };
  }
  if (node.type === 'router') {
    const ifaces = node.details?.interfaces;
    if (!ifaces?.length) return { node, quality: undefined };
    const idx = labelKey
      ? ifaces.findIndex((it) => normalizeTopologyPortKey(it.name) === labelKey)
      : preferFirstUplink
        ? ifaces.findIndex((it) => it.is_uplink)
        : -1;
    if (idx < 0) return { node, quality: undefined };
    const updated = recalcUplinkEndpointQuality(ifaces[idx]!, 'router', thresholdsConfig);
    const nextIfaces = ifaces.map((it, i) => (i === idx ? updated : it));
    return {
      node: { ...node, details: { ...node.details, interfaces: nextIfaces } },
      quality: updated.quality
    };
  }
  return { node, quality: undefined };
}

function enrichManagedLinkQuality(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  thresholdsConfig: ThresholdsConfig
): { nodes: TopologyNode[]; links: TopologyLink[] } {
  const byId = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const updatedLinks = links.map((link) => {
    const src = byId.get(link.source);
    const tgt = byId.get(link.target);
    if (!src || !tgt) return link;
    if (
      (src.type !== 'router' && src.type !== 'switch') ||
      (tgt.type !== 'router' && tgt.type !== 'switch')
    ) {
      return link;
    }
    const labelKey = link.label ? normalizeTopologyPortKey(link.label) : '';
    const srcRes = updateNodeEndpointForLink(src, labelKey, false, thresholdsConfig);
    byId.set(src.id, srcRes.node);
    const tgtRes = updateNodeEndpointForLink(tgt, '', true, thresholdsConfig);
    byId.set(tgt.id, tgtRes.node);
    const quality =
      srcRes.quality && tgtRes.quality
        ? mergeLinkQuality(srcRes.quality, tgtRes.quality)
        : (srcRes.quality ?? tgtRes.quality);
    return quality ? { ...link, quality } : link;
  });
  return {
    nodes: nodes.map((n) => byId.get(n.id) ?? n),
    links: updatedLinks
  };
}
