/**
 * Multi-device tree inference and topology payload assembly helpers.
 */
import { createHash } from 'node:crypto';

import { normalizeMac } from '../shared/mac.ts';
import { normName } from '../shared/normalize.ts';
import type {
  HubKind,
  MeshAp,
  MeshClient,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import type { Settings } from './config.ts';
import { isIpInCidr } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { NodeOverride } from './db.ts';
import { isPublicIp } from './ipUtils.ts';
import type { NvrPayload } from './nvrClient.ts';
import type { ManagedDevice } from './poller.ts';
import { classificationToJson, classifyMultiMacPort, type OuiResolver } from './portClassifier.ts';
import type { LldpNeighbor } from './snmpTypes.ts';

export const WAN_NAME_RE = /(isp|wan|pppoe)/i;
const MAX_STALE_MISSES = 3;
const HUB_MIN_MACS = 2;
const ETAG_HEX_LEN = 16;
const MS_PER_SECOND = 1000;
const DEPTH_ITER_PAD = 2;

export type ParentTuple = readonly [
  parentId: string,
  parentPort: string | null,
  childPort: string | null,
  evidence: string
];

export interface TreeDeviceInput {
  readonly id: string;
  readonly ip?: string | null;
  readonly name?: string | null;
  readonly macs?: Iterable<string>;
  readonly metrics?: {
    readonly interfaces?: ReadonlyArray<{ readonly name?: string; readonly status?: string }>;
    readonly ports?: ReadonlyArray<{
      readonly if_index: number;
      readonly display?: string;
      readonly speed_mbps?: number;
    }>;
  } | null;
  readonly topo?: {
    readonly default_wan_if_indices?: readonly number[];
    readonly fdb?: ReadonlyArray<{ readonly mac?: string; readonly if_index: number }>;
  } | null;
}

// ManagedDevice imported from poller.ts (single definition)

type Cand = readonly [
  rank: number,
  dlCount: number,
  negSpeed: number,
  parentId: string,
  parentPort: string | null,
  childPort: string | null,
  evidence: string
];

function collectDeviceIndices(allDevs: ReadonlyMap<string, TreeDeviceInput>): {
  macToId: Map<string, string>;
  uniqueNameToId: Map<string, string>;
} {
  const macToId = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const d of allDevs.values()) {
    for (const m of d.macs ?? []) macToId.set(m, d.id);
    const nm = normName(d.name);
    if (nm) nameCounts.set(nm, (nameCounts.get(nm) ?? 0) + 1);
  }
  const uniqueNameToId = new Map<string, string>();
  for (const d of allDevs.values()) {
    const nm = normName(d.name);
    if (nm && nameCounts.get(nm) === 1) uniqueNameToId.set(nm, d.id);
  }
  return { macToId, uniqueNameToId };
}

function resolveLldpNeighborId(
  nb: LldpNeighbor,
  macToId: ReadonlyMap<string, string>,
  uniqueNameToId: ReadonlyMap<string, string>
): string | undefined {
  if (nb.rem_chassis_mac) {
    const byMac = macToId.get(nb.rem_chassis_mac);
    if (byMac) return byMac;
  }
  if (nb.rem_sys_name) {
    return uniqueNameToId.get(normName(nb.rem_sys_name));
  }
  return undefined;
}

function recordLldpEdge(
  uId: string,
  vId: string,
  nb: LldpNeighbor,
  rootRouterIds: ReadonlySet<string>,
  candParents: Map<string, Cand[]>
): void {
  if (rootRouterIds.has(uId)) {
    candParents
      .get(vId)
      ?.push([0, 0, 0, uId, nb.local_port ?? null, nb.rem_port_id ?? null, 'lldp']);
    return;
  }
  if (rootRouterIds.has(vId)) {
    candParents
      .get(uId)
      ?.push([0, 0, 0, vId, nb.rem_port_id ?? null, nb.local_port ?? null, 'lldp']);
    return;
  }
  candParents.get(vId)?.push([2, 1, 0, uId, nb.local_port ?? null, nb.rem_port_id ?? null, 'lldp']);
}

