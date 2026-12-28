/**
 * Orthogonal SVG link path builders for shared-trunk bus and ARP section routing.
 */
import type { TopologyNode } from '../shared/types.ts';
import { TRUNK_OFFSET_Y, type NodePosition } from './layout.ts';
import { nodeSize } from './nodeGeometry.ts';

const DEFAULT_NODE_W = 132;
const DEFAULT_NODE_H = 46;
const ARP_SUBBUS_OFFSET_Y = 8;
const CORNER_R = 8;
const SNAP_PX = 4;
const LATERAL_MID_OFFSET = 44;
const DOUBLE = 2;

export interface ArpHeaderAnchor {
  readonly x: number;
  readonly bottomY: number;
}

function buildLateralElbowPath(
  xStart: number,
  yStart: number,
  xEnd: number,
  yEnd: number,
  midX: number
): string {
  const dy = Math.abs(yEnd - yStart);
  if (dy < SNAP_PX) return `M ${xStart},${yStart} H ${xEnd}`;
  const r = Math.min(CORNER_R, dy / DOUBLE, Math.abs(midX - xStart) / DOUBLE);
  const dirY = yEnd > yStart ? 1 : -1;
  return `M ${xStart},${yStart} H ${midX - r} Q ${midX},${yStart} ${midX},${yStart + dirY * r} V ${yEnd - dirY * r} Q ${midX},${yEnd} ${midX + r},${yEnd} H ${xEnd}`;
}

export function buildLinkPath(
  a: NodePosition,
  b: NodePosition,
  srcNode: TopologyNode | undefined,
  tgtNode: TopologyNode | undefined,
  isPublicLink: boolean,
  arpHeaderAnchor?: ArpHeaderAnchor
): { pathD: string; srcH: number; tgtH: number } {
  const srcW = srcNode ? nodeSize(srcNode).w : DEFAULT_NODE_W;
  const srcH = srcNode ? nodeSize(srcNode).h : DEFAULT_NODE_H;
  const tgtW = tgtNode ? nodeSize(tgtNode).w : DEFAULT_NODE_W;
  const tgtH = tgtNode ? nodeSize(tgtNode).h : DEFAULT_NODE_H;
  const sx = a.x;
  const sy = a.y + srcH / DOUBLE;
  const tx = b.x;
  const ty = b.y - tgtH / DOUBLE;
  const tgtType = tgtNode?.type;

  if (arpHeaderAnchor && b.railX !== undefined) {
    const startX = arpHeaderAnchor.x;
    const startY = arpHeaderAnchor.bottomY;
    const subBusY = startY + ARP_SUBBUS_OFFSET_Y;
    const cardLeftX = b.x - tgtW / DOUBLE;
    const dx = Math.abs(b.railX - startX);
    if (dx < SNAP_PX) {
      return {
        pathD: `M ${startX},${startY} V ${b.y - CORNER_R} Q ${startX},${b.y} ${startX + CORNER_R},${b.y} H ${cardLeftX}`,
        srcH,
        tgtH
      };
    }
    const r = Math.min(CORNER_R, dx / DOUBLE);
    return {
      pathD: `M ${startX},${startY} V ${subBusY - r} Q ${startX},${subBusY} ${startX + r},${subBusY} H ${b.railX - r} Q ${b.railX},${subBusY} ${b.railX},${subBusY + r} V ${b.y - CORNER_R} Q ${b.railX},${b.y} ${b.railX + CORNER_R},${b.y} H ${cardLeftX}`,
      srcH,
      tgtH
    };
  }

  if (isPublicLink && b.lateralPublic) {
    const rxStart = a.x + srcW / DOUBLE;
    const lxEnd = b.x - tgtW / DOUBLE;
    const midX = rxStart + LATERAL_MID_OFFSET;
    return { pathD: buildLateralElbowPath(rxStart, a.y, lxEnd, b.y, midX), srcH, tgtH };
  }

  if (
    (tgtType === 'host' || tgtType === 'camera' || tgtType === 'wifi_client') &&
    b.railX !== undefined
  ) {
    const busY = sy + TRUNK_OFFSET_Y;
    const cardLeftX = b.x - tgtW / DOUBLE;
    const dxBus = Math.abs(b.railX - sx);
    const dirH = b.railX >= sx ? 1 : -1;
    if (dxBus < SNAP_PX) {
      return {
        pathD: `M ${sx},${sy} V ${b.y - CORNER_R} Q ${sx},${b.y} ${sx + CORNER_R},${b.y} H ${cardLeftX}`,
        srcH,
        tgtH
      };
    }
    const rBus = Math.min(CORNER_R, dxBus / DOUBLE);
    return {
      pathD: `M ${sx},${sy} V ${busY - rBus} Q ${sx},${busY} ${sx + dirH * rBus},${busY} H ${b.railX - dirH * rBus} Q ${b.railX},${busY} ${b.railX},${busY + rBus} V ${b.y - CORNER_R} Q ${b.railX},${b.y} ${b.railX + CORNER_R},${b.y} H ${cardLeftX}`,
      srcH,
      tgtH
    };
  }

  if (srcNode?.type === 'wan' && a.lateralWan) {
    const lxStart = a.x + srcW / DOUBLE;
    const rxEnd = b.x - tgtW / DOUBLE;
    const gap = rxEnd - lxStart;
    const midX = gap > LATERAL_MID_OFFSET ? lxStart + LATERAL_MID_OFFSET : lxStart + gap / DOUBLE;
    return { pathD: buildLateralElbowPath(lxStart, a.y, rxEnd, b.y, midX), srcH, tgtH };
  }

  if (Math.abs(sx - tx) < SNAP_PX || sy >= ty) {
    return { pathD: `M ${a.x},${a.y} L ${b.x},${b.y}`, srcH, tgtH };
  }

  const midY = sy + TRUNK_OFFSET_Y;
  const r = Math.min(
    CORNER_R,
    Math.abs(tx - sx) / DOUBLE,
    Math.abs(midY - sy) / DOUBLE,
    Math.abs(ty - midY) / DOUBLE
  );
  const dir = tx > sx ? 1 : -1;
  return {
    pathD: `M ${sx},${sy} V ${midY - r} Q ${sx},${midY} ${sx + dir * r},${midY} H ${tx - dir * r} Q ${tx},${midY} ${tx},${midY + r} V ${ty}`,
    srcH,
    tgtH
  };
}
