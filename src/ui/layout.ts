/**
 * Unified orthogonal shared-trunk bus layout for all topology sizes.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { nodeSize } from './gauges.ts';

export interface NodePosition {
  readonly x: number;
  readonly y: number;
  readonly railX?: number;
  readonly lateralPublic?: boolean;
}

export interface LayoutResult {
  readonly positions: Record<string, NodePosition>;
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly hiddenHostCounts: Record<string, number>;
}

export const TRUNK_OFFSET_Y = 28;
const INFRA_TYPES = new Set<string>(['router', 'switch', 'hub', 'nvr', 'ap']);
const SUBTREE_GAP = 32;
const HOST_RAIL_W = 22;
const HOST_GAP_X = 36;
const HOST_GAP_Y = 34;
const HOST_COLS = 3;
const LEVEL_GAP_Y = 92;
const PUB_OFFSET_X = 76;
const PUB_GAP_Y = 30;
const PUB_MIN_W = 156;

interface HostGridMetrics {
  readonly w: number;
  readonly h: number;
  readonly cols: number;
  readonly colW: number;
  readonly rowHs: number[];
}

export function computeLayout(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  expandedParents: ReadonlySet<string>,
  expandAllHosts: boolean
): LayoutResult {
  const positions: Record<string, NodePosition> = {};
  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const routers = nodes.filter((n) => n.type === 'router');
  const wans = nodes.filter((n) => n.type === 'wan');

  const publicHostsByParent = new Map<string, TopologyNode[]>();
  const childrenByParent = new Map<string, TopologyNode[]>();
  const hasParent = new Set<string>();
  const hiddenHostCounts: Record<string, number> = {};

  for (const link of links) {
    const src = nodeById.get(link.source);
    const tgt = nodeById.get(link.target);
    if (!src || !tgt) continue;
    if (src.type === 'wan' && tgt.type === 'router') continue;
    if (tgt.type === 'host' && tgt.zone === 'public' && src.type === 'router') {
      const list = publicHostsByParent.get(src.id) ?? [];
      list.push(tgt);
      publicHostsByParent.set(src.id, list);
      hasParent.add(tgt.id);
      continue;
    }
    if (tgt.type === 'host' && !expandAllHosts && !expandedParents.has(src.id)) {
      hiddenHostCounts[src.id] = (hiddenHostCounts[src.id] ?? 0) + 1;
      continue;
    }
    const list = childrenByParent.get(src.id) ?? [];
    list.push(tgt);
    childrenByParent.set(src.id, list);
    hasParent.add(tgt.id);
  }

  const typeOrder: Record<string, number> = { switch: 0, nvr: 1, ap: 2, hub: 3 };
  const splitChildren = (nid: string): { infra: TopologyNode[]; hosts: TopologyNode[] } => {
    const all = childrenByParent.get(nid) ?? [];
    const infra = all
      .filter((c) => INFRA_TYPES.has(c.type))
      .sort((a, b) =>
        a.type === b.type
          ? a.name.localeCompare(b.name)
          : (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9)
      );
    const hosts = all
      .filter((c) => !INFRA_TYPES.has(c.type))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { infra, hosts };
  };

  const hostGridMetrics = (hosts: readonly TopologyNode[]): HostGridMetrics => {
    if (!hosts.length) return { w: 0, h: 0, cols: 0, colW: 0, rowHs: [] };
    const cols = Math.min(HOST_COLS, hosts.length);
    const colW = Math.max(...hosts.map((h) => nodeSize(h).w), 132);
    const rowHs: number[] = [];
    for (let i = 0; i < hosts.length; i += cols) {
      rowHs.push(Math.max(...hosts.slice(i, i + cols).map((h) => nodeSize(h).h), 46));
    }
    const w = cols * (HOST_RAIL_W + colW) + Math.max(0, cols - 1) * (HOST_GAP_X - HOST_RAIL_W);
    const h = rowHs.reduce((a, b) => a + b, 0) + Math.max(0, rowHs.length - 1) * HOST_GAP_Y;
    return { w, h, cols, colW, rowHs };
  };

  const spanW = new Map<string, number>();
  const visitedSpan = new Set<string>();
  const computeSpan = (node: TopologyNode): number => {
    if (visitedSpan.has(node.id)) return nodeSize(node).w;
    visitedSpan.add(node.id);
    const ownW = nodeSize(node).w;
    const { infra, hosts } = splitChildren(node.id);
    const infraW = infra.length
      ? infra.reduce((sum, c) => sum + computeSpan(c), 0) + (infra.length - 1) * SUBTREE_GAP
      : 0;
    const hg = hostGridMetrics(hosts);
    const parts = [ownW];
    if (infraW > 0 && hg.w > 0) parts.push(infraW + SUBTREE_GAP + hg.w);
    else parts.push(infraW, hg.w);
    const total = Math.max(...parts);
    spanW.set(node.id, total);
    return total;
  };

  const roots = nodes
    .filter((n) => INFRA_TYPES.has(n.type) && !hasParent.has(n.id))
    .sort((a, b) => {
      if (a.type === 'router' && b.type !== 'router') return -1;
      if (b.type === 'router' && a.type !== 'router') return 1;
      return a.name.localeCompare(b.name);
    });
  for (const r of roots) computeSpan(r);

  const placed = new Set<string>();
  const placeSubtree = (node: TopologyNode, leftX: number, topY: number): void => {
    if (placed.has(node.id)) return;
    placed.add(node.id);
    const sz = nodeSize(node);
    const mySpan = spanW.get(node.id) ?? sz.w;
    const { infra, hosts } = splitChildren(node.id);
    const hg = hostGridMetrics(hosts);
    const infraW = infra.length
      ? infra.reduce((sum, c) => sum + (spanW.get(c.id) ?? nodeSize(c).w), 0) +
        (infra.length - 1) * SUBTREE_GAP
      : 0;
    const childrenTotalW = infraW > 0 && hg.w > 0 ? infraW + SUBTREE_GAP + hg.w : infraW + hg.w;

    positions[node.id] = { x: leftX + mySpan / 2, y: topY + sz.h / 2 };

    const childTopY = topY + sz.h + LEVEL_GAP_Y;
    let cursorX = leftX + (mySpan - childrenTotalW) / 2;

    for (const c of infra) {
      const cw = spanW.get(c.id) ?? nodeSize(c).w;
      placeSubtree(c, cursorX, childTopY);
      cursorX += cw + SUBTREE_GAP;
    }

    if (hosts.length) {
      const colStride = HOST_RAIL_W + hg.colW + (HOST_GAP_X - HOST_RAIL_W);
      let ry = childTopY;
      for (let i = 0; i < hosts.length; i += hg.cols) {
        const row = hosts.slice(i, i + hg.cols);
        const rowH = hg.rowHs[Math.floor(i / hg.cols)] ?? 46;
        row.forEach((h, col) => {
          const railX = cursorX + col * colStride;
          positions[h.id] = {
            x: railX + HOST_RAIL_W + hg.colW / 2,
            y: ry + rowH / 2,
            railX
          };
        });
        ry += rowH + HOST_GAP_Y;
      }
    }
  };

  const pubExtraWidth = (nid: string): number => {
    const pubList = publicHostsByParent.get(nid) ?? [];
    if (!pubList.length) return 0;
    return PUB_OFFSET_X + Math.max(...pubList.map((h) => nodeSize(h).w), PUB_MIN_W);
  };

  const rootTopY = wans.length ? 165 : 64;
  let rx = 0;
  for (const r of roots) {
    const rw = spanW.get(r.id) ?? nodeSize(r).w;
    placeSubtree(r, rx, rootTopY);
    rx += Math.max(rw, rw / 2 + nodeSize(r).w / 2 + pubExtraWidth(r.id)) + SUBTREE_GAP * 2;
  }

  // Place WAN nodes centered above their target router
  const wanTarget = new Map<string, string>();
  for (const l of links) {
    if (nodeById.get(l.source)?.type === 'wan') wanTarget.set(l.source, l.target);
  }
  const wansByRouter = new Map<string, TopologyNode[]>();
  for (const w of wans) {
    const rid = wanTarget.get(w.id) ?? routers[0]?.id;
    if (!rid) continue;
    const list = wansByRouter.get(rid) ?? [];
    list.push(w);
    wansByRouter.set(rid, list);
  }
  for (const [rid, wlist] of wansByRouter) {
    const rp = positions[rid];
    if (!rp) continue;
    const gap = 36;
    const total = wlist.reduce((s, w) => s + nodeSize(w).w, 0) + (wlist.length - 1) * gap;
    let wx = rp.x - total / 2;
    for (const w of wlist) {
      const ww = nodeSize(w).w;
      positions[w.id] = { x: wx + ww / 2, y: 60 };
      wx += ww + gap;
    }
  }

  // Place public/DMZ hosts in a lateral column beside their router
  for (const [pid, pubList] of publicHostsByParent) {
    const pp = positions[pid];
    const parentNode = nodeById.get(pid);
    if (!pp || !parentNode || !pubList.length) continue;
    pubList.sort((a, b) => a.name.localeCompare(b.name));
    const pSize = nodeSize(parentNode);
    const maxPubW = Math.max(...pubList.map((h) => nodeSize(h).w), PUB_MIN_W);
    const totalH =
      pubList.reduce((s, h) => s + nodeSize(h).h, 0) + (pubList.length - 1) * PUB_GAP_Y;
    let py = Math.max(24, pp.y - totalH / 2);
    const px = pp.x + pSize.w / 2 + PUB_OFFSET_X + maxPubW / 2;
    for (const h of pubList) {
      const hh = nodeSize(h).h;
      positions[h.id] = { x: px, y: py + hh / 2, lateralPublic: true };
      py += hh + PUB_GAP_Y;
    }
  }

  const placedNodes = nodes.filter((n) => positions[n.id]);
  const xs = placedNodes.flatMap((n) => {
    const p = positions[n.id]!;
    const halfW = nodeSize(n).w / 2;
    return [p.x - halfW, p.x + halfW];
  });
  const ys = placedNodes.flatMap((n) => {
    const p = positions[n.id]!;
    const halfH = nodeSize(n).h / 2;
    return [p.y - halfH, p.y + halfH];
  });

  return {
    positions,
    hiddenHostCounts,
    bounds: {
      minX: Math.min(...xs, -400) - 60,
      maxX: Math.max(...xs, 400) + 60,
      minY: Math.min(...ys, 0) - 40,
      maxY: Math.max(...ys, 600) + 60
    }
  };
}
