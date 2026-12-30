/**
 * Parent selection and depth-map computation extracted from `topologyTree.ts`.
 */
import type { ParentEvidence, ParentTuple, TreeDeviceInput } from './topologyTree.ts';
import { resolvePortLabelManagedDeviceId } from './topologyTreeLabels.ts';

export type TreeCand = readonly [
  rank: number,
  speedNeg: number,
  tie: number,
  parentId: string,
  parentPort: string | null,
  childPort: string | null,
  evidence: ParentEvidence,
  parentIfIndex: number | null
];

export type FdbDevIdsBySwitchPort = Map<string, Map<number, ReadonlySet<string>>>;

const DEPTH_ITER_PAD = 2;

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

export function selectBestParents(
  nonRootDevs: readonly TreeDeviceInput[],
  candParents: ReadonlyMap<string, TreeCand[]>,
  switchDownlinkCounts: ReadonlyMap<string, number>,
  directRouterCands: ReadonlyMap<string, readonly [string, string | null, string | null]>,
  fdbDevIdsBySwitchPort: FdbDevIdsBySwitchPort,
  uniqueNameToId: ReadonlyMap<string, string>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  rootRouterIds: ReadonlySet<string>
): Map<string, ParentTuple> {
  const compareCand = (a: TreeCand, b: TreeCand): number => {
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
  assignFromCands(false);
  return parentMap;
}

export function computeDepthMap(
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
