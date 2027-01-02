/**
 * NVR camera and EasyMesh Wi-Fi topology node builders extracted from `topologyNodes.ts`.
 */
import { hasValidRssi } from '../shared/alertRegistry.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { BackhaulInfo, MeshAp, TopologyLink, TopologyNode } from '../shared/types.ts';
import type { TopologyBuildInput } from './topologyBuildTypes.ts';
import { resolveEndpointNodeId, setParentLink } from './topologyEndpointHelpers.ts';
import { type HostBuildCtx, resolveWifiClientStats } from './topologyNodes.ts';
import {
  extractHostTelemetry,
  findLeaseForDevice,
  firstNonEmpty,
  formatStatsSourceTag,
  formatWifiClientLinkLabel,
  MAX_STALE_MISSES,
  resolveCanonicalNodeName
} from './topologyNodeUtils.ts';
import { type PortLinkCtx, resolveDevicePortLink } from './topologyPortLookup.ts';
import { extractUrlHostname } from './tplinkHttpHelpers.ts';

function appendSingleNvrTarget(
  input: TopologyBuildInput,
  linkCtx: PortLinkCtx,
  lanArpByIp: ReadonlyMap<string, string>,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[],
  target: TopologyBuildInput['settings']['nvrTargets'][number],
  isPrimary: boolean
): void {
  const entry = input.nvrResults.get(target.hostKey);
  const nvr = entry?.data;
  if (!nvr) return;
  const nvrId = isPrimary ? 'nvr:main' : `nvr:${target.hostKey}`;
  const nvrHostKey = target.hostKey;
  const nvrMac = nvr.mac ?? (nvrHostKey ? (lanArpByIp.get(nvrHostKey) ?? null) : null);
  if (nvrMac) placedMacs.add(nvrMac);
  const nvrStatus = entry?.lastErr ? 'stale' : 'up';
  const cameraRows = nvr.cameras.map((cam) => {
    const histKey = isPrimary ? String(cam.id) : `${nvrHostKey}:${String(cam.id)}`;
    const hist = input.cameraHistory?.get(histKey);
    const everOnline = cam.online || Boolean(hist?.ever_online);
    return { cam, everOnline, dropped: !cam.online && everOnline };
  });
  const nvrLease = findLeaseForDevice(input.dhcpLeases, nvrMac ? [nvrMac] : []);
  const nvrCustomName = firstNonEmpty(input.nodeOverrides?.get(nvrId)?.display_name);
  const nvrHostName = firstNonEmpty(nvr.device_name, nvrLease?.hostname);
  const nvrRouterComment = firstNonEmpty(nvrLease?.comment);
  pushNode({
    id: nvrId,
    name: resolveCanonicalNodeName({
      id: nvrId,
      customName: nvrCustomName,
      lease: nvrLease,
      deviceName: nvr.device_name,
      ip: nvrHostKey,
      mac: nvrMac
    }),
    ...(nvrHostName ? { host_name: nvrHostName } : {}),
    ...(nvrCustomName ? { custom_name: nvrCustomName } : {}),
    ...(nvrRouterComment ? { router_comment: nvrRouterComment } : {}),
    ...(nvrLease?.disabled ? { arp_disabled: true } : {}),
    type: 'nvr',
    ip: nvrHostKey,
    mac: nvrMac,
    ...(nvr.serial_number ? { serial_number: nvr.serial_number } : {}),
    status: nvrStatus,
    mem_used_pct: nvr.mem_used_pct,
    uptime_sec: nvr.uptime_sec,
    hdd_temp_c: nvr.hdd.temp_c ?? null,
    cameras_online: nvr.cameras_online,
    cameras_total: nvr.cameras_total,
    cameras_dropped_count: cameraRows.filter((r) => r.dropped).length,
    hdd: {
      status: nvr.hdd.status,
      temp_c: nvr.hdd.temp_c,
      disks: nvr.hdd.drives.map((d) => ({
        id: d.id,
        status: d.status,
        smart_status: d.smart_status ?? undefined,
        temp_c: d.temp_c,
        power_on_days: d.power_on_days,
        power_on_hours: d.power_on_hours,
        reallocated_sectors: d.reallocated_sectors,
        capacity_mb: d.capacity_mb
      }))
    },
    details: {
      drives: nvr.hdd.drives.map((d) => ({ ...d, smart_status: d.smart_status ?? undefined })),
      cameras: cameraRows.map(({ cam, everOnline, dropped }) => ({
        ...cam,
        ever_online: everOnline,
        dropped
      }))
    }
  });
  const nvrLink = resolveDevicePortLink(nvrMac, linkCtx);
  if (nvrLink.source) {
    links.push({
      source: nvrLink.source,
      target: nvrId,
      status: nvrStatus,
      ...(nvrLink.label ? { label: nvrLink.label } : {})
    });
  }
  for (const { cam, everOnline, dropped } of cameraRows) {
    const camId = isPrimary ? `cam:${cam.id}` : `cam:${nvrHostKey}:${cam.id}`;
    const camStatus = cam.online ? 'up' : 'down';
    const camName = `${cam.label} ${cam.name}`.trim();
    pushNode({
      id: camId,
      name: camName,
      ...(camName ? { host_name: camName } : {}),
      type: 'camera',
      ip: cam.ip,
      status: camStatus,
      ever_online: everOnline,
      dropped
    });
    links.push({ source: nvrId, target: camId, status: camStatus });
  }
}

