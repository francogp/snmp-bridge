/**
 * Pure multi-device tree inference helpers (LLDP/FDB/cache parent selection).
 */
import { normName } from '../shared/normalize.ts';
import type { LldpNeighbor } from './snmpTypes.ts';

export const WAN_NAME_RE = /(isp|wan|pppoe)/i;
const DEPTH_ITER_PAD = 2;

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

interface DownstreamRouterInfo {
  readonly upstreamId: string;
  readonly childWanPort: string | null;
}

function getWanIfIndices(dev: TreeDeviceInput): Set<number> {
  const out = new Set<number>(dev.topo?.default_wan_if_indices ?? []);
  for (const it of dev.metrics?.interfaces ?? []) {
    if (it.if_index !== undefined && it.status === 'up' && WAN_NAME_RE.test(it.name ?? '')) {
      out.add(it.if_index);
    }
  }
  return out;
}

function removeCyclesFromDownstream(downstreamOf: Map<string, DownstreamRouterInfo>): void {
  const cycleNodes = new Set<string>();
  for (const startId of downstreamOf.keys()) {
    const path: string[] = [];
    const pos = new Map<string, number>();
    let cur: string | undefined = startId;
    while (cur && downstreamOf.has(cur)) {
      const seenAt = pos.get(cur);
      if (seenAt !== undefined) {
        for (const id of path.slice(seenAt)) cycleNodes.add(id);
        break;
      }
      pos.set(cur, path.length);
      path.push(cur);
      cur = downstreamOf.get(cur)?.upstreamId;
    }
  }
  for (const id of cycleNodes) downstreamOf.delete(id);
}

function inferDownstreamRouters(
  wanRouters: readonly TreeDeviceInput[],
  macToId: ReadonlyMap<string, string>
): {
  downstreamOf: Map<string, DownstreamRouterInfo>;
  wanArpMacsByRouter: Map<string, Set<string>>;
} {
  const wanById = new Map(wanRouters.map((r) => [r.id, r]));
  const wanArpMacsByRouter = new Map<string, Set<string>>();
  const wanArpRoutersByRouter = new Map<string, Map<string, string | null>>();

  for (const r of wanRouters) {
    const wanIdx = getWanIfIndices(r);
    const ifNameByIdx = new Map<number, string>();
    for (const it of r.metrics?.interfaces ?? []) {
      if (it.if_index !== undefined && it.name) ifNameByIdx.set(it.if_index, it.name);
    }
    const macSet = new Set<string>();
    const upstreamMap = new Map<string, string | null>();
    for (const row of r.topo?.arp ?? []) {
      if (!row.mac || !wanIdx.has(row.if_index)) continue;
      macSet.add(row.mac);
      const uId = macToId.get(row.mac);
      if (uId && uId !== r.id && wanById.has(uId) && !upstreamMap.has(uId)) {
        upstreamMap.set(uId, ifNameByIdx.get(row.if_index) ?? null);
      }
    }
    wanArpMacsByRouter.set(r.id, macSet);
    wanArpRoutersByRouter.set(r.id, upstreamMap);
  }

  const downstreamOf = new Map<string, DownstreamRouterInfo>();
  for (const r of wanRouters) {
    const seenUp = wanArpRoutersByRouter.get(r.id);
    if (!seenUp || seenUp.size === 0) continue;
    const candidates = [...seenUp.keys()]
      .filter((uId) => !wanArpRoutersByRouter.get(uId)?.has(r.id))
      .sort((a, b) => (wanById.get(a)?.ip ?? a).localeCompare(wanById.get(b)?.ip ?? b));
    const chosen = candidates[0];
    if (chosen) {
      downstreamOf.set(r.id, { upstreamId: chosen, childWanPort: seenUp.get(chosen) ?? null });
    }
  }
  removeCyclesFromDownstream(downstreamOf);
  return { downstreamOf, wanArpMacsByRouter };
}

type Cand = readonly [
  rank: number,
  dlCount: number,
  negSpeed: number,
  parentId: string,
  parentPort: string | null,
  childPort: string | null,
  evidence: ParentEvidence,
  parentIfIndex: number | null
];

type FdbDevIdsBySwitchPort = Map<string, Map<number, ReadonlySet<string>>>;

