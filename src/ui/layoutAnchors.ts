/**
 * Anchor placement helpers for WAN uplinks and external/public hosts relative to parent routers.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { NodePosition } from './layout.ts';
import { compareStableNodeIdentity } from './layoutSort.ts';
import { nodeSize } from './nodeGeometry.ts';

const DOUBLE = 2;
export const WAN_LATERAL_OFFSET_X = 156;
const WAN_LATERAL_GAP_Y = 30;
const PUB_OFFSET_X = 76;
const PUB_GAP_Y = 30;
const PUB_MIN_W = 156;
const PUB_MAX_PER_COL = 2;
const HOST_GAP_X = 36;

export function placeWanNodes(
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
    if (!rid) continue;
    const list = wansByRouter.get(rid) ?? [];
    list.push(w);
    wansByRouter.set(rid, list);
  }
  for (const [rid, wlist] of wansByRouter) {
    const rp = positions.get(rid);
    const routerNode = nodeById.get(rid);
    if (!rp || !routerNode) continue;
    const sortedWans = [...wlist].sort(compareStableNodeIdentity);
    const rSize = nodeSize(routerNode);
    const rightEdge = rp.x - rSize.w / DOUBLE - WAN_LATERAL_OFFSET_X;
    let cursorTopY = rp.y - rSize.h / DOUBLE;
    for (const w of sortedWans) {
      const ws = nodeSize(w);
      positions.set(w.id, {
        x: rightEdge - ws.w / DOUBLE,
        y: cursorTopY + ws.h / DOUBLE,
        lateralWan: true
      });
      cursorTopY += ws.h + WAN_LATERAL_GAP_Y;
    }
  }
}

export function placePublicHosts(
  publicHostsByParent: ReadonlyMap<string, TopologyNode[]>,
  nodeById: ReadonlyMap<string, TopologyNode>,
  links: readonly TopologyLink[],
  positions: Map<string, NodePosition>
): void {
  const wanRightByRouter = new Map<string, number>();
  for (const l of links) {
    const src = nodeById.get(l.source);
    const tgt = nodeById.get(l.target);
    const wp = positions.get(l.source);
    if (!src || !tgt || !wp || src.type !== 'wan' || tgt.type !== 'router') continue;
    const rightX = wp.x + nodeSize(src).w / DOUBLE;
    const prev = wanRightByRouter.get(tgt.id) ?? Number.NEGATIVE_INFINITY;
    if (rightX > prev) wanRightByRouter.set(tgt.id, rightX);
  }

  for (const [pid, pubList] of publicHostsByParent) {
    const pp = positions.get(pid);
    const parentNode = nodeById.get(pid);
    if (!pp || !parentNode || !pubList.length) continue;
    const sortedPub = [...pubList].sort(compareStableNodeIdentity);
    const pSize = nodeSize(parentNode);
    const topY = pp.y - pSize.h / DOUBLE;
    // Clear BOTH the parent router right edge AND the rightmost WAN node edge dynamically
    const routerRightX = pp.x + pSize.w / DOUBLE;
    const wanRightX = wanRightByRouter.get(pid) ?? Number.NEGATIVE_INFINITY;
    let colStartX = Math.max(routerRightX, wanRightX) + PUB_OFFSET_X;

    for (let i = 0; i < sortedPub.length; i += PUB_MAX_PER_COL) {
      const col = sortedPub.slice(i, i + PUB_MAX_PER_COL);
      const colW = Math.max(...col.map((h) => nodeSize(h).w), PUB_MIN_W);
      const px = colStartX + colW / DOUBLE;
      let cursorTopY = topY;
      // Grow downwards from router top edge so public host links stay strictly below WAN pills
      for (const h of col) {
        const hh = nodeSize(h).h;
        positions.set(h.id, { x: px, y: cursorTopY + hh / DOUBLE, lateralPublic: true });
        cursorTopY += hh + PUB_GAP_Y;
      }
      colStartX += colW + HOST_GAP_X;
    }
  }
}
