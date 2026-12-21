/**
 * Unified orthogonal shared-trunk bus layout for all topology sizes.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { nodeSize } from './nodeGeometry.ts';

export interface NodePosition {
  readonly x: number;
  readonly y: number;
  readonly railX?: number;
  readonly lateralPublic?: boolean;
}

export type LayoutNodeId = string & { readonly __layoutNodeId?: 'LayoutNodeId' };

export interface LayoutResult {
  readonly positions: Record<LayoutNodeId, NodePosition>;
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly hiddenHostCounts: Record<LayoutNodeId, number>;
}

export const TRUNK_OFFSET_Y = 28;
const INFRA_TYPES = new Set<string>(['router', 'switch', 'hub', 'nvr', 'ap']);
const TYPE_ORDER = new Map<string, number>([
  ['switch', 0],
  ['nvr', 1],
  ['ap', 2],
  ['hub', 3]
]);
const UNKNOWN_TYPE_ORDER = 9;
const SUBTREE_GAP = 32;
const HOST_RAIL_W = 22;
const HOST_GAP_X = 36;
const HOST_GAP_Y = 34;
const HOST_COLS = 3;
const MIN_HOST_COL_W = 132;
const MIN_HOST_ROW_H = 46;
const LEVEL_GAP_Y = 92;
const PUB_OFFSET_X = 76;
const PUB_GAP_Y = 30;
const PUB_MIN_W = 156;
const PUB_MIN_Y = 24;
const ROOT_TOP_WITH_WAN = 165;
const ROOT_TOP_NO_WAN = 64;
const WAN_GAP_X = 36;
const WAN_Y = 60;
const BOUNDS_PAD_X = 60;
const BOUNDS_PAD_TOP = 40;
const BOUNDS_PAD_BOTTOM = 60;
const DEFAULT_HALF_SPAN_X = 400;
const DEFAULT_MAX_Y = 600;
const DOUBLE = 2;

interface HostGridMetrics {
  readonly w: number;
  readonly h: number;
  readonly cols: number;
  readonly colW: number;
  readonly rowHs: number[];
}

interface PartitionedGraph {
  readonly nodeById: Map<string, TopologyNode>;
  readonly publicHostsByParent: Map<string, TopologyNode[]>;
  readonly childrenByParent: Map<string, TopologyNode[]>;
  readonly hasParent: Set<string>;
  readonly hiddenHostCounts: Map<string, number>;
}

function appendToMapList<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const list = map.get(key) ?? [];
  list.push(item);
  map.set(key, list);
}

function partitionTopologyLinks(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  expandedParents: ReadonlySet<string>,
  expandAllHosts: boolean
): PartitionedGraph {
  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const publicHostsByParent = new Map<string, TopologyNode[]>();
  const childrenByParent = new Map<string, TopologyNode[]>();
  const hasParent = new Set<string>();
  const hiddenHostCounts = new Map<string, number>();

  for (const link of links) {
    const src = nodeById.get(link.source);
    const tgt = nodeById.get(link.target);
    if (!src || !tgt) continue;
    if (src.type === 'wan' && tgt.type === 'router') continue;
    if (tgt.type === 'host' && tgt.zone === 'public' && src.type === 'router') {
      appendToMapList(publicHostsByParent, src.id, tgt);
      hasParent.add(tgt.id);
      continue;
    }
    if (tgt.type === 'host' && !expandAllHosts && !expandedParents.has(src.id)) {
      hiddenHostCounts.set(src.id, (hiddenHostCounts.get(src.id) ?? 0) + 1);
      continue;
    }
    appendToMapList(childrenByParent, src.id, tgt);
    hasParent.add(tgt.id);
  }
  return { nodeById, publicHostsByParent, childrenByParent, hasParent, hiddenHostCounts };
}

function splitChildren(
  childrenByParent: ReadonlyMap<string, TopologyNode[]>,
  nid: string
): { infra: TopologyNode[]; hosts: TopologyNode[] } {
  const all = childrenByParent.get(nid) ?? [];
  const infra = all
    .filter((c) => INFRA_TYPES.has(c.type))
    .sort((a, b) =>
      a.type === b.type
        ? a.name.localeCompare(b.name)
        : (TYPE_ORDER.get(a.type) ?? UNKNOWN_TYPE_ORDER) -
          (TYPE_ORDER.get(b.type) ?? UNKNOWN_TYPE_ORDER)
    );
  const hosts = all
    .filter((c) => !INFRA_TYPES.has(c.type))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { infra, hosts };
}

function computeHostGridMetrics(hosts: readonly TopologyNode[]): HostGridMetrics {
  if (!hosts.length) return { w: 0, h: 0, cols: 0, colW: 0, rowHs: [] };
  const cols = Math.min(HOST_COLS, hosts.length);
  const colW = Math.max(...hosts.map((h) => nodeSize(h).w), MIN_HOST_COL_W);
  const rowHs: number[] = [];
  for (let i = 0; i < hosts.length; i += cols) {
    rowHs.push(Math.max(...hosts.slice(i, i + cols).map((h) => nodeSize(h).h), MIN_HOST_ROW_H));
  }
  const w = cols * (HOST_RAIL_W + colW) + Math.max(0, cols - 1) * (HOST_GAP_X - HOST_RAIL_W);
  const h = rowHs.reduce((a, b) => a + b, 0) + Math.max(0, rowHs.length - 1) * HOST_GAP_Y;
  return { w, h, cols, colW, rowHs };
}

function placeWanNodes(
  wans: readonly TopologyNode[],
  routers: readonly TopologyNode[],
  links: readonly TopologyLink[],
  nodeById: ReadonlyMap<string, TopologyNode>,
  positions: Map<string, NodePosition>
): void {
  const wanTarget = new Map<string, string>();
  for (const l of links) {
    if (nodeById.get(l.source)?.type === 'wan') wanTarget.set(l.source, l.target);
  }
  const wansByRouter = new Map<string, TopologyNode[]>();
  for (const w of wans) {
    const rid = wanTarget.get(w.id) ?? routers[0]?.id;
    if (rid) appendToMapList(wansByRouter, rid, w);
  }
  for (const [rid, wlist] of wansByRouter) {
    const rp = positions.get(rid);
    if (!rp) continue;
    const total = wlist.reduce((s, w) => s + nodeSize(w).w, 0) + (wlist.length - 1) * WAN_GAP_X;
    let wx = rp.x - total / DOUBLE;
    for (const w of wlist) {
      const ww = nodeSize(w).w;
      positions.set(w.id, { x: wx + ww / DOUBLE, y: WAN_Y });
      wx += ww + WAN_GAP_X;
    }
  }
}

function placePublicHosts(
  publicHostsByParent: ReadonlyMap<string, TopologyNode[]>,
  nodeById: ReadonlyMap<string, TopologyNode>,
  positions: Map<string, NodePosition>
): void {
  for (const [pid, pubList] of publicHostsByParent) {
    const pp = positions.get(pid);
    const parentNode = nodeById.get(pid);
    if (!pp || !parentNode || !pubList.length) continue;
    pubList.sort((a, b) => a.name.localeCompare(b.name));
    const pSize = nodeSize(parentNode);
    const maxPubW = Math.max(...pubList.map((h) => nodeSize(h).w), PUB_MIN_W);
    const totalH =
      pubList.reduce((s, h) => s + nodeSize(h).h, 0) + (pubList.length - 1) * PUB_GAP_Y;
    let py = Math.max(PUB_MIN_Y, pp.y - totalH / DOUBLE);
    const px = pp.x + pSize.w / DOUBLE + PUB_OFFSET_X + maxPubW / DOUBLE;
    for (const h of pubList) {
      const hh = nodeSize(h).h;
      positions.set(h.id, { x: px, y: py + hh / DOUBLE, lateralPublic: true });
      py += hh + PUB_GAP_Y;
    }
  }
}

function computeBounds(
  nodes: readonly TopologyNode[],
  positions: ReadonlyMap<string, NodePosition>
): LayoutResult['bounds'] {
  const placedNodes = nodes.filter((n) => positions.has(n.id));
  const xs = placedNodes.flatMap((n) => {
    const p = positions.get(n.id);
    if (!p) return [];
    const halfW = nodeSize(n).w / DOUBLE;
    return [p.x - halfW, p.x + halfW];
  });
  const ys = placedNodes.flatMap((n) => {
    const p = positions.get(n.id);
    if (!p) return [];
    const halfH = nodeSize(n).h / DOUBLE;
    return [p.y - halfH, p.y + halfH];
  });
  return {
    minX: Math.min(...xs, -DEFAULT_HALF_SPAN_X) - BOUNDS_PAD_X,
    maxX: Math.max(...xs, DEFAULT_HALF_SPAN_X) + BOUNDS_PAD_X,
    minY: Math.min(...ys, 0) - BOUNDS_PAD_TOP,
    maxY: Math.max(...ys, DEFAULT_MAX_Y) + BOUNDS_PAD_BOTTOM
  };
}

function sortRoots(nodes: readonly TopologyNode[], hasParent: ReadonlySet<string>): TopologyNode[] {
  return nodes
    .filter((n) => INFRA_TYPES.has(n.type) && !hasParent.has(n.id))
    .sort((a, b) => {
      if (a.type === 'router' && b.type !== 'router') return -1;
      if (b.type === 'router' && a.type !== 'router') return 1;
      return a.name.localeCompare(b.name);
    });
}

function placeHostGrid(
  hosts: readonly TopologyNode[],
  hg: HostGridMetrics,
  startX: number,
  startY: number,
  positions: Map<string, NodePosition>
): void {
  const colStride = HOST_RAIL_W + hg.colW + (HOST_GAP_X - HOST_RAIL_W);
  let ry = startY;
  for (let i = 0; i < hosts.length; i += hg.cols) {
    const row = hosts.slice(i, i + hg.cols);
    const rowH = hg.rowHs[Math.floor(i / hg.cols)] ?? MIN_HOST_ROW_H;
    row.forEach((h, col) => {
      const railX = startX + col * colStride;
      positions.set(h.id, {
        x: railX + HOST_RAIL_W + hg.colW / DOUBLE,
        y: ry + rowH / DOUBLE,
        railX
      });
    });
    ry += rowH + HOST_GAP_Y;
  }
}

export function computeLayout(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  expandedParents: ReadonlySet<string>,
  expandAllHosts: boolean
): LayoutResult {
  const positionsMap = new Map<string, NodePosition>();
  const routers = nodes.filter((n) => n.type === 'router');
  const wans = nodes.filter((n) => n.type === 'wan');
  const graph = partitionTopologyLinks(nodes, links, expandedParents, expandAllHosts);

  const spanW = new Map<string, number>();
  const visitedSpan = new Set<string>();
  const computeSpan = (node: TopologyNode): number => {
    if (visitedSpan.has(node.id)) return nodeSize(node).w;
    visitedSpan.add(node.id);
    const ownW = nodeSize(node).w;
    const { infra, hosts } = splitChildren(graph.childrenByParent, node.id);
    const infraW = infra.length
      ? infra.reduce((sum, c) => sum + computeSpan(c), 0) + (infra.length - 1) * SUBTREE_GAP
      : 0;
    const hg = computeHostGridMetrics(hosts);
    const total =
      infraW > 0 && hg.w > 0
        ? Math.max(ownW, infraW + SUBTREE_GAP + hg.w)
        : Math.max(ownW, infraW, hg.w);
    spanW.set(node.id, total);
    return total;
  };

  const placed = new Set<string>();
  const placeSubtree = (node: TopologyNode, leftX: number, topY: number): void => {
    if (placed.has(node.id)) return;
    placed.add(node.id);
    const sz = nodeSize(node);
    const mySpan = spanW.get(node.id) ?? sz.w;
    const { infra, hosts } = splitChildren(graph.childrenByParent, node.id);
    const hg = computeHostGridMetrics(hosts);
    const infraW = infra.length
      ? infra.reduce((sum, c) => sum + (spanW.get(c.id) ?? nodeSize(c).w), 0) +
        (infra.length - 1) * SUBTREE_GAP
      : 0;
    const childrenTotalW = infraW > 0 && hg.w > 0 ? infraW + SUBTREE_GAP + hg.w : infraW + hg.w;
    positionsMap.set(node.id, { x: leftX + mySpan / DOUBLE, y: topY + sz.h / DOUBLE });

    const childTopY = topY + sz.h + LEVEL_GAP_Y;
    let cursorX = leftX + (mySpan - childrenTotalW) / DOUBLE;
    for (const c of infra) {
      const cw = spanW.get(c.id) ?? nodeSize(c).w;
      placeSubtree(c, cursorX, childTopY);
      cursorX += cw + SUBTREE_GAP;
    }
    if (hosts.length) placeHostGrid(hosts, hg, cursorX, childTopY, positionsMap);
  };

  const roots = sortRoots(nodes, graph.hasParent);
  for (const r of roots) computeSpan(r);

  const rootTopY = wans.length ? ROOT_TOP_WITH_WAN : ROOT_TOP_NO_WAN;
  let rx = 0;
  for (const r of roots) {
    const rw = spanW.get(r.id) ?? nodeSize(r).w;
    placeSubtree(r, rx, rootTopY);
    const pubList = graph.publicHostsByParent.get(r.id) ?? [];
    const pubW = pubList.length
      ? PUB_OFFSET_X + Math.max(...pubList.map((h) => nodeSize(h).w), PUB_MIN_W)
      : 0;
    rx += Math.max(rw, rw / DOUBLE + nodeSize(r).w / DOUBLE + pubW) + SUBTREE_GAP * DOUBLE;
  }

  placeWanNodes(wans, routers, links, graph.nodeById, positionsMap);
  placePublicHosts(graph.publicHostsByParent, graph.nodeById, positionsMap);

  return {
    positions: Object.fromEntries(positionsMap),
    hiddenHostCounts: Object.fromEntries(graph.hiddenHostCounts),
    bounds: computeBounds(nodes, positionsMap)
  };
}
