/**
 * Topology node builders for routers, switches, hosts, NVR cameras, and Wi-Fi devices.
 */
import { numOrNull } from '../shared/format.ts';
import { normalizeMac } from '../shared/mac.ts';
import type {
  BackhaulInfo,
  HubKind,
  TopologyLink,
  TopologyNode,
  WifiBand
} from '../shared/types.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { isPublicIp } from './ipUtils.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import { classificationToJson, classifyMultiMacPort } from './portClassifier.ts';
import type { TopologyBuildInput } from './topologyBuilder.ts';
import { type ParentTuple, WAN_NAME_RE } from './topologyTree.ts';

export const MAX_STALE_MISSES = 3;
const HUB_MIN_MACS = 2;

function linuxHostname(hstats: Record<string, unknown> | undefined): string | null {
  const sd = typeof hstats?.sys_descr === 'string' ? hstats.sys_descr.trim() : '';
  const parts = sd.split(/\s+/);
  if (parts.length >= 2 && parts[0]?.toLowerCase() === 'linux' && parts[1]) {
    return parts[1];
  }
  return null;
}

interface ActivePortMeta {
  readonly port: string;
  readonly label: string;
  readonly display: string;
  readonly status: string;
}

interface ActiveAccessPort {
  readonly sw: ManagedDevice;
  readonly ifIdx: number;
  readonly macsOnPort: ReadonlySet<string>;
  readonly portInfo: ActivePortMeta | undefined;
}

function appendRouterAccessPorts(
  routers: readonly ManagedDevice[],
  managedMacs: ReadonlySet<string>,
  out: ActiveAccessPort[]
): void {
  const sortedRouters = [...routers].sort((a, b) => a.id.localeCompare(b.id));
  for (const r of sortedRouters) {
    if (!r.topo?.fdb?.length) continue;
    const defaultWanIdx = new Set(r.topo.default_wan_if_indices ?? []);
    const ifacesByIf = new Map((r.metrics?.interfaces ?? []).map((it) => [it.if_index, it]));
    const byPort = groupFdbByPort(r);
    for (const [ifIdx, macsOnPort] of [...byPort.entries()].sort(([a], [b]) => a - b)) {
      if (defaultWanIdx.has(ifIdx)) continue;
      if (isUplinkPort(r, macsOnPort, managedMacs)) continue;
      const iface = ifacesByIf.get(ifIdx);
      if (iface && iface.status !== 'up') continue;
      const ifName = firstNonEmpty(iface?.name);
      if (ifName && (/^bridge/i.test(ifName) || WAN_NAME_RE.test(ifName))) continue;
      const portInfo: ActivePortMeta | undefined = ifName
        ? { port: ifName, label: ifName, display: ifName, status: iface?.status ?? 'up' }
        : undefined;
      out.push({ sw: r, ifIdx, macsOnPort, portInfo });
    }
  }
}

