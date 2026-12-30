/**
 * Pure multi-device tree inference helpers (LLDP/FDB/cache parent selection).
 */
import type { LldpNeighbor } from './snmpTypes.ts';
import {
  addLldpCandidates,
  type DownstreamRouterInfo,
  inferDownstreamRouters
} from './topologyTreeDiscovery.ts';
import {
  buildUniqueNameToId,
  resolvePortLabelManagedDeviceId,
  WAN_NAME_RE
} from './topologyTreeLabels.ts';
import {
  computeDepthMap,
  type FdbDevIdsBySwitchPort,
  selectBestParents,
  type TreeCand as Cand
} from './topologyTreeSelection.ts';

export type ParentEvidence = 'lldp' | 'fdb' | 'wan_arp' | 'cached';

export type ParentTuple = readonly [
  parentId: string,
  parentPort: string | null,
  childPort: string | null,
  evidence: ParentEvidence
];

export interface TreeDeviceInput {
  readonly id: string;
  readonly ip?: string | null;
  readonly name?: string | null;
  readonly macs?: Iterable<string>;
  readonly metrics?: {
    readonly interfaces?: ReadonlyArray<{
      readonly if_index?: number;
      readonly name?: string;
      readonly status?: string;
    }>;
    readonly ports?: ReadonlyArray<{
      readonly if_index: number;
      readonly display?: string;
      readonly speed_mbps?: number;
    }>;
  } | null;
  readonly topo?: {
    readonly default_wan_if_indices?: readonly number[];
    readonly arp?: ReadonlyArray<{ readonly if_index: number; readonly mac?: string }>;
    readonly fdb?: ReadonlyArray<{ readonly mac?: string; readonly if_index: number }>;
  } | null;
}

function collectDeviceIndices(allDevs: ReadonlyMap<string, TreeDeviceInput>): {
  macToId: Map<string, string>;
  uniqueNameToId: Map<string, string>;
} {
  const macToId = new Map<string, string>();
  for (const d of allDevs.values()) {
    for (const m of d.macs ?? []) macToId.set(m, d.id);
  }
  const uniqueNameToId = buildUniqueNameToId(allDevs.values());
  return { macToId, uniqueNameToId };
}

function isSwitchUpstreamOfDownstreamRouter(
  uDev: TreeDeviceInput,
  rId: string,
  rootRouterIds: ReadonlySet<string>,
  downstreamOf: ReadonlyMap<string, DownstreamRouterInfo>,
  wanArpMacsByRouter: ReadonlyMap<string, ReadonlySet<string>>,
  directRouterCands: ReadonlyMap<string, readonly [string, string | null, string | null]>
): boolean {
  const directParent = directRouterCands.get(uDev.id)?.[0];
  if (
    directParent &&
    (rootRouterIds.has(directParent) || directParent === downstreamOf.get(rId)?.upstreamId)
  ) {
    return true;
  }
  const wanMacs = wanArpMacsByRouter.get(rId);
  if (!wanMacs || wanMacs.size === 0) return false;
  for (const m of uDev.macs ?? []) {
    if (wanMacs.has(m)) return true;
  }
  return false;
}

function shouldReplaceDirectRouterCand(
  prev: readonly [string, string | null, string | null] | undefined,
  nextRouterId: string,
  nextPortLabel: string,
  ownerId: string,
  rootRouterIds: ReadonlySet<string>,
  uniqueNameToId: ReadonlyMap<string, string>
): boolean {
  if (!prev) return true;
  const [prevRouterId, prevPortLabel] = prev;
  if (rootRouterIds.has(prevRouterId) && !rootRouterIds.has(nextRouterId)) return false;
  if (!rootRouterIds.has(prevRouterId) && rootRouterIds.has(nextRouterId)) return true;
  const prevLabelDevId = resolvePortLabelManagedDeviceId(prevPortLabel, ownerId, uniqueNameToId);
  const prevPointsToOther = prevLabelDevId !== null && prevLabelDevId !== prevRouterId;
  const nextLabelDevId = resolvePortLabelManagedDeviceId(nextPortLabel, ownerId, uniqueNameToId);
  const nextPointsToOther = nextLabelDevId !== null && nextLabelDevId !== nextRouterId;
  return prevPointsToOther && !nextPointsToOther;
}