function addLldpCandidates(
  lldpById: ReadonlyMap<string, readonly LldpNeighbor[]>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  macToId: ReadonlyMap<string, string>,
  uniqueNameToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  candParents: Map<string, Cand[]>
): void {
  for (const [uId, nbrs] of lldpById) {
    if (!allDevs.has(uId)) continue;
    const byLport = new Map<string, Array<readonly [string, LldpNeighbor]>>();
    for (const nb of nbrs) {
      const vId = resolveLldpNeighborId(nb, macToId, uniqueNameToId);
      if (!vId || vId === uId) continue;
      const lpKey = String(nb.local_port_num);
      const list = byLport.get(lpKey) ?? [];
      list.push([vId, nb]);
      byLport.set(lpKey, list);
    }
    for (const items of byLport.values()) {
      const first = items[0];
      if (!first || new Set(items.map(([vid]) => vid)).size !== 1) continue;
      recordLldpEdge(uId, first[0], first[1], rootRouterIds, candParents);
    }
  }
}

function processSwitchFdbPort(
  uDevId: string,
  pmacs: ReadonlySet<string>,
  plbl: string,
  speedMbps: number,
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  macToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  routerMacs: ReadonlySet<string>,
  directRouterCands: Map<string, readonly [string, string | null, string | null]>,
  candParents: Map<string, Cand[]>
): number {
  const seenRouters: string[] = [];
  for (const m of pmacs) {
    if (!routerMacs.has(m)) continue;
    const rid = macToId.get(m);
    if (rid && !seenRouters.includes(rid)) seenRouters.push(rid);
  }
  if (seenRouters.length > 0) {
    if (!directRouterCands.has(uDevId)) {
      seenRouters.sort((a, b) => (allDevs.get(a)?.ip ?? a).localeCompare(allDevs.get(b)?.ip ?? b));
      const topRouter = seenRouters[0];
      if (topRouter) directRouterCands.set(uDevId, [topRouter, plbl, null]);
    }
    return 0;
  }
  const seenChildren = new Set<string>();
  for (const m of pmacs) {
    const cid = macToId.get(m);
    if (cid && cid !== uDevId && !rootRouterIds.has(cid)) seenChildren.add(cid);
  }
  if (!seenChildren.size) return 0;
  for (const vId of seenChildren) {
    candParents.get(vId)?.push([1, seenChildren.size, -speedMbps, uDevId, plbl, null, 'fdb']);
  }
  return seenChildren.size;
}

