/**
 * Downstream WAN router inference and LLDP candidate discovery helpers
 * extracted from `topologyTree.ts`.
 */
import { normName } from '../shared/normalize.ts';
import type { LldpNeighbor } from './snmpTypes.ts';
import type { TreeDeviceInput } from './topologyTree.ts';
import { WAN_NAME_RE } from './topologyTreeLabels.ts';
import type { TreeCand } from './topologyTreeSelection.ts';

export interface DownstreamRouterInfo {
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

export function inferDownstreamRouters(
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
  candParents: Map<string, TreeCand[]>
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

export function addLldpCandidates(
  lldpById: ReadonlyMap<string, readonly LldpNeighbor[]>,
  allDevs: ReadonlyMap<string, TreeDeviceInput>,
  macToId: ReadonlyMap<string, string>,
  uniqueNameToId: ReadonlyMap<string, string>,
  rootRouterIds: ReadonlySet<string>,
  candParents: Map<string, TreeCand[]>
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
