/**
 * Switch node and access-port host/hub builders extracted from `topologyNodes.ts`.
 */
import { recalcUplinkEndpointQuality } from '../shared/linkQuality.ts';
import { normalizeMac } from '../shared/mac.ts';
import { DEFAULT_THRESHOLDS } from '../shared/thresholds.ts';
import type { HubKind, TopologyLink, TopologyNode } from '../shared/types.ts';
import type { DbPortAnchor } from './db.ts';
import { MS_PER_SECOND, type ManagedDevice } from './pollerUtils.ts';
import { classificationToJson, classifyMultiMacPort } from './portClassifier.ts';
import { resolveEndpointNodeId, setParentLink } from './topologyEndpointHelpers.ts';
import { groupFdbByPort, isUplinkPort } from './topologyFdbUtils.ts';
import { extractManagedDeviceCommonFields } from './topologyManagedDeviceFields.ts';
import {
  buildHostNode,
  findPromotableHypervisorMac,
  type HostBuildCtx,
  pickHostIpAndStats
} from './topologyNodes.ts';
import {
  findLeaseForDevice,
  firstNonEmpty,
  formatStatsSourceTag,
  formatWifiClientLinkLabel,
  MAX_STALE_MISSES,
  resolveCanonicalNodeName
} from './topologyNodeUtils.ts';
import { iterActiveAccessPorts } from './topologyPortLookup.ts';
import type { ParentTuple } from './topologyTree.ts';

const HUB_MIN_MACS = 2;

function recordExclusiveAnchor(
  anchorUpserts: Map<string, DbPortAnchor> | undefined,
  freezeAnchors: boolean,
  mac: string,
  sw: ManagedDevice,
  ifIdx: number,
  portLabel: string,
  speedMbps: number | null,
  managedMacs: ReadonlySet<string>,
  apMacs: ReadonlySet<string> | undefined,
  nowTs: number | undefined
): void {
  if (!anchorUpserts || freezeAnchors) return;
  const normMac = normalizeMac(mac);
  if (!normMac || apMacs?.has(normMac) || managedMacs.has(normMac)) return;
  const ts = nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  anchorUpserts.set(normMac, {
    mac: normMac,
    switch_id: sw.id,
    if_index: ifIdx,
    port_label: portLabel,
    last_fdb_ts: ts,
    last_speed_mbps: speedMbps,
    updated_at: ts
  });
}

function placeMultiMacPort(opts: {
  readonly remainingMacs: readonly string[];
  readonly sw: ManagedDevice;
  readonly ifIdx: number;
  readonly plbl: string;
  readonly pCustomLbl: string | null;
  readonly speedMbps: number | null;
  readonly ctx: HostBuildCtx;
  readonly pushNode: (node: TopologyNode) => boolean;
  readonly links: TopologyLink[];
  readonly placeAccessHost: (
    mac: string,
    sourceId: string,
    linkLabel: string | undefined,
    parentTag: string | null,
    isRouterSource?: boolean
  ) => void;
  readonly recordAnchor: (
    mac: string,
    sw: ManagedDevice,
    ifIdx: number,
    portLabel: string,
    speedMbps: number | null
  ) => void;
}): void {
  const { remainingMacs, sw, ifIdx, plbl, pCustomLbl, speedMbps, ctx, pushNode, links } = opts;
  const hvMac = findPromotableHypervisorMac(remainingMacs, ctx);
  if (hvMac) {
    opts.placeAccessHost(hvMac, sw.id, plbl, pCustomLbl);
    opts.recordAnchor(hvMac, sw, ifIdx, plbl, speedMbps);
    const hvNodeId = resolveEndpointNodeId(hvMac, ctx.input.nodeIdentities);
    for (const m of remainingMacs) {
      if (m === hvMac || resolveEndpointNodeId(m, ctx.input.nodeIdentities) === hvNodeId) {
        continue;
      }
      opts.placeAccessHost(m, hvNodeId, undefined, null);
    }
    return;
  }
  const hubId = `hub:${sw.id}:if${String(ifIdx)}`;
  const hubOv = ctx.input.nodeOverrides?.get(hubId);
  const discoveryPending = ctx.input.initialDiscoveryDone === false;
  const cls = classifyMultiMacPort(
    remainingMacs,
    ctx.input.oui,
    null,
    hubOv ?? null,
    discoveryPending
  );
  const hubHostName = firstNonEmpty(pCustomLbl, plbl);
  pushNode({
    id: hubId,
    name: hubOv?.display_name ?? pCustomLbl ?? plbl,
    ...(hubHostName ? { host_name: hubHostName } : {}),
    type: 'hub',
    hub_kind: cls.kind as HubKind,
    mac_count: remainingMacs.length,
    status: 'up',
    source: 'fdb',
    classification: classificationToJson(cls)
  });
  links.push({ source: sw.id, target: hubId, label: plbl, status: 'up' });
  for (const m of remainingMacs) opts.placeAccessHost(m, hubId, undefined, null);
}

