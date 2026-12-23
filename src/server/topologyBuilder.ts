/**
 * Multi-device tree inference and topology payload assembly helpers.
 */
import { createHash } from 'node:crypto';

import { shortPortLabel } from '../shared/format.ts';
import { normalizeMac } from '../shared/mac.ts';
import type {
  DiscoveryProgress,
  MeshAp,
  MeshClient,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import type { Settings } from './config.ts';
import type { DbNodeOverride, DbOfflineNode } from './db.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { NvrPayload } from './nvrClient.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { OuiResolver } from './portClassifier.ts';
import type { LldpNeighbor } from './snmpTypes.ts';
import { collectLanArp, createNodePusher } from './topologyAssembly.ts';
import {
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
import { appendRetainedCriticalNodes, appendRetainedOfflineNodes } from './topologyRetained.ts';
import {
  inferMultiDeviceTree,
  type ParentTuple,
  type TreeDeviceInput,
  WAN_NAME_RE
} from './topologyTree.ts';
export { inferMultiDeviceTree, type ParentTuple, type TreeDeviceInput, WAN_NAME_RE };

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
  readonly wifiData: {
    readonly aps: readonly MeshAp[];
    readonly clients: readonly MeshClient[];
    readonly stale: boolean;
  };
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly hostSnmpStats?: ReadonlyMap<string, Record<string, unknown>>;
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly lastKnownNodes?: ReadonlyMap<string, TopologyNode>;
  readonly lastKnownLinks?: ReadonlyMap<string, TopologyLink>;
  readonly offlineNodes?: ReadonlyMap<string, DbOfflineNode>;
  readonly offlineRetentionHours?: number;
  readonly nowTs?: number;
  readonly localArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>;
  readonly initialDiscoveryDone?: boolean;
  readonly discovery?: DiscoveryProgress;
}

export function buildTopologyPayload(input: TopologyBuildInput): {
  payload: TopologyPayload;
  json: Buffer;
  etag: string;
} {
  const routers = [...input.devices.values()].filter((d) => d.role === 'router');
  const switches = [...input.devices.values()].filter((d) => d.role === 'switch');

  const { lanArpByMac, lanArpByIp, allIpsByMac } = collectLanArp(
    routers,
    input.localArpRows,
    input.settings.lanCidrs
  );

  // Enrich switch MAC sets from ARP for accurate parent/child tree inference
  for (const sw of switches) {
    const arpMac = lanArpByIp.get(sw.ip);
    if (arpMac) sw.macs.add(arpMac);
  }

  const managedMacs = new Set<string>();
  for (const d of [...routers, ...switches]) {
    for (const m of d.macs) managedMacs.add(m);
  }

  const { parentMap, depthMap } = inferMultiDeviceTree(
    routers,
    switches,
    input.lldpById,
    input.lastParents
  );
  for (const [sid, [pid, pp, cp]] of parentMap) input.lastParents.set(sid, [pid, pp, cp]);

  const nodes: TopologyNode[] = [];
  const links: TopologyLink[] = [];
  const seen = new Set<string>();
  const placedMacs = new Set<string>(managedMacs);
  const nvrHostKey = extractHostFromSetting(input.settings.nvrHost);
  if (input.nvrData && nvrHostKey) {
    const nvrMac = lanArpByIp.get(nvrHostKey);
    if (nvrMac) placedMacs.add(nvrMac);
  }
  for (const ap of input.wifiData.aps) {
    const apMac = normalizeMac(ap.mac) ?? (ap.ip ? (lanArpByIp.get(ap.ip) ?? null) : null);
    if (apMac) placedMacs.add(apMac);
  }
  const pushNode = createNodePusher(seen, nodes, input.nodeOverrides, input.oui);

  const ctx: HostBuildCtx = { input, allIpsByMac, lanArpByMac };
  const nvrLinkCtx: PortLinkCtx = {
    switches,
    routers,
    managedMacs,
    depthMap,
    defaultParentId: switches[0]?.id ?? routers[0]?.id
  };
  const wifiLinkCtx: PortLinkCtx = {
    switches,
    routers,
    managedMacs,
    depthMap,
    defaultParentId: routers[0]?.id
  };
  appendRouterNodes(routers, parentMap, ctx, pushNode, links);
  appendSwitchNodes(switches, parentMap, depthMap, managedMacs, ctx, placedMacs, pushNode, links);
  appendNvrNodes(input, nvrLinkCtx, lanArpByIp, placedMacs, pushNode, links);
  appendWifiNodes(input, wifiLinkCtx, lanArpByIp, placedMacs, nodes, pushNode, links);
  appendArpFallbackHosts(routers, ctx, placedMacs, pushNode, links);
  appendRetainedCriticalNodes(input, seen, nodes, links, routers[0]?.id ?? switches[0]?.id);
  appendRetainedOfflineNodes(input, seen, nodes, links, routers[0]?.id ?? switches[0]?.id);

  // Enrich nodes with resolved physical uplink_port (and hypervisor parent from virtual_host hubs).
  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const linkByTarget = new Map<string, TopologyLink>();
  for (const l of links) {
    if (!linkByTarget.has(l.target)) linkByTarget.set(l.target, l);
  }
  const enrichedNodes = nodes.map((n) => {
    const incoming = linkByTarget.get(n.id);
    if (!incoming) return n;
    const parent = nodeById.get(incoming.source);
    const parentIncoming = parent ? linkByTarget.get(parent.id) : undefined;
    const isParentVirtualHost = parent?.type === 'hub' && parent.hub_kind === 'virtual_host';
    const rawPort =
      incoming.label?.trim() || (isParentVirtualHost ? parentIncoming?.label?.trim() : '');
    const uplinkPort = rawPort ? shortPortLabel(rawPort) : undefined;
    const hvId = isParentVirtualHost && !n.hypervisor_id ? parent.id : undefined;
    const hvName = isParentVirtualHost && !n.hypervisor_name ? parent.name : undefined;
    if (!uplinkPort && !hvId && !hvName) return n;
    return {
      ...n,
      ...(uplinkPort ? { uplink_port: uplinkPort } : {}),
      ...(hvId ? { hypervisor_id: hvId } : {}),
      ...(hvName ? { hypervisor_name: hvName } : {})
    };
  });

  const rOnline = routers.filter(
    (r) => r.last_ok_ts !== null && r.miss_count < MAX_STALE_MISSES
  ).length;
  const sOnline = switches.filter(
    (s) => s.last_ok_ts !== null && s.miss_count < MAX_STALE_MISSES
  ).length;

  const payload: TopologyPayload = {
    nodes: enrichedNodes,
    links,
    collectors: {
      router: { online: rOnline > 0, online_count: rOnline, total_count: routers.length },
      switch: { online: sOnline > 0, online_count: sOnline, total_count: switches.length },
      ...(input.discovery ? { discovery: input.discovery } : {})
    },
    generated_at:
      input.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  };
  const serialized = JSON.stringify(payload);
  const etag = `"${createHash('sha256').update(serialized).digest('hex').slice(0, ETAG_HEX_LEN)}"`;
  return { payload, json: Buffer.from(serialized, 'utf8'), etag };
}
