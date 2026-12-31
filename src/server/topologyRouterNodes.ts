/**
 * Router node, parent link, and WAN uplink node builders extracted from `topologyNodes.ts`.
 */
import { recalcUplinkEndpointQuality } from '../shared/linkQuality.ts';
import { DEFAULT_THRESHOLDS } from '../shared/thresholds.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import { groupFdbByPort, isUplinkPort } from './topologyFdbUtils.ts';
import type { HostBuildCtx } from './topologyNodes.ts';
import {
  findLeaseForDevice,
  firstNonEmpty,
  MAX_STALE_MISSES,
  resolveCanonicalNodeName
} from './topologyNodeUtils.ts';
import type { ParentTuple } from './topologyTree.ts';
import { WAN_NAME_RE } from './topologyTreeLabels.ts';

function appendRouterWanNodes(
  r: ManagedDevice,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const defaultWanIdx = new Set(r.topo?.default_wan_if_indices ?? []);
  for (const it of r.metrics?.interfaces ?? []) {
    if (!defaultWanIdx.has(it.if_index) && !WAN_NAME_RE.test(it.name)) continue;
    const wanId = `wan:${r.id}:${it.name}`;
    pushNode({ id: wanId, name: it.name, host_name: it.name, type: 'wan', status: it.status });
    links.push({
      source: wanId,
      target: r.id,
      label: it.name,
      status: it.status,
      rx_mbps: it.rx_mbps ?? null,
      tx_mbps: it.tx_mbps ?? null
    });
  }
}

function appendRouterParentLink(
  r: ManagedDevice,
  parent: ParentTuple,
  isStale: boolean,
  links: TopologyLink[]
): void {
  const isWanArp = parent[3] === 'wan_arp';
  const linkLabel = isWanArp
    ? firstNonEmpty(parent[2], parent[1])
    : firstNonEmpty(parent[1], parent[2]);
  const linkStatus = isStale ? 'stale' : isWanArp ? 'arp' : 'up';
  links.push({
    source: parent[0],
    target: r.id,
    ...(linkLabel ? { label: linkLabel } : {}),
    status: linkStatus,
    ...(isWanArp ? { synthetic: true } : {})
  });
}

function appendSingleRouterNode(
  r: ManagedDevice,
  parent: ParentTuple | undefined,
  ctx: HostBuildCtx,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[],
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  apMacs?: ReadonlySet<string>
): void {
  const m = r.metrics;
  const routerMac = r.macs.values().next().value ?? null;
  const ov = ctx.input.nodeOverrides?.get(r.id);
  const lease = findLeaseForDevice(ctx.input.dhcpLeases, r.macs);
  const customNm = firstNonEmpty(ov?.display_name);
  const primaryName = resolveCanonicalNodeName({
    id: r.id,
    customName: customNm,
    lease,
    deviceName: r.name,
    ip: r.ip,
    mac: routerMac
  });
  const byPort = groupFdbByPort(r);
  const wanIndices = new Set(r.topo?.default_wan_if_indices ?? []);
  const thCfg = ctx.input.thresholdsConfig ?? DEFAULT_THRESHOLDS;
  const interfaces = (m?.interfaces ?? []).map((it) => {
    const macsOnPort = byPort.get(it.if_index) ?? new Set<string>();
    const isUplink =
      wanIndices.has(it.if_index) ||
      WAN_NAME_RE.test(it.name) ||
      isUplinkPort(r, macsOnPort, managedMacs, managedNameToId, it.name, apMacs);
    const alias = it.alias?.trim() || undefined;
    const base = {
      if_index: it.if_index,
      name: it.name,
      ...(alias ? { alias } : {}),
      status: it.status,
      rx_mbps: it.rx_mbps ?? null,
      tx_mbps: it.tx_mbps ?? null,
      speed_mbps: it.speed_mbps,
      is_uplink: isUplink,
      ...(it.quality ? { quality: it.quality } : {})
    };
    return isUplink ? recalcUplinkEndpointQuality(base, 'router', thCfg) : base;
  });
  const isStale = r.miss_count >= MAX_STALE_MISSES;
  pushNode({
    id: r.id,
    name: primaryName,
    host_name: r.name,
    custom_name: customNm,
    router_comment: firstNonEmpty(lease?.comment),
    ...(lease?.disabled ? { arp_disabled: true } : {}),
    type: 'router',
    ip: r.ip,
    ...(routerMac ? { mac: routerMac } : {}),
    ...(r.topo?.serial_number ? { serial_number: r.topo.serial_number } : {}),
    status: isStale ? 'stale' : 'up',
    cpu_pct: m?.cpu_pct ?? null,
    mem_used_pct: m?.mem_used_pct ?? null,
    temp_c: m?.temp_c ?? null,
    fan_rpm: m?.fan_rpm ?? null,
    uptime_sec: m?.uptime_sec ?? null,
    storage_used_pct: m?.storage_used_pct ?? null,
    storage: m?.storage as TopologyNode['storage'],
    ...(m?.queues?.length ? { queues: m.queues } : {}),
    ...(interfaces.length ? { details: { interfaces } } : {})
  });
  if (parent) appendRouterParentLink(r, parent, isStale, links);
  appendRouterWanNodes(r, pushNode, links);
}

export function appendRouterNodes(
  routers: readonly ManagedDevice[],
  parentMap: ReadonlyMap<string, ParentTuple>,
  ctx: HostBuildCtx,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[],
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  apMacs?: ReadonlySet<string>
): void {
  for (const r of routers) {
    appendSingleRouterNode(
      r,
      parentMap.get(r.id),
      ctx,
      pushNode,
      links,
      managedMacs,
      managedNameToId,
      apMacs
    );
  }
}
