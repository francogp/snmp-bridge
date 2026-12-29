/**
 * Topology node builders for routers, switches, hosts, NVR cameras, and Wi-Fi devices.
 */
import { hasValidRssi } from '../shared/alertRegistry.ts';
import { numOrNull } from '../shared/format.ts';
import { recalcUplinkEndpointQuality } from '../shared/linkQuality.ts';
import { normalizeMac } from '../shared/mac.ts';
import { formatRouterFallbackLinkLabel } from '../shared/routerFallbackLabels.ts';
import { DEFAULT_THRESHOLDS } from '../shared/thresholds.ts';
import type {
  AnchoredPortInfo,
  BackhaulInfo,
  HubKind,
  MeshAp,
  TopologyLink,
  TopologyNode,
  WifiBand
} from '../shared/types.ts';
import { isWolStandbyPort } from '../shared/wol.ts';
import type { DbPortAnchor } from './db.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { isPublicIp } from './ipUtils.ts';
import { MS_PER_SECOND, type ManagedDevice } from './pollerUtils.ts';
import { classificationToJson, classifyMultiMacPort } from './portClassifier.ts';
import { resolveEndpointNodeId, setParentLink } from './topologyAssembly.ts';
import type { TopologyBuildInput } from './topologyBuilder.ts';
import { type ParentTuple, resolvePortLabelManagedDeviceId, WAN_NAME_RE } from './topologyTree.ts';
import { extractUrlHostname } from './tplinkHttpHelpers.ts';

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

export interface ActivePortMeta {
  readonly port: string;
  readonly label: string;
  readonly display: string;
  readonly status: string;
  readonly speed_mbps: number | null;
}

export interface ActiveAccessPort {
  readonly sw: ManagedDevice;
  readonly ifIdx: number;
  readonly macsOnPort: ReadonlySet<string>;
  readonly portInfo: ActivePortMeta | undefined;
}

interface RouterPortLookup {
  readonly router: ManagedDevice;
  readonly defaultWanIdx: ReadonlySet<number>;
  readonly ifacesByIf: ReadonlyMap<
    number,
    NonNullable<NonNullable<ManagedDevice['metrics']>['interfaces']>[number]
  >;
  readonly byPort: ReadonlyMap<number, ReadonlySet<string>>;
}

function buildRouterPortLookup(router: ManagedDevice): RouterPortLookup {
  return {
    router,
    defaultWanIdx: new Set(router.topo?.default_wan_if_indices ?? []),
    ifacesByIf: new Map((router.metrics?.interfaces ?? []).map((it) => [it.if_index, it])),
    byPort: groupFdbByPort(router)
  };
}

function buildRouterAccessPortMeta(
  lookup: RouterPortLookup,
  ifIdx: number,
  macsOnPort: ReadonlySet<string>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  apMacs?: ReadonlySet<string>
): ActiveAccessPort | null {
  if (lookup.defaultWanIdx.has(ifIdx)) return null;
  const iface = lookup.ifacesByIf.get(ifIdx);
  if (iface && iface.status !== 'up') return null;
  const ifName = firstNonEmpty(iface?.name);
  if (isUplinkPort(lookup.router, macsOnPort, managedMacs, managedNameToId, ifName, apMacs)) {
    return null;
  }
  if (ifName && (/\bbridge\b/i.test(ifName) || WAN_NAME_RE.test(ifName))) return null;
  const portInfo: ActivePortMeta | undefined = ifName
    ? {
        port: ifName,
        label: ifName,
        display: ifName,
        status: iface?.status ?? 'up',
        speed_mbps: iface?.speed_mbps && iface.speed_mbps > 0 ? iface.speed_mbps : null
      }
    : undefined;
  return { sw: lookup.router, ifIdx, macsOnPort, portInfo };
}

function appendRouterAccessPorts(
  routers: readonly ManagedDevice[],
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  out: ActiveAccessPort[],
  apMacs?: ReadonlySet<string>
): void {
  const sortedRouters = [...routers].sort((a, b) => a.id.localeCompare(b.id));
  for (const r of sortedRouters) {
    if (!r.topo?.fdb?.length) continue;
    const lookup = buildRouterPortLookup(r);
    for (const [ifIdx, macsOnPort] of [...lookup.byPort.entries()].sort(([a], [b]) => a - b)) {
      const entry = buildRouterAccessPortMeta(
        lookup,
        ifIdx,
        macsOnPort,
        managedMacs,
        managedNameToId,
        apMacs
      );
      if (entry) out.push(entry);
    }
  }
}