function processSwitchFdbPort(
  uDev: TreeDeviceInput,
  ifi: number,
  pmacs: ReadonlySet<string>,
  plbl: string,
  speedMbps: number,
  macToId: ReadonlyMap<string, string>,
  uniqueNameToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  downstreamOf: ReadonlyMap<string, DownstreamRouterInfo>,
  wanArpMacsByRouter: ReadonlyMap<string, ReadonlySet<string>>,
  directRouterCands: Map<string, readonly [string, string | null, string | null]>,
  candParents: Map<string, Cand[]>
): number {
  const seenChildren = new Set<string>();
  for (const m of pmacs) {
    const cid = macToId.get(m);
    if (!cid || cid === uDev.id || rootRouterIds.has(cid)) continue;
    if (
      downstreamOf.has(cid) &&
      !isSwitchUpstreamOfDownstreamRouter(
        uDev,
        cid,
        rootRouterIds,
        downstreamOf,
        wanArpMacsByRouter,
        directRouterCands
      )
    ) {
      if (
        shouldReplaceDirectRouterCand(
          directRouterCands.get(uDev.id),
          cid,
          plbl,
          uDev.id,
          rootRouterIds,
          uniqueNameToId
        )
      ) {
        directRouterCands.set(uDev.id, [cid, plbl, null]);
      }
      return 0;
    }
    seenChildren.add(cid);
  }
  if (!seenChildren.size) return 0;
  const aliasId = resolvePortLabelManagedDeviceId(plbl, uDev.id, uniqueNameToId);
  for (const vId of seenChildren) {
    const rank = aliasId !== null && aliasId !== vId ? 3 : 1;
    candParents
      .get(vId)
      ?.push([rank, seenChildren.size, -speedMbps, uDev.id, plbl, null, 'fdb', ifi]);
  }
  return seenChildren.size;
}

function collectRootUplinkPorts(
  uDev: TreeDeviceInput,
  macsByIf: ReadonlyMap<number, ReadonlySet<string>>,
  portsByIf: ReadonlyMap<number, { readonly display?: string }>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  macToId: ReadonlyMap<string, string>,
  uniqueNameToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  routerMacs: ReadonlySet<string>,
  directRouterCands: Map<string, readonly [string, string | null, string | null]>
): Set<number> {
  const rootUplinkIfs = new Set<number>();
  for (const [ifi, pmacs] of macsByIf) {
    const seenRouters: string[] = [];
    for (const m of pmacs) {
      if (!routerMacs.has(m)) continue;
      const rid = macToId.get(m);
      if (rid && !seenRouters.includes(rid)) seenRouters.push(rid);
    }
    if (seenRouters.length === 0) continue;
    rootUplinkIfs.add(ifi);
    seenRouters.sort((a, b) => (allDevs.get(a)?.ip ?? a).localeCompare(allDevs.get(b)?.ip ?? b));
    const topRouter = seenRouters[0];
    const plbl = portsByIf.get(ifi)?.display ?? `if${String(ifi)}`;
    if (
      topRouter &&
      shouldReplaceDirectRouterCand(
        directRouterCands.get(uDev.id),
        topRouter,
        plbl,
        uDev.id,
        rootRouterIds,
        uniqueNameToId
      )
    ) {
      directRouterCands.set(uDev.id, [topRouter, plbl, null]);
    }
  }
  return rootUplinkIfs;
}

function recordSwitchPortDevIds(
  uDevId: string,
  macsByIf: ReadonlyMap<number, ReadonlySet<string>>,
  macToId: ReadonlyMap<string, string>,
  fdbDevIdsBySwitchPort: FdbDevIdsBySwitchPort
): void {
  const byIf = new Map<number, ReadonlySet<string>>();
  for (const [ifi, pmacs] of macsByIf) {
    const devIds = new Set<string>();
    for (const m of pmacs) {
      const devId = macToId.get(m);
      if (devId && devId !== uDevId) devIds.add(devId);
    }
    if (devIds.size > 0) byIf.set(ifi, devIds);
  }
  if (byIf.size > 0) fdbDevIdsBySwitchPort.set(uDevId, byIf);
}