function iterActiveAccessPorts(
  switches: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  routers: readonly ManagedDevice[] = []
): ActiveAccessPort[] {
  const out: ActiveAccessPort[] = [];
  for (const sw of sortSwitchesByDepthDesc(switches, depthMap)) {
    const portsByIf = new Map((sw.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const byPort = groupFdbByPort(sw);
    for (const [ifIdx, macsOnPort] of [...byPort.entries()].sort(([a], [b]) => a - b)) {
      if (isUplinkPort(sw, macsOnPort, managedMacs)) continue;
      const portInfo = portsByIf.get(ifIdx);
      if (portInfo && portInfo.status !== 'up') continue;
      out.push({ sw, ifIdx, macsOnPort, portInfo });
    }
  }
  appendRouterAccessPorts(routers, managedMacs, out);
  return out;
}

export interface HostBuildCtx {
  readonly input: TopologyBuildInput;
  readonly allIpsByMac: ReadonlyMap<string, string[]>;
  readonly lanArpByMac: ReadonlyMap<string, string>;
}

type HostStatsSource = 'snmpv3' | 'win_exporter' | null;

function pickHostIpAndStats(
  ctx: HostBuildCtx,
  mac: string
): {
  ip: string | null;
  stats: Record<string, unknown>;
  statsSource: HostStatsSource;
  allIps: string[];
} {
  const ips = ctx.allIpsByMac.get(mac) ?? [];
  const leaseIp = ctx.input.dhcpLeases.get(mac)?.ip ?? null;
  const sources: ReadonlyArray<
    readonly [HostStatsSource, ReadonlyMap<string, Record<string, unknown>> | undefined]
  > = [
    ['snmpv3', ctx.input.hostSnmpStats],
    ['win_exporter', ctx.input.winHostData]
  ];
  for (const [source, map] of sources) {
    if (!map) continue;
    for (const candidate of ips) {
      const hit = map.get(candidate);
      if (hit && Object.keys(hit).length > 0) {
        return { ip: candidate, stats: hit, statsSource: source, allIps: ips };
      }
    }
    if (leaseIp) {
      const hit = map.get(leaseIp);
      if (hit && Object.keys(hit).length > 0) {
        return {
          ip: leaseIp,
          stats: hit,
          statsSource: source,
          allIps: ips.length > 0 ? ips : [leaseIp]
        };
      }
    }
  }
  return {
    ip: ctx.lanArpByMac.get(mac) ?? leaseIp ?? null,
    stats: {},
    statsSource: null,
    allIps: ips
  };
}

function firstNonEmpty(...values: ReadonlyArray<string | null | undefined>): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return null;
}

export function extractHostFromSetting(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://')) return new URL(trimmed).hostname;
  } catch {
    // Fall through to raw trimmed string
  }
  return trimmed.split(':')[0] ?? trimmed;
}

export interface PortLinkCtx {
  readonly switches: readonly ManagedDevice[];
  readonly routers: readonly ManagedDevice[];
  readonly managedMacs: ReadonlySet<string>;
  readonly depthMap: ReadonlyMap<string, number>;
  readonly defaultParentId: string | undefined;
}

function isUplinkPort(
  sw: ManagedDevice,
  macsOnPort: ReadonlySet<string>,
  managedMacs: ReadonlySet<string>
): boolean {
  for (const m of macsOnPort) {
    if (managedMacs.has(m) && !sw.macs.has(m)) return true;
  }
  return false;
}

function groupFdbByPort(sw: ManagedDevice): Map<number, Set<string>> {
  const byPort = new Map<number, Set<string>>();
  for (const f of sw.topo?.fdb ?? []) {
    let set = byPort.get(f.if_index);
    if (!set) {
      set = new Set<string>();
      byPort.set(f.if_index, set);
    }
    set.add(f.mac);
  }
  return byPort;
}

function sortSwitchesByDepthDesc(
  switches: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>
): ManagedDevice[] {
  return [...switches].sort((a, b) => (depthMap.get(b.id) ?? 1) - (depthMap.get(a.id) ?? 1));
}

function resolveDevicePortLink(
  mac: string | null | undefined,
  linkCtx: PortLinkCtx
): { source: string | undefined; label: string | undefined } {
  const normMac = normalizeMac(mac);
  if (!normMac) return { source: linkCtx.defaultParentId, label: undefined };

  for (const port of iterActiveAccessPorts(
    linkCtx.switches,
    linkCtx.depthMap,
    linkCtx.managedMacs
  )) {
    if (!port.macsOnPort.has(normMac)) continue;
    const label = firstNonEmpty(port.portInfo?.display) ?? `if${String(port.ifIdx)}`;
    return { source: port.sw.id, label };
  }

  const sortedRouters = [...linkCtx.routers].sort((a, b) => a.id.localeCompare(b.id));
  for (const router of sortedRouters) {
    const ifaces = router.metrics?.interfaces ?? [];
    for (const row of router.topo?.fdb ?? []) {
      if (normalizeMac(row.mac) !== normMac) continue;
      const iface = ifaces.find((it) => it.if_index === row.if_index);
      if (iface && iface.status === 'down') continue;
      const ifName = firstNonEmpty(iface?.name);
      if (!ifName || /^bridge/i.test(ifName)) continue;
      return { source: router.id, label: ifName };
    }
  }

  for (const router of sortedRouters) {
    const hit = (router.topo?.arp ?? []).find((row) => normalizeMac(row.mac) === normMac);
    if (!hit) continue;
    const ifaceName = firstNonEmpty(
      router.metrics?.interfaces?.find((it) => it.if_index === hit.if_index)?.name
    );
    if (ifaceName) return { source: router.id, label: ifaceName };
  }

  return { source: linkCtx.defaultParentId, label: undefined };
}