function addFdbCandidates(
  switches: readonly TreeDeviceInput[],
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  macToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  routerMacs: ReadonlySet<string>,
  candParents: Map<string, Cand[]>
): {
  switchDownlinkCounts: Map<string, number>;
  directRouterCands: Map<string, readonly [string, string | null, string | null]>;
} {
  const switchDownlinkCounts = new Map<string, number>();
  const directRouterCands = new Map<string, readonly [string, string | null, string | null]>();
  for (const uDev of switches) {
    const fdb = uDev.topo?.fdb ?? [];
    if (!fdb.length) continue;
    const portsByIf = new Map((uDev.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const macsByIf = new Map<number, Set<string>>();
    for (const row of fdb) {
      if (!row.mac) continue;
      const set = macsByIf.get(row.if_index) ?? new Set<string>();
      set.add(row.mac);
      macsByIf.set(row.if_index, set);
    }
    let totalDlDevs = 0;
    for (const [ifi, pmacs] of macsByIf) {
      const p = portsByIf.get(ifi);
      totalDlDevs += processSwitchFdbPort(
        uDev.id,
        pmacs,
        p?.display ?? `if${String(ifi)}`,
        p?.speed_mbps ?? 0,
        allDevs,
        macToId,
        rootRouterIds,
        routerMacs,
        directRouterCands,
        candParents
      );
    }
    switchDownlinkCounts.set(uDev.id, totalDlDevs);
  }
  return { switchDownlinkCounts, directRouterCands };
}

function selectBestParents(
  nonRootDevs: readonly TreeDeviceInput[],
  candParents: ReadonlyMap<string, Cand[]>,
  switchDownlinkCounts: ReadonlyMap<string, number>,
  directRouterCands: ReadonlyMap<string, readonly [string, string | null, string | null]>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>
): Map<string, ParentTuple> {
  const compareCand = (a: Cand, b: Cand): number => {
    if (a[0] !== b[0]) return a[0] - b[0];
    if (a[1] !== b[1]) return a[1] - b[1];
    if (a[2] !== b[2]) return a[2] - b[2];
    const da = switchDownlinkCounts.get(a[3]) ?? 0;
    const db = switchDownlinkCounts.get(b[3]) ?? 0;
    if (da !== db) return db - da;
    return (allDevs.get(a[3])?.ip ?? a[3]).localeCompare(allDevs.get(b[3])?.ip ?? b[3]);
  };
  const parentMap = new Map<string, ParentTuple>();
  for (const dev of nonRootDevs) {
    const cands = [...(candParents.get(dev.id) ?? [])].sort(compareCand);
    for (const [, , , pid, pport, cport, ev] of cands) {
      if (parentMap.get(pid)?.[0] === dev.id) continue;
      parentMap.set(dev.id, [pid, pport, cport, ev]);
      break;
    }
    if (!parentMap.has(dev.id)) {
      const dr = directRouterCands.get(dev.id);
      if (dr) parentMap.set(dev.id, [dr[0], dr[1], null, 'fdb']);
    }
  }
  return parentMap;
}

function computeDepthMap(
  rootRouterIds: ReadonlySet<string>,
  nonRootDevs: readonly TreeDeviceInput[],
  parentMap: Map<string, ParentTuple>,
  lastParents: ReadonlyMap<string, readonly [string, string | null, string | null]>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>
): Map<string, number> {
  const depthMap = new Map<string, number>([...rootRouterIds].map((rid) => [rid, 0]));
  let changed = true;
  let iters = 0;
  while (changed && iters < allDevs.size + DEPTH_ITER_PAD) {
    changed = false;
    iters += 1;
    for (const [sid, [pid]] of parentMap) {
      const pd = depthMap.get(pid);
      if (pd !== undefined && depthMap.get(sid) !== pd + 1) {
        depthMap.set(sid, pd + 1);
        changed = true;
      }
    }
  }
  for (const dev of nonRootDevs) {
    if (!parentMap.has(dev.id)) {
      const lp = lastParents.get(dev.id);
      if (lp && allDevs.has(lp[0])) {
        parentMap.set(dev.id, [lp[0], lp[1], lp[2], 'cached']);
        depthMap.set(dev.id, (depthMap.get(lp[0]) ?? 1) + 1);
      }
    }
    if (!depthMap.has(dev.id)) depthMap.set(dev.id, 1);
  }
  return depthMap;
}

export function inferMultiDeviceTree(
  routers: readonly TreeDeviceInput[],
  switches: readonly TreeDeviceInput[],
  lldpById: ReadonlyMap<string, readonly LldpNeighbor[]>,
  lastParents: ReadonlyMap<string, readonly [string, string | null, string | null]>
): { parentMap: Map<string, ParentTuple>; depthMap: Map<string, number> } {
  const allDevs = new Map<string, TreeDeviceInput>();
  for (const d of [...routers, ...switches]) allDevs.set(d.id, d);
  const { macToId, uniqueNameToId } = collectDeviceIndices(allDevs);

  const hasWan = (dev: TreeDeviceInput): boolean =>
    (dev.topo?.default_wan_if_indices ?? []).length > 0 ||
    (dev.metrics?.interfaces ?? []).some(
      (it) => it.status === 'up' && WAN_NAME_RE.test(it.name ?? '')
    );
  const wanRouters = routers.filter(hasWan);
  const rootRouterIds = new Set((wanRouters.length ? wanRouters : routers).map((r) => r.id));
  const routerMacs = new Set<string>();
  for (const r of routers) {
    if (!rootRouterIds.has(r.id)) continue;
    for (const m of r.macs ?? []) routerMacs.add(m);
  }

  const nonRootDevs = [...routers, ...switches].filter((d) => !rootRouterIds.has(d.id));
  const candParents = new Map<string, Cand[]>(nonRootDevs.map((d) => [d.id, []]));
  addLldpCandidates(lldpById, allDevs, macToId, uniqueNameToId, rootRouterIds, candParents);
  const { switchDownlinkCounts, directRouterCands } = addFdbCandidates(
    switches,
    allDevs,
    macToId,
    rootRouterIds,
    routerMacs,
    candParents
  );
  const parentMap = selectBestParents(
    nonRootDevs,
    candParents,
    switchDownlinkCounts,
    directRouterCands,
    allDevs
  );
  const depthMap = computeDepthMap(rootRouterIds, nonRootDevs, parentMap, lastParents, allDevs);
  return { parentMap, depthMap };
}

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
  readonly nodeOverrides?: ReadonlyMap<string, NodeOverride>;
  readonly localArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>;
  readonly initialDiscoveryDone?: boolean;
}

function linuxHostname(hstats: Record<string, unknown> | undefined): string | null {
  const sd = typeof hstats?.sys_descr === 'string' ? hstats.sys_descr.trim() : '';
  const parts = sd.split(/\s+/);
  if (parts.length >= 2 && parts[0]?.toLowerCase() === 'linux' && parts[1]) {
    return parts[1];
  }
  return null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

interface HostBuildCtx {
  readonly input: TopologyBuildInput;
  readonly allIpsByMac: ReadonlyMap<string, string[]>;
  readonly lanArpByMac: ReadonlyMap<string, string>;
}

function pickHostIpAndStats(
  ctx: HostBuildCtx,
  mac: string
): { ip: string | null; stats: Record<string, unknown>; allIps: string[] } {
  const ips = ctx.allIpsByMac.get(mac) ?? [];
  const statsMap = ctx.input.hostSnmpStats;
  if (statsMap) {
    for (const candidate of ips) {
      const hit = statsMap.get(candidate);
      if (hit) return { ip: candidate, stats: hit, allIps: ips };
    }
  }
  return { ip: ctx.lanArpByMac.get(mac) ?? null, stats: {}, allIps: ips };
}

function firstNonEmpty(...values: ReadonlyArray<string | null | undefined>): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return null;
}

function extractHostFromSetting(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://')) return new URL(trimmed).hostname;
  } catch {
    // Fall through to raw trimmed string
  }
  return trimmed.split(':')[0] ?? trimmed;
}