function appendSwitchAccessHosts(
  switches: readonly ManagedDevice[],
  routers: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => boolean,
  links: TopologyLink[],
  apMacs?: ReadonlySet<string>,
  anchorUpserts?: Map<string, DbPortAnchor>,
  nowTs?: number
): void {
  const freezeAnchors = ctx.input.wifiData.stale;
  const hostSeenOnAccess = new Set<string>();
  const recordAnchor = (
    mac: string,
    sw: ManagedDevice,
    ifIdx: number,
    portLabel: string,
    speedMbps: number | null
  ): void => {
    recordExclusiveAnchor(
      anchorUpserts,
      freezeAnchors,
      mac,
      sw,
      ifIdx,
      portLabel,
      speedMbps,
      managedMacs,
      apMacs,
      nowTs
    );
  };
  const placeAccessHost = (
    mac: string,
    sourceId: string,
    linkLabel: string | undefined,
    parentTag: string | null,
    isRouterSource = false
  ): void => {
    const { ip, stats, statsSources, allIps } = pickHostIpAndStats(ctx, mac);
    const statsTag = formatStatsSourceTag(statsSources);
    const nid = resolveEndpointNodeId(mac, ctx.input.nodeIdentities);
    const rw = isRouterSource ? ctx.input.routerWifiClients?.get(mac) : undefined;
    const baseNode = buildHostNode(ctx, {
      id: nid,
      mac,
      ip,
      stats,
      allIps,
      status: 'up',
      source: statsTag ? `fdb+arp+${statsTag}` : ip ? 'fdb+arp' : 'fdb',
      parentTag
    });
    const shouldLink = pushNode(
      rw && baseNode.type === 'host' ? { ...baseNode, band: rw.band, rssi: rw.rssi } : baseNode
    );
    if (shouldLink && sourceId !== nid) {
      const wifiLabel = rw ? formatWifiClientLinkLabel(rw.band, rw.rssi) : undefined;
      const finalLabel = wifiLabel ?? linkLabel;
      setParentLink(links, {
        source: sourceId,
        target: nid,
        status: 'up',
        ...(rw ? { band: rw.band } : {}),
        ...(rw && rw.rssi !== null ? { rssi: rw.rssi } : {}),
        ...(finalLabel !== undefined ? { label: finalLabel } : {})
      });
    }
    hostSeenOnAccess.add(mac);
    placedMacs.add(mac);
  };

  for (const { sw, ifIdx, macsOnPort, portInfo } of iterActiveAccessPorts(
    switches,
    depthMap,
    managedMacs,
    managedNameToId,
    routers,
    apMacs
  )) {
    const leafMacs = [...macsOnPort]
      .filter((m) => !managedMacs.has(m) && !placedMacs.has(m) && !hostSeenOnAccess.has(m))
      .sort();
    if (!leafMacs.length) continue;
    const plbl = portInfo?.display ?? `if${String(ifIdx)}`;
    const pCustomLbl =
      portInfo?.label && portInfo.label.toLowerCase() !== portInfo.port.toLowerCase()
        ? portInfo.label
        : null;

    const remainingMacs =
      sw.role === 'router' && ctx.input.routerWifiClients?.size
        ? leafMacs.filter((m) => {
            if (!ctx.input.routerWifiClients?.has(m)) return true;
            placeAccessHost(m, sw.id, plbl, pCustomLbl, true);
            return false;
          })
        : leafMacs;
    if (remainingMacs.length === 1) {
      const singleMac = remainingMacs[0];
      if (!singleMac) continue;
      placeAccessHost(singleMac, sw.id, plbl, pCustomLbl, sw.role === 'router');
      if (!(sw.role === 'router' && ctx.input.routerWifiClients?.has(singleMac))) {
        recordAnchor(singleMac, sw, ifIdx, plbl, portInfo?.speed_mbps ?? null);
      }
      continue;
    }
    if (remainingMacs.length < HUB_MIN_MACS) continue;
    placeMultiMacPort({
      remainingMacs,
      sw,
      ifIdx,
      plbl,
      pCustomLbl,
      speedMbps: portInfo?.speed_mbps ?? null,
      ctx,
      pushNode,
      links,
      placeAccessHost,
      recordAnchor
    });
  }
}