function resolveCanonicalNodeName(opts: {
  readonly id: string;
  readonly customName?: string | null;
  readonly lease?: { readonly comment?: string | null; readonly hostname?: string | null } | null;
  readonly parentTag?: string | null;
  readonly deviceName?: string | null;
  readonly ip?: string | null;
  readonly mac?: string | null;
}): string {
  return (
    firstNonEmpty(
      opts.customName,
      opts.lease?.comment,
      opts.lease?.hostname,
      opts.parentTag,
      opts.deviceName,
      opts.ip,
      opts.mac
    ) ?? opts.id
  );
}

function findLeaseForDevice(
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  macs: Iterable<string>
): DhcpLeaseEntry | undefined {
  for (const raw of macs) {
    const m = normalizeMac(raw);
    if (!m) continue;
    const hit = dhcpLeases.get(m);
    if (hit) return hit;
  }
  return undefined;
}

const HYPERVISOR_DESCR_RE =
  /vmware\s+esxi|\besxi\b|\bproxmox\b|\bxcp-ng\b|\bxenserver\b|\bhyper-v\b/i;

function isSnmpHypervisorStats(stats: Record<string, unknown>): boolean {
  if (stats.is_hypervisor === true) return true;
  const sysDescr = typeof stats.sys_descr === 'string' ? stats.sys_descr : '';
  if (sysDescr && HYPERVISOR_DESCR_RE.test(sysDescr)) return true;
  if (Array.isArray(stats.storage)) {
    return stats.storage.some((vol) => {
      if (!vol || typeof vol !== 'object') return false;
      const name = (vol as Record<string, unknown>).name;
      return typeof name === 'string' && /^\/?vmfs/i.test(name.trim());
    });
  }
  return false;
}

