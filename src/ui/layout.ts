/**
 * Unified orthogonal shared-trunk bus layout for all topology sizes.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { placePublicHosts, placeWanNodes, WAN_LATERAL_OFFSET_X } from './layoutAnchors.ts';
import {
  ANCHOR_TAB_PROTRUSION_PX,
  hasBottomAnchorTab,
  isInactiveOrArpHost
} from './layoutHostState.ts';
import { compareRootNodes, compareTopologySiblings } from './layoutSort.ts';
import { nodeSize, trustEarWidth } from './nodeGeometry.ts';

export interface NodePosition {
  readonly x: number;
  readonly y: number;
  readonly railX?: number;
  readonly lateralPublic?: boolean;
  readonly lateralWan?: boolean;
}

export type LayoutNodeId = string & { readonly __layoutNodeId?: 'LayoutNodeId' };

export interface ArpSectionLayout {
  readonly parentId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly count: number;
  readonly collapsed: boolean;
}

export interface LayoutResult {
  readonly positions: Record<LayoutNodeId, NodePosition>;
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly hiddenHostCounts: Record<LayoutNodeId, number>;
  readonly collapsibleHostCounts: Record<LayoutNodeId, number>;
  readonly arpSections: readonly ArpSectionLayout[];
}

export const TRUNK_OFFSET_Y = 28;
const INFRA_TYPES = new Set<string>(['router', 'switch', 'hub', 'nvr', 'ap']);

function isInfraNode(node: TopologyNode): boolean {
  return INFRA_TYPES.has(node.type) || node.is_hypervisor === true;
}
const SUBTREE_GAP = 32;
const HOST_RAIL_W = 22;
const HOST_GAP_X = 36;
const HOST_GAP_Y = 34;
const PARENT_TRUNK_CLEARANCE_Y = 26;
export const ARP_HEADER_H = 26;
const ARP_HEADER_MIN_W = 280;
const ARP_SECTION_GAP_Y = 34;
const HOST_COLS = 3;
const MIN_HOST_COL_W = 132;
const MIN_HOST_ROW_H = 46;
const LEVEL_GAP_Y = 92;
const COMPACT_ASYMMETRY_RATIO = 3;
const COMPACT_MIN_WIDE_SPAN = 600;
const PUB_OFFSET_X = 76;
const PUB_MIN_W = 156;
const ROOT_TOP_NO_WAN = 64;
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
  readonly maxEarW: number;
  readonly rowHs: number[];
}

interface PartitionedGraph {
  readonly nodeById: Map<string, TopologyNode>;
  readonly publicHostsByParent: Map<string, TopologyNode[]>;
  readonly childrenByParent: Map<string, TopologyNode[]>;
  readonly linkByTarget: Map<string, TopologyLink>;
  readonly hasParent: Set<string>;
  readonly hiddenHostCounts: Map<string, number>;
  readonly collapsibleHostCounts: Map<string, number>;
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
  const linkByTarget = new Map<string, TopologyLink>();
  const hasParent = new Set<string>();
  const hiddenHostCounts = new Map<string, number>();
  const collapsibleHostCounts = new Map<string, number>();

  for (const link of links) {
    const src = nodeById.get(link.source);
    const tgt = nodeById.get(link.target);
    if (!src || !tgt) continue;
    if (src.type === 'wan' && tgt.type === 'router') continue;
    if (!linkByTarget.has(tgt.id)) linkByTarget.set(tgt.id, link);
    if (tgt.type === 'host' && tgt.zone === 'public' && src.type === 'router') {
      appendToMapList(publicHostsByParent, src.id, tgt);
      hasParent.add(tgt.id);
      continue;
    }
    if (
      tgt.type === 'host' &&
      !tgt.is_hypervisor &&
      tgt.alert_mode !== 'critical' &&
      !tgt.is_intruder &&
      !tgt.host_description_changed
    ) {
      collapsibleHostCounts.set(src.id, (collapsibleHostCounts.get(src.id) ?? 0) + 1);
      if (!expandAllHosts && !expandedParents.has(src.id)) {
        hiddenHostCounts.set(src.id, (hiddenHostCounts.get(src.id) ?? 0) + 1);
        continue;
      }
    }
    appendToMapList(childrenByParent, src.id, tgt);
    hasParent.add(tgt.id);
  }
  return {
    nodeById,
    publicHostsByParent,
    childrenByParent,
    linkByTarget,
    hasParent,
    hiddenHostCounts,
    collapsibleHostCounts
  };
}

function splitChildren(
  childrenByParent: ReadonlyMap<string, TopologyNode[]>,
  linkByTarget: ReadonlyMap<string, TopologyLink>,
  nid: string
): { infra: TopologyNode[]; hosts: TopologyNode[] } {
  const all = childrenByParent.get(nid) ?? [];
  const sorter = (a: TopologyNode, b: TopologyNode): number =>
    compareTopologySiblings(a, b, linkByTarget);
  const infra = all.filter(isInfraNode).sort(sorter);
  const hosts = all.filter((c) => !isInfraNode(c)).sort(sorter);
  return { infra, hosts };
}

function computeHostGridMetrics(hosts: readonly TopologyNode[]): HostGridMetrics {
  if (!hosts.length) return { w: 0, h: 0, cols: 0, colW: 0, maxEarW: 0, rowHs: [] };
  const cols = Math.min(HOST_COLS, hosts.length);
  const colW = Math.max(...hosts.map((h) => nodeSize(h).w), MIN_HOST_COL_W);
  const maxEarW = Math.max(0, ...hosts.map((h) => trustEarWidth(h)));
  const rowHs: number[] = [];
  for (let i = 0; i < hosts.length; i += cols) {
    rowHs.push(Math.max(...hosts.slice(i, i + cols).map((h) => nodeSize(h).h), MIN_HOST_ROW_H));
  }
  const w =
    cols * (HOST_RAIL_W + colW + maxEarW) + Math.max(0, cols - 1) * (HOST_GAP_X - HOST_RAIL_W);
  const h = rowHs.reduce((a, b) => a + b, 0) + Math.max(0, rowHs.length - 1) * HOST_GAP_Y;
  return { w, h, cols, colW, maxEarW, rowHs };
}

interface CompactedInfra {
  readonly wide: TopologyNode;
  readonly leftCompact: readonly TopologyNode[];
  readonly rightCompact: readonly TopologyNode[];
}

function spanOf(node: TopologyNode, spanW: ReadonlyMap<string, number>): number {
  return spanW.get(node.id) ?? nodeSize(node).w;
}

function computeBandWidth(
  band: readonly TopologyNode[],
  spanW: ReadonlyMap<string, number>
): number {
  if (band.length === 0) return 0;
  return band.reduce((sum, c) => sum + spanOf(c, spanW), 0) + (band.length - 1) * SUBTREE_GAP;
}

function partitionCompactedInfra(
  infra: readonly TopologyNode[],
  spanW: ReadonlyMap<string, number>,
  hasHosts: boolean
): CompactedInfra | null {
  if (infra.length === 0) return null;
  if (infra.length === 1) {
    const only = infra[0];
    if (!hasHosts || !only || spanOf(only, spanW) < COMPACT_MIN_WIDE_SPAN) return null;
    return { wide: only, leftCompact: [], rightCompact: [] };
  }
  const maxSpan = Math.max(...infra.map((c) => spanOf(c, spanW)));
  if (maxSpan < COMPACT_MIN_WIDE_SPAN) return null;
  const threshold = maxSpan / COMPACT_ASYMMETRY_RATIO;
  const wideChildren = infra.filter((c) => spanOf(c, spanW) > threshold);
  const compactChildren = infra.filter((c) => spanOf(c, spanW) <= threshold);
  const wide = wideChildren[0];
  if (wideChildren.length !== 1 || !wide || compactChildren.length === 0) return null;
  const mid = Math.floor(compactChildren.length / DOUBLE);
  return {
    wide,
    leftCompact: compactChildren.slice(0, mid),
    rightCompact: compactChildren.slice(mid)
  };
}

function computeBounds(
  nodes: readonly TopologyNode[],
  positions: ReadonlyMap<string, NodePosition>,
  arpSections: readonly ArpSectionLayout[]
): LayoutResult['bounds'] {
  const placedNodes = nodes.filter((n) => positions.has(n.id));
  if (placedNodes.length === 0 && arpSections.length === 0) {
    return {
      minX: -DEFAULT_HALF_SPAN_X - BOUNDS_PAD_X,
      maxX: DEFAULT_HALF_SPAN_X + BOUNDS_PAD_X,
      minY: -BOUNDS_PAD_TOP,
      maxY: DEFAULT_MAX_Y + BOUNDS_PAD_BOTTOM
    };
  }
  const xs = [
    ...placedNodes.flatMap((n) => {
      const p = positions.get(n.id);
      if (!p) return [];
      const halfW = nodeSize(n).w / DOUBLE;
      return [p.x - halfW, p.x + halfW];
    }),
    ...arpSections.flatMap((sec) => [sec.x, sec.x + sec.width])
  ];
  const ys = [
    ...placedNodes.flatMap((n) => {
      const p = positions.get(n.id);
      if (!p) return [];
      const halfH = nodeSize(n).h / DOUBLE;
      const tabPad = hasBottomAnchorTab(n) ? ANCHOR_TAB_PROTRUSION_PX : 0;
      return [p.y - halfH, p.y + halfH + tabPad];
    }),
    ...arpSections.flatMap((sec) => [sec.y, sec.y + ARP_HEADER_H])
  ];
  return {
    minX: Math.min(...xs) - BOUNDS_PAD_X,
    maxX: Math.max(...xs) + BOUNDS_PAD_X,
    minY: Math.min(...ys) - BOUNDS_PAD_TOP,
    maxY: Math.max(...ys) + BOUNDS_PAD_BOTTOM
  };
}

function sortRoots(nodes: readonly TopologyNode[], hasParent: ReadonlySet<string>): TopologyNode[] {
  return nodes.filter((n) => isInfraNode(n) && !hasParent.has(n.id)).sort(compareRootNodes);
}

function placeHostGrid(
  hosts: readonly TopologyNode[],
  hg: HostGridMetrics,
  startX: number,
  startY: number,
  positions: Map<string, NodePosition>
): void {
  const colStride = HOST_RAIL_W + hg.colW + hg.maxEarW + (HOST_GAP_X - HOST_RAIL_W);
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

interface HostSectionsMetrics {
  readonly live: HostGridMetrics;
  readonly inactive: HostGridMetrics;
  readonly inactiveCount: number;
  readonly arpCollapsed: boolean;
  readonly w: number;
  readonly h: number;
  readonly headerOffsetY: number;
  readonly inactiveOffsetY: number;
}

function splitHostGroups(
  hosts: readonly TopologyNode[],
  parentId: string,
  collapsedArpParents: ReadonlySet<string>
): {
  liveHosts: TopologyNode[];
  inactiveHosts: TopologyNode[];
  metrics: HostSectionsMetrics;
} {
  const liveHosts: TopologyNode[] = [];
  const inactiveHosts: TopologyNode[] = [];
  for (const h of hosts) {
    if (isInactiveOrArpHost(h)) inactiveHosts.push(h);
    else liveHosts.push(h);
  }
  const live = computeHostGridMetrics(liveHosts);
  const arpCollapsed = collapsedArpParents.has(parentId);
  const inactive =
    inactiveHosts.length > 0 && !arpCollapsed
      ? computeHostGridMetrics(inactiveHosts)
      : { w: 0, h: 0, cols: 0, colW: 0, maxEarW: 0, rowHs: [] };
  const hasInactive = inactiveHosts.length > 0;
  const headerOffsetY = live.h > 0 ? live.h + ARP_SECTION_GAP_Y : 0;
  const inactiveOffsetY = hasInactive ? headerOffsetY + ARP_HEADER_H + ARP_SECTION_GAP_Y : 0;
  const w = Math.max(live.w, inactive.w, hasInactive ? ARP_HEADER_MIN_W : 0);
  const h = hasInactive
    ? arpCollapsed
      ? headerOffsetY + ARP_HEADER_H
      : inactiveOffsetY + inactive.h
    : live.h;
  return {
    liveHosts,
    inactiveHosts,
    metrics: {
      live,
      inactive,
      inactiveCount: inactiveHosts.length,
      arpCollapsed,
      w,
      h,
      headerOffsetY,
      inactiveOffsetY
    }
  };
}

export function computeLayout(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  expandedParents: ReadonlySet<string>,
  expandAllHosts: boolean,
  collapsedArpParents: ReadonlySet<string> = new Set()
): LayoutResult {
  const positionsMap = new Map<string, NodePosition>();
  const arpSections: ArpSectionLayout[] = [];
  const routers = nodes.filter((n) => n.type === 'router');
  const wans = nodes.filter((n) => n.type === 'wan');
  const graph = partitionTopologyLinks(nodes, links, expandedParents, expandAllHosts);
  const wansByRouter = new Map<string, TopologyNode[]>();
  for (const l of links) {
    const src = graph.nodeById.get(l.source);
    const tgt = graph.nodeById.get(l.target);
    if (src?.type === 'wan' && tgt?.type === 'router') {
      const list = wansByRouter.get(tgt.id) ?? [];
      list.push(src);
      wansByRouter.set(tgt.id, list);
    }
  }
  const lateralWanReserveW = (nodeId: string): number => {
    const rwans = wansByRouter.get(nodeId);
    if (!rwans || rwans.length === 0) return 0;
    return Math.max(...rwans.map((w) => nodeSize(w).w)) + WAN_LATERAL_OFFSET_X;
  };

  const spanW = new Map<string, number>();
  const centerOffsetX = new Map<string, number>();
  const visitedSpan = new Set<string>();
  const canFitBesideSingleInfra = (
    singleInfra: TopologyNode | undefined,
    hgHeight: number
  ): boolean =>
    singleInfra !== undefined &&
    hgHeight > 0 &&
    hgHeight <= nodeSize(singleInfra).h + LEVEL_GAP_Y - HOST_GAP_Y;

  const measureCompactedInfra = (
    compacted: CompactedInfra,
    hgWidth: number
  ): {
    readonly leftBandW: number;
    readonly rightBandW: number;
    readonly rightInfraBandW: number;
    readonly wideLeftFromCenter: number;
    readonly leftHalf: number;
    readonly rightHalf: number;
    readonly infraW: number;
    readonly childrenTotalW: number;
  } => {
    const leftBandW = computeBandWidth(compacted.leftCompact, spanW);
    const rightInfraBandW = computeBandWidth(compacted.rightCompact, spanW);
    const rightBandW =
      rightInfraBandW + (hgWidth > 0 ? (rightInfraBandW > 0 ? SUBTREE_GAP : 0) + hgWidth : 0);
    const wideSpan = spanOf(compacted.wide, spanW);
    const wideLeftFromCenter = centerOffsetX.get(compacted.wide.id) ?? wideSpan / DOUBLE;
    const wideRightFromCenter = wideSpan - wideLeftFromCenter;
    const leftHalf = Math.max(
      wideLeftFromCenter,
      leftBandW > 0 ? leftBandW + SUBTREE_GAP / DOUBLE : 0
    );
    const rightHalf = Math.max(
      wideRightFromCenter,
      rightBandW > 0 ? rightBandW + SUBTREE_GAP / DOUBLE : 0
    );
    const infraW = leftHalf + rightHalf;
    return {
      leftBandW,
      rightBandW,
      rightInfraBandW,
      wideLeftFromCenter,
      leftHalf,
      rightHalf,
      infraW,
      childrenTotalW: infraW
    };
  };

  const measureStandardInfra = (
    infra: readonly TopologyNode[],
    hg: HostSectionsMetrics
  ): {
    readonly singleInfra: TopologyNode | undefined;
    readonly fitsBesideSingleInfra: boolean;
    readonly childrenTotalW: number;
  } => {
    const infraW = computeBandWidth(infra, spanW);
    const singleInfra = infra.length === 1 ? infra[0] : undefined;
    const fitsBesideSingleInfra = canFitBesideSingleInfra(singleInfra, hg.h);
    const childrenTotalW =
      infraW > 0 && hg.w > 0
        ? fitsBesideSingleInfra && singleInfra
          ? infraW / DOUBLE +
            Math.max(infraW / DOUBLE, nodeSize(singleInfra).w / DOUBLE + SUBTREE_GAP + hg.w)
          : infraW + SUBTREE_GAP + hg.w
        : infraW + hg.w;
    return { singleInfra, fitsBesideSingleInfra, childrenTotalW };
  };

  const computeSpan = (node: TopologyNode): number => {
    if (visitedSpan.has(node.id)) return nodeSize(node).w;
    visitedSpan.add(node.id);
    const ownW = nodeSize(node).w;
    const reserveW = lateralWanReserveW(node.id);
    const { infra, hosts } = splitChildren(graph.childrenByParent, graph.linkByTarget, node.id);
    for (const c of infra) computeSpan(c);
    const hg = splitHostGroups(hosts, node.id, collapsedArpParents).metrics;
    const compacted = partitionCompactedInfra(infra, spanW, hg.w > 0);
    if (compacted) {
      const m = measureCompactedInfra(compacted, hg.w);
      const baseSpan = Math.max(ownW, m.childrenTotalW);
      const total = baseSpan + reserveW;
      spanW.set(node.id, total);
      centerOffsetX.set(node.id, reserveW + (baseSpan - m.childrenTotalW) / DOUBLE + m.leftHalf);
      return total;
    }
    const std = measureStandardInfra(infra, hg);
    const baseSpan = Math.max(ownW, std.childrenTotalW);
    const total = baseSpan + reserveW;
    spanW.set(node.id, total);
    centerOffsetX.set(node.id, reserveW + baseSpan / DOUBLE);
    return total;
  };

  // Must only be called after computeSpan has populated spanW for the subtree.
  const subH = new Map<string, number>();
  const visitedHeight = new Set<string>();
  const computeSubtreeHeight = (node: TopologyNode): number => {
    const cached = subH.get(node.id);
    if (cached !== undefined) return cached;
    if (visitedHeight.has(node.id)) return nodeSize(node).h;
    visitedHeight.add(node.id);
    const ownH = nodeSize(node).h;
    const { infra, hosts } = splitChildren(graph.childrenByParent, graph.linkByTarget, node.id);
    const hg = splitHostGroups(hosts, node.id, collapsedArpParents).metrics;
    const compacted = partitionCompactedInfra(infra, spanW, hg.w > 0);
    let totalH = ownH;
    if (compacted) {
      const compactChildren = [...compacted.leftCompact, ...compacted.rightCompact];
      const upperCompactH = Math.max(0, ...compactChildren.map(computeSubtreeHeight), hg.h);
      totalH =
        ownH + LEVEL_GAP_Y + upperCompactH + LEVEL_GAP_Y + computeSubtreeHeight(compacted.wide);
    } else if (infra.length > 0) {
      const maxChildH = Math.max(...infra.map(computeSubtreeHeight));
      totalH = ownH + LEVEL_GAP_Y + Math.max(maxChildH, hg.h);
    } else if (hg.h > 0) {
      totalH = ownH + LEVEL_GAP_Y + hg.h;
    }
    subH.set(node.id, totalH);
    return totalH;
  };

  const placed = new Set<string>();
  const placeHostBand = (
    parentId: string,
    liveHosts: readonly TopologyNode[],
    inactiveHosts: readonly TopologyNode[],
    hg: HostSectionsMetrics,
    hostStartX: number,
    hostTopY: number
  ): void => {
    if (liveHosts.length > 0) {
      placeHostGrid(liveHosts, hg.live, hostStartX, hostTopY, positionsMap);
    }
    if (inactiveHosts.length > 0) {
      arpSections.push({
        parentId,
        x: hostStartX,
        y: hostTopY + hg.headerOffsetY,
        width: hg.w,
        count: inactiveHosts.length,
        collapsed: hg.arpCollapsed
      });
      if (!hg.arpCollapsed) {
        placeHostGrid(
          inactiveHosts,
          hg.inactive,
          hostStartX,
          hostTopY + hg.inactiveOffsetY,
          positionsMap
        );
      }
    }
  };

  const placeSubtree = (node: TopologyNode, leftX: number, topY: number): void => {
    if (placed.has(node.id)) return;
    placed.add(node.id);
    const sz = nodeSize(node);
    const mySpan = spanW.get(node.id) ?? sz.w;
    const { infra, hosts } = splitChildren(graph.childrenByParent, graph.linkByTarget, node.id);
    const {
      liveHosts,
      inactiveHosts,
      metrics: hg
    } = splitHostGroups(hosts, node.id, collapsedArpParents);
    const reserveW = lateralWanReserveW(node.id);
    const baseSpan = mySpan - reserveW;
    const childTopY = topY + sz.h + LEVEL_GAP_Y;
    const compacted = partitionCompactedInfra(infra, spanW, hg.w > 0);

    if (compacted) {
      const m = measureCompactedInfra(compacted, hg.w);
      const childrenStartX = leftX + reserveW + (baseSpan - m.childrenTotalW) / DOUBLE;
      const corridorX = childrenStartX + m.leftHalf;
      positionsMap.set(node.id, { x: corridorX, y: topY + sz.h / DOUBLE });

      let leftCursorX = corridorX - SUBTREE_GAP / DOUBLE - m.leftBandW;
      for (const c of compacted.leftCompact) {
        placeSubtree(c, leftCursorX, childTopY);
        leftCursorX += spanOf(c, spanW) + SUBTREE_GAP;
      }
      let rightCursorX = corridorX + SUBTREE_GAP / DOUBLE;
      for (const c of compacted.rightCompact) {
        placeSubtree(c, rightCursorX, childTopY);
        rightCursorX += spanOf(c, spanW) + SUBTREE_GAP;
      }
      if (hosts.length) {
        const hostStartX =
          corridorX +
          SUBTREE_GAP / DOUBLE +
          m.rightInfraBandW +
          (m.rightInfraBandW > 0 ? SUBTREE_GAP : 0);
        placeHostBand(node.id, liveHosts, inactiveHosts, hg, hostStartX, childTopY);
      }
      const compactChildren = [...compacted.leftCompact, ...compacted.rightCompact];
      const upperCompactH = Math.max(0, ...compactChildren.map(computeSubtreeHeight), hg.h);
      placeSubtree(
        compacted.wide,
        corridorX - m.wideLeftFromCenter,
        childTopY + upperCompactH + LEVEL_GAP_Y
      );
      return;
    }

    const { singleInfra, fitsBesideSingleInfra, childrenTotalW } = measureStandardInfra(infra, hg);
    positionsMap.set(node.id, {
      x: leftX + reserveW + baseSpan / DOUBLE,
      y: topY + sz.h / DOUBLE
    });

    let cursorX = leftX + reserveW + (baseSpan - childrenTotalW) / DOUBLE;
    for (const c of infra) {
      const cw = spanOf(c, spanW);
      placeSubtree(c, cursorX, childTopY);
      cursorX += cw + SUBTREE_GAP;
    }
    if (hosts.length) {
      const hostStartX =
        fitsBesideSingleInfra && singleInfra
          ? (positionsMap.get(singleInfra.id)?.x ?? cursorX) +
            nodeSize(singleInfra).w / DOUBLE +
            SUBTREE_GAP
          : cursorX;
      const minHostTopY = topY + sz.h + TRUNK_OFFSET_Y + PARENT_TRUNK_CLEARANCE_Y;
      const hostTopY =
        fitsBesideSingleInfra && singleInfra
          ? Math.max(minHostTopY, Math.min(childTopY, childTopY + nodeSize(singleInfra).h - hg.h))
          : childTopY;
      placeHostBand(node.id, liveHosts, inactiveHosts, hg, hostStartX, hostTopY);
    }
  };

  const roots = sortRoots(nodes, graph.hasParent);
  for (const r of roots) computeSpan(r);

  const rootTopY = ROOT_TOP_NO_WAN;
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
  placePublicHosts(graph.publicHostsByParent, graph.nodeById, links, positionsMap);

  // Safety net: promote any unplaced infra node from a cyclic subgraph so no island disappears
  for (const n of nodes) {
    if (placed.has(n.id) || positionsMap.has(n.id) || n.type === 'wan') continue;
    if (!isInfraNode(n)) continue;
    const rw = computeSpan(n);
    placeSubtree(n, rx, rootTopY);
    rx += rw + SUBTREE_GAP * DOUBLE;
  }

  return {
    positions: Object.fromEntries(positionsMap),
    hiddenHostCounts: Object.fromEntries(graph.hiddenHostCounts),
    collapsibleHostCounts: Object.fromEntries(graph.collapsibleHostCounts),
    arpSections,
    bounds: computeBounds(nodes, positionsMap, arpSections)
  };
}