export function appendNvrNodes(
  input: TopologyBuildInput,
  linkCtx: PortLinkCtx,
  lanArpByIp: ReadonlyMap<string, string>,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const targets = input.settings.nvrTargets;
  for (let idx = 0; idx < targets.length; idx += 1) {
    appendSingleNvrTarget(
      input,
      linkCtx,
      lanArpByIp,
      placedMacs,
      pushNode,
      links,
      targets[idx]!,
      idx === 0
    );
  }
}

export function resolveApBackhaulRssi(backhaul: BackhaulInfo | null | undefined): number | null {
  if (!backhaul) return null;
  let best: number | null = null;
  for (const band of [backhaul.g5, backhaul.g24]) {
    if (!band || !hasValidRssi(band.rssi)) continue;
    if (best === null || band.rssi > best) best = band.rssi;
  }
  return best;
}

function formatBackhaulLabel(backhaul: BackhaulInfo | null | undefined): string | undefined {
  if (!backhaul) return undefined;
  const parts: string[] = [];
  const entries: ReadonlyArray<readonly [string, BackhaulInfo['g5']]> = [
    ['5G', backhaul.g5],
    ['2.4G', backhaul.g24]
  ];
  for (const [label, band] of entries) {
    if (!band) continue;
    const segs = [label];
    if (band.mbps !== null) segs.push(`${String(Math.round(band.mbps))}M`);
    if (band.rssi !== null) segs.push(`${String(band.rssi)}dBm`);
    parts.push(segs.join(' '));
  }
  return parts.length > 0 ? parts.join(' / ') : undefined;
}

function buildApTopologyNode(
  input: TopologyBuildInput,
  ap: TopologyBuildInput['wifiData']['aps'][number],
  apMac: string | null,
  apId: string,
  apStatus: 'up' | 'stale'
): TopologyNode {
  const apOv = input.nodeOverrides?.get(apId);
  const apLease = apMac ? input.dhcpLeases.get(apMac) : undefined;
  const apRealName = firstNonEmpty(ap.name, ap.model);
  const apCustomName = firstNonEmpty(apOv?.display_name);
  const apBackhaulRssi = resolveApBackhaulRssi(ap.backhaul);
  return {
    id: apId,
    name: resolveCanonicalNodeName({
      id: apId,
      customName: apCustomName,
      lease: apLease,
      deviceName: apRealName,
      ip: ap.ip,
      mac: apMac
    }),
    host_name: apRealName,
    custom_name: apCustomName,
    router_comment: firstNonEmpty(apLease?.comment),
    ...(apLease?.disabled ? { arp_disabled: true } : {}),
    type: 'ap',
    ip: ap.ip,
    mac: apMac,
    model: ap.model || undefined,
    firmware_version: ap.firmware_version ?? null,
    hardware_version: ap.hardware_version ?? null,
    location: ap.location ?? null,
    role: ap.role ?? null,
    status: apStatus,
    cpu_pct: ap.cpu_pct,
    mem_used_pct: ap.mem_used_pct,
    ...(ap.backhaul ? { backhaul: ap.backhaul } : {}),
    ...(apBackhaulRssi !== null ? { rssi: apBackhaulRssi } : {})
  };
}