function buildSwitchTopologyNode(
  sw: ManagedDevice,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  ctx: HostBuildCtx,
  thCfg: typeof DEFAULT_THRESHOLDS,
  apMacs?: ReadonlySet<string>
): TopologyNode {
  const byPort = groupFdbByPort(sw);
  const ports = (sw.metrics?.ports ?? []).map((p) => {
    const macsOnPort = byPort.get(p.if_index) ?? new Set<string>();
    const portLabel = p.label || p.display || p.port;
    const isUplink = isUplinkPort(sw, macsOnPort, managedMacs, managedNameToId, portLabel, apMacs);
    const base = { ...p, is_uplink: isUplink };
    return isUplink ? recalcUplinkEndpointQuality(base, 'switch', thCfg) : base;
  });
  const swOv = ctx.input.nodeOverrides?.get(sw.id);
  const swMacs = sw.topo?.bridge_mac ? [sw.topo.bridge_mac, ...sw.macs] : sw.macs;
  const lease = findLeaseForDevice(ctx.input.dhcpLeases, swMacs);
  const customNm = firstNonEmpty(swOv?.display_name);
  const swMac =
    sw.topo?.bridge_mac ??
    sw.macs.values().next().value ??
    ctx.lanArpMacsByIp?.get(sw.ip)?.values().next().value ??
    null;
  const m = sw.metrics;
  return {
    id: sw.id,
    name: resolveCanonicalNodeName({
      id: sw.id,
      customName: customNm,
      lease,
      deviceName: sw.name,
      ip: sw.ip,
      mac: swMac
    }),
    host_name: sw.name,
    custom_name: customNm,
    router_comment: firstNonEmpty(lease?.comment),
    ...(lease?.disabled ? { arp_disabled: true } : {}),
    type: 'switch',
    ip: sw.ip,
    mac: swMac,
    ...(sw.topo?.serial_number ? { serial_number: sw.topo.serial_number } : {}),
    sys_descr: sw.sys_descr || null,
    status: sw.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
    ...extractManagedDeviceCommonFields(m),
    ports_up: ports.filter((p) => p.status === 'up').length,
    ports_total: ports.length,
    source: `snmpv${sw.version}`,
    details: { ports }
  };
}

export function appendSwitchNodes(
  switches: readonly ManagedDevice[],
  routers: readonly ManagedDevice[],
  parentMap: ReadonlyMap<string, ParentTuple>,
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => boolean,
  links: TopologyLink[],
  apMacs?: ReadonlySet<string>,
  anchorUpserts?: Map<string, DbPortAnchor>,
  nowTs?: number
): void {
  const thCfg = ctx.input.thresholdsConfig ?? DEFAULT_THRESHOLDS;
  for (const sw of switches) {
    pushNode(buildSwitchTopologyNode(sw, managedMacs, managedNameToId, ctx, thCfg, apMacs));
    const parent = parentMap.get(sw.id);
    if (parent) {
      const linkLabel = firstNonEmpty(parent[1], parent[2]);
      links.push({
        source: parent[0],
        target: sw.id,
        ...(linkLabel ? { label: linkLabel } : {}),
        status: 'up'
      });
    }
  }
  appendSwitchAccessHosts(
    switches,
    routers,
    depthMap,
    managedMacs,
    managedNameToId,
    ctx,
    placedMacs,
    pushNode,
    links,
    apMacs,
    anchorUpserts,
    nowTs
  );
}
