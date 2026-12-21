/**
 * Multi-device tree inference and topology payload assembly helpers.
 */
import { createHash } from 'node:crypto';

import { normalizeMac } from '../shared/mac.ts';
import { normName } from '../shared/normalize.ts';
import type {
  MeshAp,
  MeshClient,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import type { Settings } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { NvrPayload } from './nvrClient.ts';
import type { ManagedDevice } from './poller.ts';
import { classificationToJson, classifyMultiMacPort, type OuiResolver } from './portClassifier.ts';
import type { LldpNeighbor } from './snmpTypes.ts';

export const WAN_NAME_RE = /(isp|wan|pppoe)/i;
const MAX_STALE_MISSES = 3;
const HUB_MIN_MACS = 4;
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
}

function appendRouterNodes(
  routers: readonly ManagedDevice[],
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
  oui: OuiResolver,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  for (const sw of switches) {
    const ports = sw.metrics?.ports ?? [];
    pushNode({
      id: sw.id,
      name: sw.name,
      type: 'switch',
      ip: sw.ip,
      status: sw.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
      uptime_sec: sw.metrics?.uptime_sec ?? null,
      ports_up: ports.filter((p) => p.status === 'up').length,
      ports_total: ports.length
    });
    const parent = parentMap.get(sw.id);
    if (parent)
      links.push({ source: parent[0], target: sw.id, label: parent[1] ?? undefined, status: 'up' });
    const byPort = new Map<number, string[]>();
    for (const f of sw.topo?.fdb ?? []) {
      const list = byPort.get(f.if_index) ?? [];
      list.push(f.mac);
      byPort.set(f.if_index, list);
    }
    for (const [ifIdx, macs] of byPort) {
      if (macs.length < HUB_MIN_MACS) continue;
      const cls = classifyMultiMacPort(macs, oui);
      const hubId = `hub:${sw.id}:${String(ifIdx)}`;
      pushNode({
        id: hubId,
        name: `Port ${String(ifIdx)}`,
        type: 'hub',
        status: 'up',
        classification: classificationToJson(cls)
      });
      links.push({ source: sw.id, target: hubId, label: `Port${String(ifIdx)}` });
    }
  }
}

function appendNvrNodes(
  input: TopologyBuildInput,
  parentId: string | undefined,
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  const nvr = input.nvrData;
  if (!nvr) return;
  const nvrId = 'nvr:main';
  pushNode({
    id: nvrId,
    name: nvr.device_name ?? 'NVR',
    type: 'nvr',
    ip: input.settings.nvrHost,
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
  if (parentId) links.push({ source: parentId, target: nvrId, label: 'NVR' });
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
  routerId: string | undefined,
  nodes: readonly TopologyNode[],
  pushNode: (node: TopologyNode) => void,
  links: TopologyLink[]
): void {
  for (const ap of input.wifiData.aps) {
    const apId = `ap:${ap.mac ?? ap.ip ?? (ap.name || 'ap')}`;
    pushNode({
      id: apId,
      name: ap.name || ap.model || 'AP',
      type: 'ap',
      ip: ap.ip,
      status: input.wifiData.stale ? 'stale' : 'up',
      cpu_pct: ap.cpu_pct,
      mem_used_pct: ap.mem_used_pct
    });
    if (routerId) links.push({ source: routerId, target: apId, label: 'LAN AP' });
  }
  input.wifiData.clients.forEach((cl, idx) => {
    const mac = normalizeMac(cl.mac);
    const lease = mac ? input.dhcpLeases.get(mac) : undefined;
    const clId = `wifi:${mac ?? cl.ip ?? cl.hostname ?? String(idx)}`;
    pushNode({
      id: clId,
      name: lease?.comment ?? lease?.hostname ?? cl.hostname ?? cl.ip ?? mac ?? 'Client',
      type: 'wifi_client',
      ip: cl.ip ?? lease?.ip ?? null,
      mac,
      status: 'up',
      band: cl.band,
      rssi: cl.rssi
    });
    const apId = cl.ap_mac ? `ap:${cl.ap_mac}` : nodes.find((n) => n.type === 'ap')?.id;
    if (apId) links.push({ source: apId, target: clId, band: cl.band, rssi: cl.rssi ?? undefined });
  });
}

export function buildTopologyPayload(input: TopologyBuildInput): {
  payload: TopologyPayload;
  etag: string;
} {
  const routers = [...input.devices.values()].filter((d) => d.role === 'router');
  const switches = [...input.devices.values()].filter((d) => d.role === 'switch');
  const { parentMap } = inferMultiDeviceTree(routers, switches, input.lldpById, input.lastParents);
  for (const [sid, [pid, pp, cp]] of parentMap) input.lastParents.set(sid, [pid, pp, cp]);

  const nodes: TopologyNode[] = [];
  const links: TopologyLink[] = [];
  const seen = new Set<string>();
  const pushNode = (node: TopologyNode): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  };

  appendRouterNodes(routers, pushNode, links);
  appendSwitchNodes(switches, parentMap, input.oui, pushNode, links);
  appendNvrNodes(input, switches[0]?.id ?? routers[0]?.id, pushNode, links);
  appendWifiNodes(input, routers[0]?.id, nodes, pushNode, links);

  const payload: TopologyPayload = {
    nodes,
    links,
    generated_at: Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  };
  const etag = `"${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, ETAG_HEX_LEN)}"`;
  return { payload, etag };
}