function collectNatIsolatedApIds(
  resolvedAps: ReadonlyArray<{
    readonly ap: MeshAp;
    readonly apMac: string | null;
    readonly apId: string;
  }>,
  apIdByMac: ReadonlyMap<string, string>,
  tplinkCtrlIps: ReadonlySet<string>
): Set<string> {
  const isolated = new Set<string>();
  if (tplinkCtrlIps.size === 0) return isolated;
  const parentApIdByApId = new Map<string, string>();
  for (const { ap, apId } of resolvedAps) {
    if (ap.role === 'main_router' && ap.ip && !tplinkCtrlIps.has(ap.ip)) {
      isolated.add(apId);
    }
    const parentMac = normalizeMac(ap.parent_mac);
    const parentApId = parentMac ? apIdByMac.get(parentMac) : undefined;
    if (parentApId && parentApId !== apId) {
      parentApIdByApId.set(apId, parentApId);
    }
  }
  for (const { apId } of resolvedAps) {
    const visited = new Set<string>();
    let cur: string | undefined = apId;
    while (cur && !visited.has(cur)) {
      if (isolated.has(cur)) {
        isolated.add(apId);
        break;
      }
      visited.add(cur);
      cur = parentApIdByApId.get(cur);
    }
  }
  return isolated;
}

function resolveApParentLink(
  input: TopologyBuildInput,
  linkCtx: PortLinkCtx,
  apEntry: {
    readonly ap: MeshAp;
    readonly apMac: string | null;
    readonly apWanMac: string | null;
    readonly apId: string;
  }
): { source: string | undefined; label: string | undefined } {
  const { ap, apMac, apWanMac, apId } = apEntry;
  let apLink = resolveDevicePortLink(apMac, linkCtx);
  if (
    ap.role === 'main_router' &&
    apWanMac &&
    apWanMac !== apMac &&
    (!apLink.label || apLink.source === linkCtx.defaultParentId)
  ) {
    const wanLink = resolveDevicePortLink(apWanMac, linkCtx);
    if (wanLink.source && wanLink.label) apLink = wanLink;
  }
  if (apLink.label) return apLink;
  const prevLink = input.lastKnownLinks?.get(apId);
  if (!prevLink || prevLink.source.startsWith('ap:') || !prevLink.label) return apLink;
  const prevDev = input.devices.get(prevLink.source);
  if (prevDev && prevDev.last_ok_ts !== null && prevDev.miss_count < MAX_STALE_MISSES) {
    return { source: prevLink.source, label: prevLink.label };
  }
  return apLink;
}

