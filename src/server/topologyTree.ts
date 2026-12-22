/**
 * Pure multi-device tree inference helpers (LLDP/FDB/cache parent selection).
 */
import { normName } from '../shared/normalize.ts';
import type { LldpNeighbor } from './snmpTypes.ts';

export const WAN_NAME_RE = /(isp|wan|pppoe)/i;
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

function selectBestParents(
  nonRootDevs: readonly TreeDeviceInput[],
  candParents: ReadonlyMap<string, Cand[]>,
  switchDownlinkCounts: ReadonlyMap<string, number>,
  directRouterCands: ReadonlyMap<string, readonly [string, string | null, string | null]>,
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
  // Pass 1b: if no switch anchored via LLDP, anchor the single FDB direct-router switch
  // with the highest downlink count (the core switch) — never flatten all access switches.
  if (parentMap.size === 0 && directRouterCands.size > 0) {
    const rankedDr = nonRootDevs
      .filter((dev) => directRouterCands.has(dev.id))
      .sort((a, b) => {
        const da = switchDownlinkCounts.get(a.id) ?? 0;
        const db = switchDownlinkCounts.get(b.id) ?? 0;
        if (da !== db) return db - da;
        return (a.ip ?? a.id).localeCompare(b.ip ?? b.id);
      });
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
        ([, , , pid]) =>
          (!anchoredOnly || rootRouterIds.has(pid) || parentMap.has(pid)) &&
          !wouldCreateCycle(parentMap, dev.id, pid)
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
  // Pass 3 (fallback): attach still-unparented devices via direct FDB router uplink, then expand.
  let attachedFallback = false;
  for (const dev of nonRootDevs) {
    if (parentMap.has(dev.id)) continue;
    const dr = directRouterCands.get(dev.id);
    if (dr && !wouldCreateCycle(parentMap, dev.id, dr[0])) {
      parentMap.set(dev.id, [dr[0], dr[1], null, 'fdb']);
      attachedFallback = true;
    }
  }
  if (attachedFallback) expandFromAnchored();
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
    allDevs,
    rootRouterIds
  );
  const depthMap = computeDepthMap(rootRouterIds, nonRootDevs, parentMap, lastParents, allDevs);
  return { parentMap, depthMap };
}
