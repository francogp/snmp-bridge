import { expect } from 'vite-plus/test';

import { normalizeMac } from '../../src/shared/mac.ts';
import type { TopologyLink, TopologyNode } from '../../src/shared/types.ts';

export type ParentEntry = readonly [string, string | null, string | null, string];

/** Assert parentMap has no cycles (DFS walk). */
export function assertParentMapAcyclic(parentMap: ReadonlyMap<string, ParentEntry>): void {
  for (const startId of parentMap.keys()) {
    const visited = new Set<string>([startId]);
    let cur: string | undefined = startId;
    while (cur !== undefined) {
      const next: string | undefined = parentMap.get(cur)?.[0];
      if (!next) break;
      expect(visited.has(next), `Cycle detected in parentMap involving '${next}'`).toBe(false);
      visited.add(next);
      cur = next;
    }
  }
}

/** Assert every switch in parentMap resolves to a root ID (no dangling cycle or orphan parent). */
export function assertParentMapReachesRoot(
  parentMap: ReadonlyMap<string, ParentEntry>,
  rootIds: ReadonlySet<string>
): void {
  for (const startId of parentMap.keys()) {
    const visited = new Set<string>();
    let cur: string | undefined = startId;
    while (cur !== undefined && !rootIds.has(cur)) {
      expect(visited.has(cur), `Non-terminating chain at '${cur}'`).toBe(false);
      visited.add(cur);
      const next: string | undefined = parentMap.get(cur)?.[0];
      if (!next) break;
      cur = next;
    }
    if (rootIds.size > 0 && cur !== undefined) {
      expect(rootIds.has(cur), `Switch '${startId}' terminated at non-root '${cur}'`).toBe(true);
    }
  }
}

/** Assert non-WAN links contain no directed cycles. */
export function assertTopologyLinksAcyclic(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): void {
  const wanIds = new Set(nodes.filter((n) => n.type === 'wan').map((n) => n.id));
  const adj = new Map<string, string[]>();
  for (const link of links) {
    if (wanIds.has(link.source)) continue;
    const list = adj.get(link.source) ?? [];
    list.push(link.target);
    adj.set(link.source, list);
  }
  const color = new Map<string, 1 | 2>();
  const visit = (id: string): void => {
    color.set(id, 1);
    for (const nxt of adj.get(id) ?? []) {
      const c = color.get(nxt);
      expect(c, `Cycle detected on edge ${id} -> ${nxt}`).not.toBe(1);
      if (c === undefined) visit(nxt);
    }
    color.set(id, 2);
  };
  for (const n of nodes) {
    if (!color.has(n.id)) visit(n.id);
  }
}

/** Assert no duplicate node IDs and no duplicate normalized non-empty MAC addresses. */
export function assertUniqueIdsAndMacs(nodes: readonly TopologyNode[]): void {
  const seenIds = new Set<string>();
  const seenMacs = new Map<string, string>();
  for (const n of nodes) {
    expect(seenIds.has(n.id), `Duplicate node id '${n.id}'`).toBe(false);
    seenIds.add(n.id);
    const mac = normalizeMac(n.mac);
    if (!mac) continue;
    const prev = seenMacs.get(mac);
    expect(
      prev,
      `Duplicate normalized MAC '${mac}' on '${prev ?? ''}' and '${n.id}'`
    ).toBeUndefined();
    seenMacs.set(mac, n.id);
  }
}

/** Assert each switch appears as target of at most 1 link in the topology link list. */
export function assertSingleSwitchParent(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): void {
  const switchIds = new Set(nodes.filter((n) => n.type === 'switch').map((n) => n.id));
  const seenTargets = new Set<string>();
  for (const link of links) {
    if (!switchIds.has(link.target)) continue;
    expect(seenTargets.has(link.target), `Switch '${link.target}' has multiple parents`).toBe(
      false
    );
    seenTargets.add(link.target);
  }
}