interface PortLinkCtx {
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

  for (const sw of sortSwitchesByDepthDesc(linkCtx.switches, linkCtx.depthMap)) {
    const portsByIf = new Map((sw.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const byPort = groupFdbByPort(sw);
    for (const [ifIdx, macsOnPort] of [...byPort.entries()].sort(([a], [b]) => a - b)) {
      if (!macsOnPort.has(normMac)) continue;
      if (isUplinkPort(sw, macsOnPort, linkCtx.managedMacs)) continue;
      const portInfo = portsByIf.get(ifIdx);
      if (portInfo && portInfo.status !== 'up') continue;
      const label = firstNonEmpty(portInfo?.display) ?? `if${String(ifIdx)}`;
      return { source: sw.id, label };
    }
  }

  const sortedRouters = [...linkCtx.routers].sort((a, b) => a.id.localeCompare(b.id));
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
  const primaryName =
    firstNonEmpty(customNm, realNm, aliasNm, opts.parentTag, opts.ip, opts.mac) ?? opts.id;
  const rawTemp = numOrNull(opts.stats.temp_c);
  const cleanTemp = rawTemp !== null && rawTemp > 0 ? rawTemp : null;
  const isPub = isPublicIp(opts.ip);
  const storage = Array.isArray(opts.stats.storage)
    ? (opts.stats.storage as TopologyNode['storage'])
    : undefined;
  return {
    id: opts.id,
    name: primaryName,
    type: 'host',
    ip: opts.ip,
    all_ips: opts.allIps.length > 1 ? opts.allIps : undefined,
    mac: opts.mac,
    vendor: ctx.input.oui.lookup(opts.mac),
    status: opts.status,
    source: opts.source,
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

function appendRouterNodes(
  routers: readonly ManagedDevice[],
  parentMap: ReadonlyMap<string, ParentTuple>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  for (const r of routers) {
    const m = r.metrics;
    pushNode({
      id: r.id,
      name: r.name,
      type: 'router',
      ip: r.ip,
      status: r.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
      cpu_pct: m?.cpu_pct ?? null,
      mem_used_pct: m?.mem_used_pct ?? null,
      temp_c: m?.temp_c ?? null,
      fan_rpm: m?.fan_rpm ?? null,
      uptime_sec: m?.uptime_sec ?? null,
      storage_used_pct: m?.storage_used_pct ?? null,
      storage: m?.storage as TopologyNode['storage']
    });
    const parent = parentMap.get(r.id);
    if (parent) {
      const linkLabel = firstNonEmpty(parent[1], parent[2]);
      links.push({
        source: parent[0],
        target: r.id,
        ...(linkLabel ? { label: linkLabel } : {}),
        status: r.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up'
      });
    }
    const defaultWanIdx = new Set(r.topo?.default_wan_if_indices ?? []);
    for (const it of m?.interfaces ?? []) {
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
}

function appendSwitchNodes(
  switches: readonly ManagedDevice[],
  parentMap: ReadonlyMap<string, ParentTuple>,
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  ctx: HostBuildCtx,
  placedMacs: Set<string>,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const oui = ctx.input.oui;
  const discoveryPending = ctx.input.initialDiscoveryDone === false;
  for (const sw of switches) {
    const ports = sw.metrics?.ports ?? [];
    const swOv = ctx.input.nodeOverrides?.get(sw.id);
    pushNode({
      id: sw.id,
      name: swOv?.display_name ?? sw.name,
      real_name: sw.name,
      custom_name: swOv?.display_name ?? null,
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

  // Assign end-hosts only to the deepest non-uplink access port across all switches
  const hostSeenOnAccess = new Set<string>();
  for (const sw of sortSwitchesByDepthDesc(switches, depthMap)) {
    const portsByIf = new Map((sw.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const byPort = groupFdbByPort(sw);
    for (const [ifIdx, macsOnPort] of [...byPort.entries()].sort(([a], [b]) => a - b)) {
      if (isUplinkPort(sw, macsOnPort, managedMacs)) continue;
      const leafMacs = [...macsOnPort]
        .filter((m) => !managedMacs.has(m) && !placedMacs.has(m) && !hostSeenOnAccess.has(m))
        .sort();
      if (!leafMacs.length) continue;
      const portInfo = portsByIf.get(ifIdx);
      if (portInfo && portInfo.status !== 'up') continue;
      const plbl = portInfo?.display ?? `if${String(ifIdx)}`;
      const pCustomLbl =
        portInfo?.label && portInfo.label.toLowerCase() !== portInfo.port.toLowerCase()
          ? portInfo.label
          : null;

      if (leafMacs.length === 1) {
        const m = leafMacs[0] ?? '';
        const { ip, stats, allIps } = pickHostIpAndStats(ctx, m);
        const hasStats = Object.keys(stats).length > 0;
        const nid = `host:${m}`;
        pushNode(
          buildHostNode(ctx, {
            id: nid,
            mac: m,
            ip,
            stats,
            allIps,
            status: 'up',
            source: hasStats ? 'fdb+arp+snmpv3' : ip ? 'fdb+arp' : 'fdb',
            parentTag: pCustomLbl
          })
        );
        links.push({
          source: sw.id,
          target: nid,
          label: plbl,
          status: 'up'
        });
        hostSeenOnAccess.add(m);
        placedMacs.add(m);
      } else if (leafMacs.length >= HUB_MIN_MACS) {
        const hubId = `hub:${sw.id}:if${String(ifIdx)}`;
        const hubOv = ctx.input.nodeOverrides?.get(hubId);
        const cls = classifyMultiMacPort(leafMacs, oui, null, hubOv ?? null, discoveryPending);
        const hubTitle = hubOv?.display_name ?? pCustomLbl ?? plbl;
        pushNode({
          id: hubId,
          name: hubTitle,
          type: 'hub',
          hub_kind: cls.kind as HubKind,
          mac_count: leafMacs.length,
          status: 'up',
          source: 'fdb',
          classification: classificationToJson(cls)
        });
        links.push({
          source: sw.id,
          target: hubId,
          label: plbl,
          status: 'up'
        });
        for (const m of leafMacs) {
          const { ip, stats, allIps } = pickHostIpAndStats(ctx, m);
          const hasStats = Object.keys(stats).length > 0;
          const nid = `host:${m}`;
          pushNode(
            buildHostNode(ctx, {
              id: nid,
              mac: m,
              ip,
              stats,
              allIps,
              status: 'up',
              source: hasStats ? 'fdb+arp+snmpv3' : ip ? 'fdb+arp' : 'fdb',
              parentTag: null
            })
          );
          links.push({ source: hubId, target: nid, status: 'up' });
          hostSeenOnAccess.add(m);
          placedMacs.add(m);
        }
      }
    }
  }
}

function appendArpFallbackHosts(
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
    const { ip, stats, allIps } = pickHostIpAndStats(ctx, mac);
    const useIp = ip ?? fallbackIp;
    const hasStats = Object.keys(stats).length > 0;
    const nid = `arp:${mac}`;
    const node = buildHostNode(ctx, {
      id: nid,
      mac,
      ip: useIp,
      stats,
      allIps,
      status: hasStats ? 'up' : 'arp',
      source: hasStats ? 'arp+snmpv3' : 'arp_fallback'
    });
    pushNode(node);
    const isPub = node.zone === 'public';
    const label = isPub
      ? hasStats
        ? 'WAN / SNMPv3'
        : 'Pública / DMZ'
      : hasStats
        ? 'SNMPv3'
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

function appendNvrNodes(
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
  pushNode({
    id: nvrId,
    name: firstNonEmpty(nvr.device_name, input.settings.nvrHost) ?? nvrId,
    type: 'nvr',
    ip: input.settings.nvrHost,
    mac: nvrMac,
    status: input.nvrLastErr ? 'stale' : 'up',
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
      ...(nvrLink.label ? { label: nvrLink.label } : {})
    });
  }
  for (const cam of nvr.cameras) {
    const camId = `cam:${cam.id}`;
    pushNode({
      id: camId,
      name: `${cam.label} ${cam.name}`,
      type: 'camera',
      ip: cam.ip,
      status: cam.online ? 'up' : 'down'
    });
    links.push({ source: nvrId, target: camId });
  }
}

function appendWifiNodes(
  input: TopologyBuildInput,
  linkCtx: PortLinkCtx,
  lanArpByIp: ReadonlyMap<string, string>,
  placedMacs: Set<string>,
  nodes: readonly TopologyNode[],
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const apIdByMac = new Map<string, string>();
  input.wifiData.aps.forEach((ap, idx) => {
    const apMac = normalizeMac(ap.mac) ?? (ap.ip ? (lanArpByIp.get(ap.ip) ?? null) : null);
    const apId = `ap:${apMac ?? ap.ip ?? (firstNonEmpty(ap.name) ?? String(idx))}`;
    if (apMac) {
      apIdByMac.set(apMac, apId);
      placedMacs.add(apMac);
    }
    pushNode({
      id: apId,
      name: firstNonEmpty(ap.name, ap.model, ap.ip, apMac) ?? apId,
      type: 'ap',
      ip: ap.ip,
      mac: apMac,
      status: input.wifiData.stale ? 'stale' : 'up',
      cpu_pct: ap.cpu_pct,
      mem_used_pct: ap.mem_used_pct
    });
    const apLink = resolveDevicePortLink(apMac, linkCtx);
    if (apLink.source) {
      links.push({
        source: apLink.source,
        target: apId,
        ...(apLink.label ? { label: apLink.label } : {})
      });
    }
  });
  input.wifiData.clients.forEach((cl, idx) => {
    const mac = normalizeMac(cl.mac);
    const lease = mac ? input.dhcpLeases.get(mac) : undefined;
    const clId = `wifi:${mac ?? cl.ip ?? cl.hostname ?? String(idx)}`;
    pushNode({
      id: clId,
      name: firstNonEmpty(lease?.comment, lease?.hostname, cl.hostname, cl.ip, mac) ?? clId,
      type: 'wifi_client',
      ip: cl.ip ?? lease?.ip ?? null,
      mac,
      status: 'up',
      band: cl.band,
      rssi: cl.rssi
    });
    const clientApMac = normalizeMac(cl.ap_mac);
    const apId =
      (clientApMac ? (apIdByMac.get(clientApMac) ?? `ap:${clientApMac}`) : undefined) ??
      nodes.find((n) => n.type === 'ap')?.id;
    if (apId) links.push({ source: apId, target: clId, band: cl.band, rssi: cl.rssi ?? undefined });
  });
}

export function buildTopologyPayload(input: TopologyBuildInput): {
  payload: TopologyPayload;
  etag: string;
} {
  const routers = [...input.devices.values()].filter((d) => d.role === 'router');
  const switches = [...input.devices.values()].filter((d) => d.role === 'switch');

  // Union ARP across all routers + optional local /proc/net/arp rows filtered to lanCidrs
  const lanArpByMac = new Map<string, string>();
  const allIpsByMac = new Map<string, string[]>();
  const lanArpByIp = new Map<string, string>();
  const recordArp = (ipRaw: string, macRaw: string): void => {
    const ipStr = ipRaw.trim();
    const mac = normalizeMac(macRaw);
    if (!ipStr || !mac) return;
    if (!input.settings.lanCidrs.some((c) => isIpInCidr(ipStr, c))) return;
    lanArpByMac.set(mac, ipStr);
    lanArpByIp.set(ipStr, mac);
    const list = allIpsByMac.get(mac) ?? [];
    if (!list.includes(ipStr)) list.push(ipStr);
    allIpsByMac.set(mac, list);
  };
  for (const r of routers) {
    for (const row of r.topo?.arp ?? []) recordArp(row.ip, row.mac);
  }
  for (const row of input.localArpRows ?? []) recordArp(row.ip, row.mac);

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
  const pushNode = (node: TopologyNode): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  };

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
  appendRouterNodes(routers, parentMap, pushNode, links);
  appendSwitchNodes(switches, parentMap, depthMap, managedMacs, ctx, placedMacs, pushNode, links);
  appendNvrNodes(input, nvrLinkCtx, lanArpByIp, placedMacs, pushNode, links);
  appendWifiNodes(input, wifiLinkCtx, lanArpByIp, placedMacs, nodes, pushNode, links);
  appendArpFallbackHosts(routers, ctx, placedMacs, pushNode, links);

  const rOnline = routers.filter((r) => r.last_ok_ts !== null && r.miss_count < MAX_STALE_MISSES).length;
  const sOnline = switches.filter((s) => s.last_ok_ts !== null && s.miss_count < MAX_STALE_MISSES).length;

  const payload: TopologyPayload = {
    nodes,
    links,
    collectors: {
      router: { online: rOnline > 0, online_count: rOnline, total_count: routers.length },
      switch: { online: sOnline > 0, online_count: sOnline, total_count: switches.length }
    },
    generated_at: Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  };
  const etag = `"${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, ETAG_HEX_LEN)}"`;
  return { payload, etag };
}