function findPromotableHypervisorMac(
  leafMacs: readonly string[],
  ctx: HostBuildCtx
): string | null {
  const matches: string[] = [];
  for (const mac of leafMacs) {
    const { stats } = pickHostIpAndStats(ctx, mac);
    if (isSnmpHypervisorStats(stats)) matches.push(mac);
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function buildHostNode(
  ctx: HostBuildCtx,
  opts: {
    id: string;
    mac: string;
    ip: string | null;
    stats: Record<string, unknown>;
    allIps: string[];
    status: 'up' | 'arp';
    source: string;
    parentTag?: string | null;
  }
): TopologyNode {
  const ov = ctx.input.nodeOverrides?.get(opts.id);
  const lease = ctx.input.dhcpLeases.get(opts.mac);
  const hasStats = Object.keys(opts.stats).length > 0;
  const realNm = firstNonEmpty(linuxHostname(opts.stats), lease?.hostname);
  const aliasNm = firstNonEmpty(lease?.comment);
  const customNm = firstNonEmpty(ov?.display_name);
  const resolvedIp = opts.ip ?? lease?.ip ?? null;
  const primaryName = resolveCanonicalNodeName({
    id: opts.id,
    customName: customNm,
    lease,
    parentTag: opts.parentTag,
    deviceName: linuxHostname(opts.stats),
    ip: resolvedIp,
    mac: opts.mac
  });
  const rawTemp = numOrNull(opts.stats.temp_c);
  const cleanTemp = rawTemp !== null && rawTemp > 0 ? rawTemp : null;
  const isPub = isPublicIp(resolvedIp);
  const storage = Array.isArray(opts.stats.storage)
    ? (opts.stats.storage as TopologyNode['storage'])
    : undefined;
  return {
    id: opts.id,
    name: primaryName,
    type: 'host',
    ip: resolvedIp,
    all_ips: opts.allIps.length > 1 ? opts.allIps : undefined,
    mac: opts.mac,
    vendor: ctx.input.oui.lookup(opts.mac),
    status: opts.status,
    source: opts.source,
    ...(isSnmpHypervisorStats(opts.stats) ? { is_hypervisor: true } : {}),
    ...(lease?.disabled ? { arp_disabled: true } : {}),
    zone: isPub ? 'public' : undefined,
    real_name: realNm,
    custom_name: customNm,
    alias: aliasNm,
    parent_tag: opts.parentTag ?? null,
    cpu_pct: hasStats ? numOrNull(opts.stats.cpu_pct) : null,
    mem_used_pct: hasStats ? numOrNull(opts.stats.mem_used_pct) : null,
    temp_c: cleanTemp,
    fan_rpm: hasStats ? numOrNull(opts.stats.fan_rpm) : null,
    uptime_sec: hasStats ? numOrNull(opts.stats.uptime_sec) : null,
    storage,
    storage_used_pct: hasStats ? numOrNull(opts.stats.storage_used_pct) : null
  };
}

function appendRouterWanNodes(
  r: ManagedDevice,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const defaultWanIdx = new Set(r.topo?.default_wan_if_indices ?? []);
  for (const it of r.metrics?.interfaces ?? []) {
    if (!defaultWanIdx.has(it.if_index) && !WAN_NAME_RE.test(it.name)) continue;
    const wanId = `wan:${r.id}:${it.name}`;
    pushNode({ id: wanId, name: it.name, type: 'wan', status: it.status });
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

export function appendRouterNodes(
  routers: readonly ManagedDevice[],
  parentMap: ReadonlyMap<string, ParentTuple>,
  ctx: HostBuildCtx,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  for (const r of routers) {
    const m = r.metrics;
    const routerMac = r.macs.values().next().value ?? null;
    const ov = ctx.input.nodeOverrides?.get(r.id);
    const lease = findLeaseForDevice(ctx.input.dhcpLeases, r.macs);
    const parent = parentMap.get(r.id);
    const parentTag = parent ? firstNonEmpty(parent[2]) : null;
    const customNm = firstNonEmpty(ov?.display_name);
    const primaryName = resolveCanonicalNodeName({
      id: r.id,
      customName: customNm,
      lease,
      parentTag,
      deviceName: r.name,
      ip: r.ip,
      mac: routerMac
    });
    pushNode({
      id: r.id,
      name: primaryName,
      real_name: r.name,
      custom_name: customNm,
      alias: firstNonEmpty(lease?.comment),
      ...(lease?.disabled ? { arp_disabled: true } : {}),
      type: 'router',
      ip: r.ip,
      ...(routerMac ? { mac: routerMac } : {}),
      status: r.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
      cpu_pct: m?.cpu_pct ?? null,
      mem_used_pct: m?.mem_used_pct ?? null,
      temp_c: m?.temp_c ?? null,
      fan_rpm: m?.fan_rpm ?? null,
      uptime_sec: m?.uptime_sec ?? null,
      storage_used_pct: m?.storage_used_pct ?? null,
      storage: m?.storage as TopologyNode['storage'],
      ...(m?.queues?.length ? { queues: m.queues } : {})
    });
    if (parent) {
      const linkLabel = firstNonEmpty(parent[1], parent[2]);
      links.push({
        source: parent[0],
        target: r.id,
        ...(linkLabel ? { label: linkLabel } : {}),
        status: r.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up'
      });
    }
    appendRouterWanNodes(r, pushNode, links);
  }
}

function appendSwitchAccessHosts(
  switches: readonly ManagedDevice[],
  routers: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const oui = ctx.input.oui;
  const discoveryPending = ctx.input.initialDiscoveryDone === false;
  const hostSeenOnAccess = new Set<string>();
  const placeAccessHost = (
    mac: string,
    sourceId: string,
    linkLabel: string | undefined,
    parentTag: string | null,
    isRouterSource = false
  ): void => {
    const { ip, stats, statsSource, allIps } = pickHostIpAndStats(ctx, mac);
    const nid = `host:${mac}`;
    const rw = isRouterSource ? ctx.input.routerWifiClients?.get(mac) : undefined;
    const baseNode = buildHostNode(ctx, {
      id: nid,
      mac,
      ip,
      stats,
      allIps,
      status: 'up',
      source: statsSource ? `fdb+arp+${statsSource}` : ip ? 'fdb+arp' : 'fdb',
      parentTag
    });
    pushNode(
      rw && baseNode.type === 'host' ? { ...baseNode, band: rw.band, rssi: rw.rssi } : baseNode
    );
    const wifiLabel = rw ? formatWifiClientLinkLabel(rw.band, rw.rssi) : undefined;
    const finalLabel = wifiLabel ?? linkLabel;
    links.push({
      source: sourceId,
      target: nid,
      status: 'up',
      ...(rw ? { band: rw.band } : {}),
      ...(rw && rw.rssi !== null ? { rssi: rw.rssi } : {}),
      ...(finalLabel !== undefined ? { label: finalLabel } : {})
    });
    hostSeenOnAccess.add(mac);
    placedMacs.add(mac);
  };

  for (const { sw, ifIdx, macsOnPort, portInfo } of iterActiveAccessPorts(
    switches,
    depthMap,
    managedMacs,
    routers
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

    const placeRouterWifi = (): string[] => {
      if (sw.role !== 'router' || !ctx.input.routerWifiClients?.size) return leafMacs;
      const nonWifi: string[] = [];
      for (const m of leafMacs) {
        if (ctx.input.routerWifiClients.has(m)) {
          placeAccessHost(m, sw.id, plbl, pCustomLbl, true);
        } else {
          nonWifi.push(m);
        }
      }
      return nonWifi;
    };
    const remainingMacs = placeRouterWifi();
    if (remainingMacs.length === 1) {
      const singleMac = remainingMacs[0];
      if (!singleMac) continue;
      placeAccessHost(singleMac, sw.id, plbl, pCustomLbl, sw.role === 'router');
      continue;
    }
    if (remainingMacs.length < HUB_MIN_MACS) continue;
    const hvMac = findPromotableHypervisorMac(remainingMacs, ctx);
    if (hvMac) {
      placeAccessHost(hvMac, sw.id, plbl, pCustomLbl);
      const hvNodeId = `host:${hvMac}`;
      for (const m of remainingMacs) {
        if (m === hvMac) continue;
        placeAccessHost(m, hvNodeId, undefined, null);
      }
      continue;
    }
    const hubId = `hub:${sw.id}:if${String(ifIdx)}`;
    const hubOv = ctx.input.nodeOverrides?.get(hubId);
    const cls = classifyMultiMacPort(remainingMacs, oui, null, hubOv ?? null, discoveryPending);
    pushNode({
      id: hubId,
      name: hubOv?.display_name ?? pCustomLbl ?? plbl,
      type: 'hub',
      hub_kind: cls.kind as HubKind,
      mac_count: remainingMacs.length,
      status: 'up',
      source: 'fdb',
      classification: classificationToJson(cls)
    });
    links.push({ source: sw.id, target: hubId, label: plbl, status: 'up' });
    for (const m of remainingMacs) placeAccessHost(m, hubId, undefined, null);
  }
}

export function appendSwitchNodes(
  switches: readonly ManagedDevice[],
  routers: readonly ManagedDevice[],
  parentMap: ReadonlyMap<string, ParentTuple>,
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  for (const sw of switches) {
    const ports = sw.metrics?.ports ?? [];
    const swOv = ctx.input.nodeOverrides?.get(sw.id);
    const swMacs = sw.topo?.bridge_mac ? [sw.topo.bridge_mac, ...sw.macs] : sw.macs;
    const lease = findLeaseForDevice(ctx.input.dhcpLeases, swMacs);
    const parent = parentMap.get(sw.id);
    const parentTag = parent ? firstNonEmpty(parent[2]) : null;
    const customNm = firstNonEmpty(swOv?.display_name);
    const primaryName = resolveCanonicalNodeName({
      id: sw.id,
      customName: customNm,
      lease,
      parentTag,
      deviceName: sw.name,
      ip: sw.ip,
      mac: sw.topo?.bridge_mac ?? null
    });
    pushNode({
      id: sw.id,
      name: primaryName,
      real_name: sw.name,
      custom_name: customNm,
      alias: firstNonEmpty(lease?.comment),
      ...(lease?.disabled ? { arp_disabled: true } : {}),
      type: 'switch',
      ip: sw.ip,
      mac: sw.topo?.bridge_mac ?? null,
      sys_descr: sw.sys_descr || null,
      status: sw.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
      uptime_sec: sw.metrics?.uptime_sec ?? null,
      temp_c: sw.metrics?.temp_c ?? null,
      fan_rpm: sw.metrics?.fan_rpm ?? null,
      ports_up: ports.filter((p) => p.status === 'up').length,
      ports_total: ports.length,
      source: `snmpv${sw.version}`,
      details: { ports }
    });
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
    ctx,
    placedMacs,
    pushNode,
    links
  );
}

export function appendArpFallbackHosts(
  routers: readonly ManagedDevice[],
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const primaryRouter = routers[0];
  if (!primaryRouter) return;
  for (const [mac, fallbackIp] of ctx.lanArpByMac) {
    if (placedMacs.has(mac)) continue;
    const { ip, stats, statsSource, allIps } = pickHostIpAndStats(ctx, mac);
    const useIp = ip ?? fallbackIp;
    const hasStats = statsSource !== null;
    const nid = `arp:${mac}`;
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip: useIp,
      stats,
      allIps,
      status: hasStats ? 'up' : 'arp',
      source: statsSource ? `arp+${statsSource}` : 'arp_fallback'
    });
    pushNode(node);
    const isPub = node.zone === 'public';
    const statsLabel = statsSource === 'win_exporter' ? 'win_exporter' : 'SNMPv3';
    const label = isPub
      ? hasStats
        ? `WAN / ${statsLabel}`
        : 'Pública / DMZ'
      : hasStats
        ? statsLabel
        : 'Caché ARP';
    links.push({
      source: primaryRouter.id,
      target: nid,
      status: hasStats ? 'up' : 'arp',
      label
    });
    placedMacs.add(mac);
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
  const nvr = input.nvrData;
  if (!nvr) return;
  const nvrId = 'nvr:main';
  const nvrHostKey = extractHostFromSetting(input.settings.nvrHost);
  const nvrMac = nvrHostKey ? (lanArpByIp.get(nvrHostKey) ?? null) : null;
  if (nvrMac) placedMacs.add(nvrMac);
  const nvrStatus = input.nvrLastErr ? 'stale' : 'up';
  pushNode({
    id: nvrId,
    name: firstNonEmpty(nvr.device_name, input.settings.nvrHost) ?? nvrId,
    type: 'nvr',
    ip: input.settings.nvrHost,
    mac: nvrMac,
    status: nvrStatus,
    mem_used_pct: nvr.mem_used_pct,
    uptime_sec: nvr.uptime_sec,
    hdd_temp_c: nvr.hdd.temp_c ?? null,
    cameras_online: nvr.cameras_online,
    cameras_total: nvr.cameras_total,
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
      drives: nvr.hdd.drives.map((d) => ({
        ...d,
        smart_status: d.smart_status ?? undefined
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
  for (const cam of nvr.cameras) {
    const camId = `cam:${cam.id}`;
    const camStatus = cam.online ? 'up' : 'down';
    pushNode({
      id: camId,
      name: `${cam.label} ${cam.name}`,
      type: 'camera',
      ip: cam.ip,
      status: camStatus
    });
    links.push({ source: nvrId, target: camId, status: camStatus });
  }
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

export function formatWifiClientLinkLabel(band: WifiBand, rssi: number | null): string | undefined {
  if (rssi !== null && rssi !== 0 && band !== 'unknown' && band !== 'wired') {
    return `${band} ${String(rssi)}dBm`;
  }
  return band !== 'unknown' ? band : undefined;
}

export function appendWifiNodes(
  input: TopologyBuildInput,
  linkCtx: PortLinkCtx,
  lanArpByIp: ReadonlyMap<string, string>,
  placedMacs: Set<string>,
  nodes: readonly TopologyNode[],
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const apIdByMac = new Map<string, string>();
  const resolvedAps = input.wifiData.aps.map((ap, idx) => {
    const apMac = normalizeMac(ap.mac) ?? (ap.ip ? (lanArpByIp.get(ap.ip) ?? null) : null);
    const apId = `ap:${apMac ?? ap.ip ?? firstNonEmpty(ap.name) ?? String(idx)}`;
    if (apMac) {
      apIdByMac.set(apMac, apId);
      placedMacs.add(apMac);
    }
    return { ap, apMac, apId };
  });

  const apStatus = input.wifiData.stale ? 'stale' : 'up';
  for (const { ap, apMac, apId } of resolvedAps) {
    const apOv = input.nodeOverrides?.get(apId);
    const apLease = apMac ? input.dhcpLeases.get(apMac) : undefined;
    const apRealName = firstNonEmpty(ap.name, ap.model);
    const apCustomName = firstNonEmpty(apOv?.display_name);
    pushNode({
      id: apId,
      name: resolveCanonicalNodeName({
        id: apId,
        customName: apCustomName,
        lease: apLease,
        deviceName: apRealName,
        ip: ap.ip,
        mac: apMac
      }),
      real_name: apRealName,
      custom_name: apCustomName,
      alias: firstNonEmpty(apLease?.comment),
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
      mem_used_pct: ap.mem_used_pct
    });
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
    const apLink = resolveDevicePortLink(apMac, linkCtx);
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
  input.wifiData.clients.forEach((cl, idx) => {
    const mac = normalizeMac(cl.mac);
    if (mac && placedMacs.has(mac)) return;
    if (mac) placedMacs.add(mac);
    const lease = mac ? input.dhcpLeases.get(mac) : undefined;
    const clId = `wifi:${mac ?? cl.ip ?? cl.hostname ?? String(idx)}`;
    const clOv = input.nodeOverrides?.get(clId);
    const resolvedIp = cl.ip ?? lease?.ip ?? null;
    const clCustomName = firstNonEmpty(clOv?.display_name);
    const clRealName = firstNonEmpty(cl.hostname, lease?.hostname);
    pushNode({
      id: clId,
      name: resolveCanonicalNodeName({
        id: clId,
        customName: clCustomName,
        lease,
        deviceName: cl.hostname,
        ip: resolvedIp,
        mac
      }),
      real_name: clRealName,
      custom_name: clCustomName,
      alias: firstNonEmpty(lease?.comment),
      ...(lease?.disabled ? { arp_disabled: true } : {}),
      type: 'wifi_client',
      ip: resolvedIp,
      mac,
      status: 'up',
      band: cl.band,
      rssi: cl.rssi,
      tx_rate_mbps: cl.tx_rate_mbps ?? null,
      rx_rate_mbps: cl.rx_rate_mbps ?? null,
      is_wired: cl.is_wired
    });
    const clientApMac = normalizeMac(cl.ap_mac);
    const apId =
      (clientApMac ? (apIdByMac.get(clientApMac) ?? `ap:${clientApMac}`) : undefined) ?? firstApId;
    if (apId) {
      const label = formatWifiClientLinkLabel(cl.band, cl.rssi);
      links.push({
        source: apId,
        target: clId,
        status: 'up',
        band: cl.band,
        rssi: cl.rssi ?? undefined,
        ...(label ? { label } : {})
      });
    }
  });
}