function addFdbCandidates(
  switches: readonly TreeDeviceInput[],
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  macToId: ReadonlyMap<string, string>,
  uniqueNameToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  routerMacs: ReadonlySet<string>,
  downstreamOf: ReadonlyMap<string, DownstreamRouterInfo>,
  wanArpMacsByRouter: ReadonlyMap<string, ReadonlySet<string>>,
  candParents: Map<string, Cand[]>
): {
  switchDownlinkCounts: Map<string, number>;
  directRouterCands: Map<string, readonly [string, string | null, string | null]>;
  fdbDevIdsBySwitchPort: FdbDevIdsBySwitchPort;
} {
  const switchDownlinkCounts = new Map<string, number>();
  const directRouterCands = new Map<string, readonly [string, string | null, string | null]>();
  const fdbDevIdsBySwitchPort: FdbDevIdsBySwitchPort = new Map();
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
    recordSwitchPortDevIds(uDev.id, macsByIf, macToId, fdbDevIdsBySwitchPort);
    // Pass A: identify root-router uplink ports across the whole switch before processing children
    const rootUplinkIfs = collectRootUplinkPorts(
      uDev,
      macsByIf,
      portsByIf,
      allDevs,
      macToId,
      uniqueNameToId,
      rootRouterIds,
      routerMacs,
      directRouterCands
    );
    // Pass B: emit children and downstream-router edges on non-root-uplink ports
    let totalDlDevs = 0;
    for (const [ifi, pmacs] of macsByIf) {
      if (rootUplinkIfs.has(ifi)) continue;
      const p = portsByIf.get(ifi);
      totalDlDevs += processSwitchFdbPort(
        uDev,
        ifi,
        pmacs,
        p?.display ?? `if${String(ifi)}`,
        p?.speed_mbps ?? 0,
        macToId,
        uniqueNameToId,
        rootRouterIds,
        downstreamOf,
        wanArpMacsByRouter,
        directRouterCands,
        candParents
      );
    }
    switchDownlinkCounts.set(uDev.id, totalDlDevs);
  }
  return { switchDownlinkCounts, directRouterCands, fdbDevIdsBySwitchPort };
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
  const { downstreamOf, wanArpMacsByRouter } = inferDownstreamRouters(wanRouters, macToId);
  const edgeRouters = wanRouters.filter((r) => !downstreamOf.has(r.id));
  const rootPool =
    edgeRouters.length > 0 ? edgeRouters : wanRouters.length > 0 ? wanRouters : routers;
  const rootRouterIds = new Set(rootPool.map((r) => r.id));
  const routerMacs = new Set<string>();
  for (const r of routers) {
    if (!rootRouterIds.has(r.id)) continue;
    for (const m of r.macs ?? []) routerMacs.add(m);
  }

  const nonRootDevs = [...routers, ...switches].filter((d) => !rootRouterIds.has(d.id));
  const candParents = new Map<string, Cand[]>(nonRootDevs.map((d) => [d.id, []]));
  addLldpCandidates(lldpById, allDevs, macToId, uniqueNameToId, rootRouterIds, candParents);
  const { switchDownlinkCounts, directRouterCands, fdbDevIdsBySwitchPort } = addFdbCandidates(
    switches,
    allDevs,
    macToId,
    uniqueNameToId,
    rootRouterIds,
    routerMacs,
    downstreamOf,
    wanArpMacsByRouter,
    candParents
  );
  for (const [rid, info] of downstreamOf) {
    const list = candParents.get(rid);
    if (list && list.length === 0) {
      list.push([3, 0, 0, info.upstreamId, null, info.childWanPort, 'wan_arp', null]);
    }
  }
  const parentMap = selectBestParents(
    nonRootDevs,
    candParents,
    switchDownlinkCounts,
    directRouterCands,
    fdbDevIdsBySwitchPort,
    uniqueNameToId,
    allDevs,
    rootRouterIds
  );
  const depthMap = computeDepthMap(rootRouterIds, nonRootDevs, parentMap, lastParents, allDevs);
  return { parentMap, depthMap };
}