export function appendWifiNodes(
  input: TopologyBuildInput,
  ctx: HostBuildCtx,
  linkCtx: PortLinkCtx,
  lanArpByIp: ReadonlyMap<string, string>,
  placedMacs: Set<string>,
  nodes: readonly TopologyNode[],
  pushNode: (node: TopologyNode) => boolean,
  links: TopologyLink[]
): Set<string> {
  const tplinkCtrlIps = new Set(
    input.settings.tplinkHosts
      .map((h) => extractUrlHostname(h))
      .filter((ip): ip is string => Boolean(ip))
  );
  const apIdByMac = new Map<string, string>();
  const resolvedAps = input.wifiData.aps.map((ap, idx) => {
    const apMac = normalizeMac(ap.mac) ?? (ap.ip ? (lanArpByIp.get(ap.ip) ?? null) : null);
    const apId = `ap:${apMac ?? ap.ip ?? firstNonEmpty(ap.name) ?? String(idx)}`;
    if (apMac) {
      apIdByMac.set(apMac, apId);
      placedMacs.add(apMac);
    }
    const wanIp = ap.role === 'main_router' ? (ap.controller_ip ?? ap.ip ?? null) : null;
    const apWanMac = wanIp ? (lanArpByIp.get(wanIp) ?? null) : null;
    if (apWanMac) {
      placedMacs.add(apWanMac);
    }
    return { ap, apMac, apWanMac, apId };
  });

  const apStatus = input.wifiData.stale ? 'stale' : 'up';
  for (const { ap, apMac, apWanMac, apId } of resolvedAps) {
    pushNode(buildApTopologyNode(input, ap, apMac, apId, apStatus));
    const parentMac = normalizeMac(ap.parent_mac);
    const parentApId = parentMac && parentMac !== apMac ? apIdByMac.get(parentMac) : undefined;
    if (parentApId) {
      const bhLabel = formatBackhaulLabel(ap.backhaul);
      links.push({
        source: parentApId,
        target: apId,
        status: apStatus,
        band: 'backhaul',
        ...(ap.backhaul ? { backhaul: ap.backhaul } : {}),
        ...(bhLabel ? { label: bhLabel } : {})
      });
      continue;
    }
    const apLink = resolveApParentLink(input, linkCtx, { ap, apMac, apWanMac, apId });
    if (apLink.source) {
      links.push({
        source: apLink.source,
        target: apId,
        status: apStatus,
        ...(apLink.label ? { label: apLink.label } : {})
      });
    }
  }

  const firstApId = apIdByMac.values().next().value ?? nodes.find((n) => n.type === 'ap')?.id;
  const natIsolatedApIds = collectNatIsolatedApIds(resolvedAps, apIdByMac, tplinkCtrlIps);
  const natIsolatedNodeIds = new Set<string>();
  input.wifiData.clients.forEach((cl, idx) => {
    const mac = normalizeMac(cl.mac);
    if (mac && placedMacs.has(mac)) return;
    if (mac) placedMacs.add(mac);
    const lease = mac ? input.dhcpLeases.get(mac) : undefined;
    const clId = mac
      ? resolveEndpointNodeId(mac, input.nodeIdentities)
      : `wifi:${cl.ip ?? cl.hostname ?? String(idx)}`;
    const clOv = input.nodeOverrides?.get(clId);
    const resolvedIp = cl.ip ?? lease?.ip ?? null;
    const clCustomName = firstNonEmpty(clOv?.display_name);
    const clRealName = firstNonEmpty(cl.hostname, lease?.hostname);
    const clientApMac = normalizeMac(cl.ap_mac);
    const apId =
      (clientApMac ? (apIdByMac.get(clientApMac) ?? `ap:${clientApMac}`) : undefined) ?? firstApId;
    const isNatIsolated = Boolean(apId && natIsolatedApIds.has(apId));
    if (isNatIsolated) natIsolatedNodeIds.add(clId);
    const { stats, statsSources, allIps } = resolveWifiClientStats(
      ctx,
      mac,
      resolvedIp,
      isNatIsolated
    );
    const statsTag = formatStatsSourceTag(statsSources);
    const shouldLink = pushNode({
      id: clId,
      name: resolveCanonicalNodeName({
        id: clId,
        customName: clCustomName,
        lease,
        deviceName: cl.hostname,
        ip: resolvedIp,
        mac
      }),
      host_name: clRealName,
      custom_name: clCustomName,
      router_comment: firstNonEmpty(lease?.comment),
      ...(lease?.disabled ? { arp_disabled: true } : {}),
      type: 'wifi_client',
      ip: resolvedIp,
      ...(allIps.length > 1 ? { all_ips: allIps } : {}),
      mac,
      status: 'up',
      ...(statsTag ? { source: `wifi+${statsTag}`, ...extractHostTelemetry(stats) } : {}),
      band: cl.band,
      rssi: cl.rssi,
      tx_rate_mbps: cl.tx_rate_mbps ?? null,
      rx_rate_mbps: cl.rx_rate_mbps ?? null,
      is_wired: cl.is_wired
    });
    if (shouldLink && apId) {
      const label = formatWifiClientLinkLabel(cl.band, cl.rssi);
      setParentLink(links, {
        source: apId,
        target: clId,
        status: 'up',
        band: cl.band,
        rssi: cl.rssi ?? undefined,
        ...(label ? { label } : {})
      });
    }
  });
  return natIsolatedNodeIds;
}