export function buildUniqueNameToId(
  devices: Iterable<Pick<TreeDeviceInput, 'id' | 'name'>>
): Map<string, string> {
  const list = [...devices];
  const nameCounts = new Map<string, number>();
  for (const d of list) {
    const nm = normName(d.name);
    if (nm) nameCounts.set(nm, (nameCounts.get(nm) ?? 0) + 1);
  }
  const uniqueNameToId = new Map<string, string>();
  for (const d of list) {
    const nm = normName(d.name);
    if (nm && nameCounts.get(nm) === 1) uniqueNameToId.set(nm, d.id);
  }
  return uniqueNameToId;
}

export function resolvePortLabelManagedDeviceId(
  portLabel: string | null | undefined,
  ownerId: string,
  uniqueNameToId: ReadonlyMap<string, string>
): string | null {
  if (!portLabel) return null;
  for (const match of portLabel.matchAll(/\(([^()]+)\)/g)) {
    const nm = normName(match[1]);
    if (!nm) continue;
    const devId = uniqueNameToId.get(nm);
    if (devId && devId !== ownerId) return devId;
  }
  return null;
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
      ?.push([0, 0, 0, uId, nb.local_port ?? null, nb.rem_port_id ?? null, 'lldp', null]);
    return;
  }
  if (rootRouterIds.has(vId)) {
    candParents
      .get(uId)
      ?.push([0, 0, 0, vId, nb.rem_port_id ?? null, nb.local_port ?? null, 'lldp', null]);
    return;
  }
  candParents
    .get(vId)
    ?.push([2, 1, 0, uId, nb.local_port ?? null, nb.rem_port_id ?? null, 'lldp', null]);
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

function wouldCreateCycle(
  parentMap: ReadonlyMap<string, ParentTuple>,
  childId: string,
  candidateParentId: string
): boolean {
  let cur: string | undefined = candidateParentId;
  const seen = new Set<string>();
  while (cur) {
    if (cur === childId) return true;
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = parentMap.get(cur)?.[0];
  }
  return false;
}

function collectAncestors(
  parentMap: ReadonlyMap<string, ParentTuple>,
  startId: string
): Set<string> {
  const ancestors = new Set<string>();
  let cur = parentMap.get(startId)?.[0];
  while (cur && !ancestors.has(cur)) {
    ancestors.add(cur);
    cur = parentMap.get(cur)?.[0];
  }
  return ancestors;
}

function hasAncestorInSet(
  ancestors: ReadonlySet<string>,
  devIds: ReadonlySet<string> | undefined
): boolean {
  if (!devIds || ancestors.size === 0) return false;
  for (const id of devIds) {
    if (ancestors.has(id)) return true;
  }
  return false;
}

function isUplinkCandidateToAncestor(
  parentMap: ReadonlyMap<string, ParentTuple>,
  pid: string,
  parentPort: string | null,
  parentIfIndex: number | null,
  fdbDevIdsBySwitchPort: FdbDevIdsBySwitchPort,
  uniqueNameToId: ReadonlyMap<string, string>
): boolean {
  const ancestors = collectAncestors(parentMap, pid);
  if (ancestors.size === 0) return false;
  if (parentIfIndex !== null) {
    const devIdsOnPort = fdbDevIdsBySwitchPort.get(pid)?.get(parentIfIndex);
    if (hasAncestorInSet(ancestors, devIdsOnPort)) return true;
  }
  const aliasId = resolvePortLabelManagedDeviceId(parentPort, pid, uniqueNameToId);
  return aliasId !== null && ancestors.has(aliasId);
}