export function iterActiveAccessPorts(
  switches: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  routers: readonly ManagedDevice[] = [],
  apMacs?: ReadonlySet<string>
): ActiveAccessPort[] {
  const out: ActiveAccessPort[] = [];
  for (const sw of sortSwitchesByDepthDesc(switches, depthMap)) {
    const portsByIf = new Map((sw.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const byPort = groupFdbByPort(sw);
    for (const [ifIdx, macsOnPort] of [...byPort.entries()].sort(([a], [b]) => a - b)) {
      const rawPort = portsByIf.get(ifIdx);
      if (rawPort && rawPort.status !== 'up') continue;
      if (isUplinkPort(sw, macsOnPort, managedMacs, managedNameToId, rawPort?.display, apMacs)) {
        continue;
      }
      const portInfo: ActivePortMeta | undefined = rawPort
        ? {
            port: rawPort.port,
            label: rawPort.label,
            display: rawPort.display,
            status: rawPort.status,
            speed_mbps: rawPort.speed_mbps > 0 ? rawPort.speed_mbps : null
          }
        : undefined;
      out.push({ sw, ifIdx, macsOnPort, portInfo });
    }
  }
  appendRouterAccessPorts(routers, managedMacs, managedNameToId, out, apMacs);
  return out;
}

export interface HostBuildCtx {
  readonly input: TopologyBuildInput;
  readonly allIpsByMac: ReadonlyMap<string, string[]>;
  readonly lanArpByMac: ReadonlyMap<string, string>;
  readonly lanArpMacsByIp: ReadonlyMap<string, ReadonlySet<string>>;
  readonly managedIpToId: ReadonlyMap<string, string>;
  readonly dhcpOwnerNodesByIp: ReadonlyMap<string, ReadonlySet<string>>;
}

function isIpOwnedByOtherCanonicalNode(
  ip: string,
  candidateMac: string | null | undefined,
  ctx: HostBuildCtx
): boolean {
  const candNodeId = candidateMac
    ? resolveEndpointNodeId(candidateMac, ctx.input.nodeIdentities)
    : null;
  const managedId = ctx.managedIpToId.get(ip);
  if (managedId && managedId !== candNodeId) return true;

  const arpMacs = ctx.lanArpMacsByIp.get(ip);
  if (arpMacs && arpMacs.size > 0) {
    if (!candNodeId) return true;
    for (const arpMac of arpMacs) {
      if (resolveEndpointNodeId(arpMac, ctx.input.nodeIdentities) === candNodeId) {
        return false;
      }
    }
    return true;
  }

  const dhcpOwners = ctx.dhcpOwnerNodesByIp.get(ip);
  if (dhcpOwners && dhcpOwners.size > 0) {
    return !candNodeId || !dhcpOwners.has(candNodeId);
  }
  return false;
}

type HostStatsSource = 'snmpv3' | 'win_exporter' | null;

function lookupHostStatsByIps(
  ctx: HostBuildCtx,
  candidates: readonly string[]
): {
  ip: string;
  stats: Record<string, unknown>;
  statsSource: Exclude<HostStatsSource, null>;
} | null {
  const sources: ReadonlyArray<
    readonly [
      Exclude<HostStatsSource, null>,
      ReadonlyMap<string, Record<string, unknown>> | undefined
    ]
  > = [
    ['snmpv3', ctx.input.hostSnmpStats],
    ['win_exporter', ctx.input.winHostData]
  ];
  for (const [source, map] of sources) {
    if (!map) continue;
    for (const candidate of candidates) {
      const hit = map.get(candidate);
      if (hit && Object.keys(hit).length > 0) {
        return { ip: candidate, stats: hit, statsSource: source };
      }
    }
  }
  return null;
}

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
  const rawCandidates = leaseIp ? [...ips, leaseIp] : ips;
  const candidates = rawCandidates.filter((ip) => !isIpOwnedByOtherCanonicalNode(ip, mac, ctx));
  const found = lookupHostStatsByIps(ctx, candidates);
  if (found) {
    return {
      ip: found.ip,
      stats: found.stats,
      statsSource: found.statsSource,
      allIps: ips.length > 0 ? ips : [found.ip]
    };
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
  readonly managedNameToId: ReadonlyMap<string, string>;
}

function isUplinkPort(
  sw: ManagedDevice,
  macsOnPort: ReadonlySet<string>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  portLabel?: string | null,
  apMacs?: ReadonlySet<string>
): boolean {
  for (const m of macsOnPort) {
    if (managedMacs.has(m) && !sw.macs.has(m)) return true;
    if (apMacs?.has(m)) return true;
  }
  return resolvePortLabelManagedDeviceId(portLabel, sw.id, managedNameToId) !== null;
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
    linkCtx.managedMacs,
    linkCtx.managedNameToId,
    linkCtx.routers
  )) {
    if (!port.macsOnPort.has(normMac)) continue;
    const label = firstNonEmpty(port.portInfo?.display) ?? `if${String(port.ifIdx)}`;
    return { source: port.sw.id, label };
  }

  const sortedRouters = [...linkCtx.routers].sort((a, b) => a.id.localeCompare(b.id));
  for (const router of sortedRouters) {
    let lookup: RouterPortLookup | null = null;
    for (const hit of router.topo?.arp ?? []) {
      if (normalizeMac(hit.mac) !== normMac) continue;
      lookup ??= buildRouterPortLookup(router);
      const entry = buildRouterAccessPortMeta(
        lookup,
        hit.if_index,
        lookup.byPort.get(hit.if_index) ?? new Set(),
        linkCtx.managedMacs,
        linkCtx.managedNameToId
      );
      if (entry?.portInfo) {
        return { source: router.id, label: entry.portInfo.port };
      }
    }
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

interface HostTelemetryFields {
  readonly cpu_pct: number | null;
  readonly mem_used_pct: number | null;
  readonly temp_c: number | null;
  readonly hdd_temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly uptime_sec: number | null;
  readonly storage: TopologyNode['storage'];
  readonly storage_used_pct: number | null;
  readonly sys_descr?: string;
  readonly serial_number?: string;
}

function extractHostTelemetry(stats: Record<string, unknown>): HostTelemetryFields {
  const hasStats = Object.keys(stats).length > 0;
  const rawTemp = numOrNull(stats.temp_c);
  const rawHddTemp = numOrNull(stats.hdd_temp_c);
  const sysDescr = typeof stats.sys_descr === 'string' ? stats.sys_descr.trim() : '';
  const serialNumber = typeof stats.serial_number === 'string' ? stats.serial_number.trim() : '';
  return {
    cpu_pct: hasStats ? numOrNull(stats.cpu_pct) : null,
    mem_used_pct: hasStats ? numOrNull(stats.mem_used_pct) : null,
    temp_c: rawTemp !== null && rawTemp > 0 ? rawTemp : null,
    hdd_temp_c: rawHddTemp !== null && rawHddTemp > 0 ? rawHddTemp : null,
    fan_rpm: hasStats ? numOrNull(stats.fan_rpm) : null,
    uptime_sec: hasStats ? numOrNull(stats.uptime_sec) : null,
    storage: Array.isArray(stats.storage) ? (stats.storage as TopologyNode['storage']) : undefined,
    storage_used_pct: hasStats ? numOrNull(stats.storage_used_pct) : null,
    ...(sysDescr ? { sys_descr: sysDescr } : {}),
    ...(serialNumber ? { serial_number: serialNumber } : {})
  };
}

function resolveWifiClientStats(
  ctx: HostBuildCtx,
  mac: string | null,
  resolvedIp: string | null,
  isNatIsolated: boolean
): {
  stats: Record<string, unknown>;
  statsSource: HostStatsSource;
  allIps: string[];
} {
  if (isNatIsolated) {
    return { stats: {}, statsSource: null, allIps: [] };
  }
  if (mac) {
    const picked = pickHostIpAndStats(ctx, mac);
    if (picked.statsSource !== null) {
      return { stats: picked.stats, statsSource: picked.statsSource, allIps: picked.allIps };
    }
  }
  if (resolvedIp && !isIpOwnedByOtherCanonicalNode(resolvedIp, mac, ctx)) {
    const found = lookupHostStatsByIps(ctx, [resolvedIp]);
    if (found) {
      return { stats: found.stats, statsSource: found.statsSource, allIps: [] };
    }
  }
  return { stats: {}, statsSource: null, allIps: [] };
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
  const isPub = isPublicIp(resolvedIp);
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
    ...extractHostTelemetry(opts.stats)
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
  const parentTag = parent && parent[3] !== 'wan_arp' ? firstNonEmpty(parent[2]) : null;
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
  const byPort = groupFdbByPort(r);
  const wanIndices = new Set(r.topo?.default_wan_if_indices ?? []);
  const thCfg = ctx.input.thresholdsConfig ?? DEFAULT_THRESHOLDS;
  const interfaces = (m?.interfaces ?? []).map((it) => {
    const macsOnPort = byPort.get(it.if_index) ?? new Set<string>();
    const isUplink =
      wanIndices.has(it.if_index) ||
      WAN_NAME_RE.test(it.name) ||
      isUplinkPort(r, macsOnPort, managedMacs, managedNameToId, it.name, apMacs);
    const base = {
      if_index: it.if_index,
      name: it.name,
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
    real_name: r.name,
    custom_name: customNm,
    alias: firstNonEmpty(lease?.comment),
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
    const { ip, stats, statsSource, allIps } = pickHostIpAndStats(ctx, mac);
    const nid = resolveEndpointNodeId(mac, ctx.input.nodeIdentities);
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
    const byPort = groupFdbByPort(sw);
    const ports = (sw.metrics?.ports ?? []).map((p) => {
      const macsOnPort = byPort.get(p.if_index) ?? new Set<string>();
      const portLabel = p.label || p.display || p.port;
      const isUplink = isUplinkPort(
        sw,
        macsOnPort,
        managedMacs,
        managedNameToId,
        portLabel,
        apMacs
      );
      const base = { ...p, is_uplink: isUplink };
      return isUplink ? recalcUplinkEndpointQuality(base, 'switch', thCfg) : base;
    });
    const swOv = ctx.input.nodeOverrides?.get(sw.id);
    const swMacs = sw.topo?.bridge_mac ? [sw.topo.bridge_mac, ...sw.macs] : sw.macs;
    const lease = findLeaseForDevice(ctx.input.dhcpLeases, swMacs);
    const parent = parentMap.get(sw.id);
    const parentTag = parent ? firstNonEmpty(parent[2]) : null;
    const customNm = firstNonEmpty(swOv?.display_name);
    const swMac =
      sw.topo?.bridge_mac ??
      sw.macs.values().next().value ??
      ctx.lanArpMacsByIp?.get(sw.ip)?.values().next().value ??
      null;
    const primaryName = resolveCanonicalNodeName({
      id: sw.id,
      customName: customNm,
      lease,
      parentTag,
      deviceName: sw.name,
      ip: sw.ip,
      mac: swMac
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
      mac: swMac,
      ...(sw.topo?.serial_number ? { serial_number: sw.topo.serial_number } : {}),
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
  const { ip, stats, statsSource, allIps } = pickHostIpAndStats(ctx, mac);

  if (statsSource !== null) {
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip,
      stats,
      allIps,
      status: 'up',
      source: `anchored+${statsSource}`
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
    ...(off?.name && !node.custom_name && node.name === nid ? { name: off.name } : {}),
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
    const { ip, stats, statsSource, allIps } = pickHostIpAndStats(ctx, mac);
    const useIp = ip ?? fallbackIp;
    const hasStats = statsSource !== null;
    const nid = resolveEndpointNodeId(mac, ctx.input.nodeIdentities);
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip: useIp,
      stats,
      allIps,
      status: hasStats ? 'up' : 'arp',
      source: statsSource ? `arp+${statsSource}` : 'arp_fallback'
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
  const nvrMac = nvr.mac ?? (nvrHostKey ? (lanArpByIp.get(nvrHostKey) ?? null) : null);
  if (nvrMac) placedMacs.add(nvrMac);
  const nvrStatus = input.nvrLastErr ? 'stale' : 'up';
  const cameraRows = nvr.cameras.map((cam) => {
    const hist = input.cameraHistory?.get(String(cam.id));
    const everOnline = cam.online || Boolean(hist?.ever_online);
    const dropped = !cam.online && everOnline;
    return { cam, everOnline, dropped };
  });
  const camerasDroppedCount = cameraRows.filter((r) => r.dropped).length;
  pushNode({
    id: nvrId,
    name: firstNonEmpty(nvr.device_name, input.settings.nvrHost) ?? nvrId,
    type: 'nvr',
    ip: input.settings.nvrHost,
    mac: nvrMac,
    ...(nvr.serial_number ? { serial_number: nvr.serial_number } : {}),
    status: nvrStatus,
    mem_used_pct: nvr.mem_used_pct,
    uptime_sec: nvr.uptime_sec,
    hdd_temp_c: nvr.hdd.temp_c ?? null,
    cameras_online: nvr.cameras_online,
    cameras_total: nvr.cameras_total,
    cameras_dropped_count: camerasDroppedCount,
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
      })),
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
    const camId = `cam:${cam.id}`;
    const camStatus = cam.online ? 'up' : 'down';
    pushNode({
      id: camId,
      name: `${cam.label} ${cam.name}`,
      type: 'camera',
      ip: cam.ip,
      status: camStatus,
      ever_online: everOnline,
      dropped
    });
    links.push({ source: nvrId, target: camId, status: camStatus });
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

export function formatWifiClientLinkLabel(band: WifiBand, rssi: number | null): string | undefined {
  if (rssi !== null && rssi !== 0 && band !== 'unknown' && band !== 'wired') {
    return `${band} ${String(rssi)}dBm`;
  }
  return band !== 'unknown' ? band : undefined;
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
    const { stats, statsSource, allIps } = resolveWifiClientStats(
      ctx,
      mac,
      resolvedIp,
      isNatIsolated
    );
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
      real_name: clRealName,
      custom_name: clCustomName,
      alias: firstNonEmpty(lease?.comment),
      ...(lease?.disabled ? { arp_disabled: true } : {}),
      type: 'wifi_client',
      ip: resolvedIp,
      ...(allIps.length > 1 ? { all_ips: allIps } : {}),
      mac,
      status: 'up',
      ...(statsSource ? { source: `wifi+${statsSource}`, ...extractHostTelemetry(stats) } : {}),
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
