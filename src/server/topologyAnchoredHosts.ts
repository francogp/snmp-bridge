/**
 * Anchored-port (including WoL standby) and ARP-fallback host node builders
 * extracted from `topologyNodes.ts`.
 */
import { normalizeMac } from '../shared/mac.ts';
import { formatRouterFallbackLinkLabel } from '../shared/routerFallbackLabels.ts';
import type { AnchoredPortInfo, TopologyLink, TopologyNode } from '../shared/types.ts';
import { isWolStandbyPort } from '../shared/wol.ts';
import type { DbPortAnchor } from './db.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import { resolveEndpointNodeId, setParentLink } from './topologyEndpointHelpers.ts';
import { buildHostNode, type HostBuildCtx, pickHostIpAndStats } from './topologyNodes.ts';
import { firstNonEmpty, formatStatsSourceTag, MAX_STALE_MISSES } from './topologyNodeUtils.ts';

interface ResolvedLivePortState {
  readonly portLabel: string;
  readonly portStatus: 'up' | 'down' | 'unknown';
  readonly portSpeedMbps: number | null;
  readonly fdbMacCount: number;
}

function resolveLivePortState(
  sw: ManagedDevice,
  ifIndex: number,
  fallbackLabel: string | null,
  managedMacs: ReadonlySet<string>
): ResolvedLivePortState {
  const fdbMacs = new Set<string>();
  for (const row of sw.topo?.fdb ?? []) {
    if (row.if_index === ifIndex && !managedMacs.has(row.mac)) fdbMacs.add(row.mac);
  }
  if (sw.role === 'router') {
    const iface = sw.metrics?.interfaces?.find((it) => it.if_index === ifIndex);
    return {
      portLabel: firstNonEmpty(iface?.name, fallbackLabel) ?? `if${String(ifIndex)}`,
      portStatus: iface ? iface.status : 'unknown',
      portSpeedMbps: iface && iface.speed_mbps > 0 ? iface.speed_mbps : null,
      fdbMacCount: fdbMacs.size
    };
  }
  const port = sw.metrics?.ports?.find((p) => p.if_index === ifIndex);
  return {
    portLabel: firstNonEmpty(port?.display, fallbackLabel) ?? `if${String(ifIndex)}`,
    portStatus: port ? port.status : 'unknown',
    portSpeedMbps: port && port.speed_mbps > 0 ? port.speed_mbps : null,
    fdbMacCount: fdbMacs.size
  };
}

function appendSingleAnchoredHost(
  ctx: HostBuildCtx,
  mac: string,
  anchor: DbPortAnchor,
  sw: ManagedDevice,
  managedMacs: ReadonlySet<string>,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => boolean,
  links: TopologyLink[]
): void {
  const livePort = resolveLivePortState(sw, anchor.if_index, anchor.port_label, managedMacs);
  const anchoredPort: AnchoredPortInfo = {
    switch_id: anchor.switch_id,
    if_index: anchor.if_index,
    port_label: livePort.portLabel,
    last_fdb_ts: anchor.last_fdb_ts,
    last_speed_mbps: anchor.last_speed_mbps,
    port_status: livePort.portStatus,
    port_speed_mbps: livePort.portSpeedMbps
  };
  const nid = resolveEndpointNodeId(mac, ctx.input.nodeIdentities);
  const ov = ctx.input.nodeOverrides?.get(nid);
  const { ip, stats, statsSources, allIps } = pickHostIpAndStats(ctx, mac);
  const statsTag = formatStatsSourceTag(statsSources);

  if (statsTag !== null) {
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip,
      stats,
      allIps,
      status: 'up',
      source: `anchored+${statsTag}`
    });
    if (pushNode({ ...node, anchored_port: anchoredPort })) {
      setParentLink(links, {
        source: anchor.switch_id,
        target: nid,
        label: livePort.portLabel,
        status: 'up',
        anchored: true
      });
    }
    placedMacs.add(mac);
    return;
  }
  if (ctx.lanArpByMac.has(mac)) {
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip: ip ?? ctx.lanArpByMac.get(mac) ?? null,
      stats,
      allIps,
      status: 'arp',
      source: 'anchored+arp'
    });
    if (pushNode({ ...node, anchored_port: anchoredPort })) {
      setParentLink(links, {
        source: anchor.switch_id,
        target: nid,
        label: livePort.portLabel,
        status: 'arp',
        anchored: true
      });
    }
    placedMacs.add(mac);
    return;
  }
  if (
    ov?.wol_enabled !== true ||
    !isWolStandbyPort(livePort.portStatus, livePort.portSpeedMbps, livePort.fdbMacCount)
  ) {
    return;
  }
  const off = ctx.input.offlineNodes?.get(nid);
  const lease = ctx.input.dhcpLeases.get(mac);
  const node = buildHostNode(ctx, {
    id: nid,
    mac,
    ip: off?.ip ?? lease?.ip ?? ip ?? null,
    stats: {},
    allIps,
    status: 'arp',
    source: 'anchored_wol'
  });
  const wolNode: TopologyNode = {
    ...node,
    status: 'down',
    ...(off?.name && !node.host_name
      ? { name: node.custom_name ?? off.name, host_name: off.name }
      : {}),
    anchored_port: anchoredPort,
    wol_enabled: true,
    wol_standby: true
  };
  if (pushNode(wolNode)) {
    setParentLink(links, {
      source: anchor.switch_id,
      target: nid,
      label: livePort.portLabel,
      status: 'down',
      anchored: true
    });
  }
  placedMacs.add(mac);
}

export function appendAnchoredHosts(
  ctx: HostBuildCtx,
  portAnchors: ReadonlyMap<string, DbPortAnchor> | undefined,
  invalidatedMacs: ReadonlySet<string>,
  managedMacs: ReadonlySet<string>,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => boolean,
  links: TopologyLink[]
): void {
  if (!portAnchors?.size) return;
  for (const [rawMac, anchor] of portAnchors) {
    const mac = normalizeMac(rawMac);
    if (!mac || placedMacs.has(mac) || invalidatedMacs.has(mac) || managedMacs.has(mac)) continue;
    const sw = ctx.input.devices.get(anchor.switch_id);
    if (!sw || sw.last_ok_ts === null || sw.miss_count >= MAX_STALE_MISSES) continue;
    appendSingleAnchoredHost(ctx, mac, anchor, sw, managedMacs, placedMacs, pushNode, links);
  }
}

export function appendArpFallbackHosts(
  routers: readonly ManagedDevice[],
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => boolean,
  links: TopologyLink[]
): void {
  const primaryRouter = routers[0];
  if (!primaryRouter) return;
  for (const [mac, fallbackIp] of ctx.lanArpByMac) {
    if (placedMacs.has(mac)) continue;
    const { ip, stats, statsSource, statsSources, allIps } = pickHostIpAndStats(ctx, mac);
    const statsTag = formatStatsSourceTag(statsSources);
    const useIp = ip ?? fallbackIp;
    const hasStats = statsTag !== null;
    const nid = resolveEndpointNodeId(mac, ctx.input.nodeIdentities);
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip: useIp,
      stats,
      allIps,
      status: hasStats ? 'up' : 'arp',
      source: statsTag ? `arp+${statsTag}` : 'arp_fallback'
    });
    if (pushNode(node)) {
      const label = formatRouterFallbackLinkLabel(statsSource, node.zone === 'public');
      setParentLink(links, {
        source: primaryRouter.id,
        target: nid,
        status: hasStats ? 'up' : 'arp',
        label
      });
    }
    placedMacs.add(mac);
  }
}