function selectBestParents(
  nonRootDevs: readonly TreeDeviceInput[],
  candParents: ReadonlyMap<string, Cand[]>,
  switchDownlinkCounts: ReadonlyMap<string, number>,
  directRouterCands: ReadonlyMap<string, readonly [string, string | null, string | null]>,
  fdbDevIdsBySwitchPort: FdbDevIdsBySwitchPort,
  uniqueNameToId: ReadonlyMap<string, string>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  rootRouterIds: ReadonlySet<string>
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
  // Pass 1a: anchor devices with a direct LLDP router uplink first so access switches
  // can never hijack the core.
  for (const dev of nonRootDevs) {
    const cands = [...(candParents.get(dev.id) ?? [])].sort(compareCand);
    const lldpRoot = cands.find((c) => c[0] === 0 && rootRouterIds.has(c[3]));
    if (lldpRoot && !wouldCreateCycle(parentMap, dev.id, lldpRoot[3])) {
      parentMap.set(dev.id, [lldpRoot[3], lldpRoot[4], lldpRoot[5], lldpRoot[6]]);
    }
  }
  const isAnchoredRouter = (devId: string): boolean => {
    const target = directRouterCands.get(devId)?.[0];
    return target !== undefined && (rootRouterIds.has(target) || parentMap.has(target));
  };
  const compareDirectRouterCand = (a: TreeDeviceInput, b: TreeDeviceInput): number => {
    const ra = isAnchoredRouter(a.id) ? 0 : 1;
    const rb = isAnchoredRouter(b.id) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    const da = switchDownlinkCounts.get(a.id) ?? 0;
    const db = switchDownlinkCounts.get(b.id) ?? 0;
    if (da !== db) return db - da;
    return (a.ip ?? a.id).localeCompare(b.ip ?? b.id);
  };
  // Pass 1b: if no switch anchored via LLDP, anchor the single FDB direct-router switch
  // with the highest downlink count (preferring root-router uplinks over downstream routers).
  if (parentMap.size === 0 && directRouterCands.size > 0) {
    const rankedDr = nonRootDevs
      .filter((dev) => directRouterCands.has(dev.id))
      .sort(compareDirectRouterCand);
    const coreDev = rankedDr[0];
    const dr = coreDev ? directRouterCands.get(coreDev.id) : undefined;
    if (coreDev && dr && !wouldCreateCycle(parentMap, coreDev.id, dr[0])) {
      parentMap.set(coreDev.id, [dr[0], dr[1], null, 'fdb']);
    }
  }
  // Pass 2: expand outward from root-anchored switches so unparented access switches
  // can never hijack an unanchored core/distribution switch.
  const assignFromCands = (anchoredOnly: boolean): boolean => {
    let changed = false;
    for (const dev of nonRootDevs) {
      if (parentMap.has(dev.id)) continue;
      const cands = [...(candParents.get(dev.id) ?? [])].sort(compareCand);
      const chosen = cands.find(
        ([, , , pid, parentPort, , , parentIfIndex]) =>
          (!anchoredOnly || rootRouterIds.has(pid) || parentMap.has(pid)) &&
          !wouldCreateCycle(parentMap, dev.id, pid) &&
          !isUplinkCandidateToAncestor(
            parentMap,
            pid,
            parentPort,
            parentIfIndex,
            fdbDevIdsBySwitchPort,
            uniqueNameToId
          )
      );
      if (chosen) {
        parentMap.set(dev.id, [chosen[3], chosen[4], chosen[5], chosen[6]]);
        changed = true;
      }
    }
    return changed;
  };
  const expandFromAnchored = (): void => {
    while (assignFromCands(true)) {
      // Expand layer by layer until no new switch attaches to an anchored parent.
    }
  };
  expandFromAnchored();
  // Pass 3 (fallback): anchor unparented devices via direct FDB router uplink one at a time
  // (highest downlink count first, preferring already-anchored routers) and expand outward
  // after each anchor so a downstream router's core switch builds its full LAN tree instead
  // of flattening every switch onto the router.
  while (directRouterCands.size > 0) {
    const nextDev = nonRootDevs
      .filter((dev) => {
        if (parentMap.has(dev.id)) return false;
        const dr = directRouterCands.get(dev.id);
        return dr !== undefined && !wouldCreateCycle(parentMap, dev.id, dr[0]);
      })
      .sort(compareDirectRouterCand)[0];
    const dr = nextDev ? directRouterCands.get(nextDev.id) : undefined;
    if (!nextDev || !dr) break;
    parentMap.set(nextDev.id, [dr[0], dr[1], null, 'fdb']);
    expandFromAnchored();
  }
  // Pass 4 (last resort): attach any remaining non-root devices even if no root anchor exists.
  assignFromCands(false);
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
      if (lp && allDevs.has(lp[0]) && !wouldCreateCycle(parentMap, dev.id, lp[0])) {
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
