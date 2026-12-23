/**
 * SVG link path routing and label rendering helpers for the topology canvas.
 */
import { shortPortLabel } from '../shared/format.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { ARP_SECTION_GAP_Y, TRUNK_OFFSET_Y, type NodePosition } from './layout.ts';
import { nodeSize } from './nodeGeometry.ts';
import { drawPill, drawSignalPill, formatRateCompact } from './rendererPills.ts';
import { svgEl, type SvgAttrKey } from './svgDom.ts';

const PUB_COLOR = '#38bdf8';
const DEFAULT_NODE_W = 132;
const DEFAULT_NODE_H = 46;
const CORNER_R = 8;
const SNAP_PX = 4;
const LATERAL_MID_OFFSET = 44;
const DOUBLE = 2;
const BACKHAUL_STROKE_W = 3;
const ARP_STROKE_W = 1.2;
const STD_STROKE_W = 1.8;
const ARP_OPACITY = 0.55;
const STD_OPACITY = 0.85;
const LABEL_OFFSET_SM = 11;
const LABEL_OFFSET_MD = 12;
const WAN_LABEL_OFFSET = 24;
const BACKHAUL_STEP = 19;
const FONT_SIG = 8.2;
const FONT_SM = 8.6;
const FONT_MD = 8.8;
const FONT_LG = 9.0;
const BACKHAUL_RE = /^(.*?)\s*(-?\d+)\s*dBm$/i;

function resolveLinkStroke(link: TopologyLink): string {
  if (link.band === '5G') return '#3b82f6';
  if (link.band === '2.4G') return '#f59e0b';
  if (link.band === 'backhaul') return '#a855f7';
  if (link.status === 'up') return '#22c55e';
  if (link.status === 'stale') return '#f59e0b';
  return '#52525b';
}

export interface ArpHeaderAnchor {
  readonly x: number;
  readonly bottomY: number;
}

function isWirelessBand(band: TopologyLink['band']): boolean {
  return band === '2.4G' || band === '5G' || band === '6G';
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
    const subBusY = startY + ARP_SECTION_GAP_Y / DOUBLE;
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
    const r = Math.min(CORNER_R, Math.abs(b.y - a.y) / DOUBLE, Math.abs(midX - rxStart) / DOUBLE);
    const dirY = b.y > a.y ? 1 : -1;
    const pathD =
      Math.abs(b.y - a.y) < SNAP_PX
        ? `M ${rxStart},${a.y} H ${lxEnd}`
        : `M ${rxStart},${a.y} H ${midX - r} Q ${midX},${a.y} ${midX},${a.y + dirY * r} V ${b.y - dirY * r} Q ${midX},${b.y} ${midX + r},${b.y} H ${lxEnd}`;
    return { pathD, srcH, tgtH };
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

function drawWifiClientLabel(
  labelLayer: SVGGElement,
  b: NodePosition,
  tgtH: number,
  link: TopologyLink,
  tgtNode: Extract<TopologyNode, { type: 'wifi_client' | 'host' }>,
  stroke: string
): void {
  const parts: string[] = [];
  const band =
    link.band && link.band !== 'unknown'
      ? link.band
      : tgtNode.band && tgtNode.band !== 'unknown'
        ? tgtNode.band
        : null;
  if (band) parts.push(band);
  if (
    tgtNode.tx_rate_mbps !== null &&
    tgtNode.tx_rate_mbps !== undefined &&
    tgtNode.tx_rate_mbps > 0
  ) {
    parts.push(`${Math.round(tgtNode.tx_rate_mbps)}M`);
  }
  const rssi = link.rssi ?? tgtNode.rssi;
  const textColor = stroke === '#3b82f6' ? '#bfdbfe' : stroke === '#f59e0b' ? '#fef3c7' : '#dcfce7';
  if (rssi !== null && rssi !== undefined) {
    drawSignalPill(
      labelLayer,
      b.x,
      b.y - tgtH / DOUBLE - LABEL_OFFSET_SM,
      parts.join(' '),
      Number(rssi),
      stroke,
      textColor,
      FONT_SIG
    );
    return;
  }
  const txt = parts.join(' ') || link.label || '';
  if (txt)
    drawPill(
      labelLayer,
      b.x,
      b.y - tgtH / DOUBLE - LABEL_OFFSET_SM,
      txt,
      stroke,
      textColor,
      FONT_SM
    );
}

function drawBackhaulLabels(
  labelLayer: SVGGElement,
  b: NodePosition,
  tgtH: number,
  label: string
): void {
  const lines = label.split(' / ');
  lines.forEach((ln, idx) => {
    const offset = (lines.length - 1 - idx) * BACKHAUL_STEP + LABEL_OFFSET_MD;
    const m = BACKHAUL_RE.exec(ln);
    if (m?.[1] !== undefined && m[2] !== undefined) {
      drawSignalPill(
        labelLayer,
        b.x,
        b.y - tgtH / DOUBLE - offset,
        m[1].trim(),
        Number(m[2]),
        '#a855f7',
        '#e9d5ff',
        FONT_SIG
      );
    } else {
      drawPill(labelLayer, b.x, b.y - tgtH / DOUBLE - offset, ln, '#a855f7', '#e9d5ff', FONT_SM);
    }
  });
}

function drawPortRatePill(
  labelLayer: SVGGElement,
  b: NodePosition,
  tgtH: number,
  offsetY: number,
  link: TopologyLink,
  stroke: string,
  fontSize: number
): void {
  const txt = [shortPortLabel(link.label), formatRateCompact(link.rx_mbps, link.tx_mbps)]
    .filter(Boolean)
    .join(' · ');
  if (txt)
    drawPill(labelLayer, b.x, b.y - tgtH / DOUBLE - offsetY, txt, stroke, '#e4e4e7', fontSize);
}

function resolveSwitchChildPill(
  link: TopologyLink,
  tgtNode: TopologyNode | undefined
): { readonly link: TopologyLink; readonly color: string } {
  const hvPorts = tgtNode?.is_hypervisor ? tgtNode.uplink_ports : undefined;
  const hvLabel = hvPorts && hvPorts.length > 1 ? hvPorts.join(' · ') : link.label;
  return {
    link: hvLabel ? { ...link, label: hvLabel } : link,
    color: tgtNode?.is_hypervisor ? '#06b6d4' : '#7c3aed'
  };
}

const ROUTER_FALLBACK_LABELS = new Set(['Caché ARP', 'SNMPv3', 'WAN / SNMPv3', 'Pública / DMZ']);

function isRouterAccessPortLink(srcType: string | undefined, link: TopologyLink): boolean {
  return (
    srcType === 'router' && Boolean(link.label) && !ROUTER_FALLBACK_LABELS.has(link.label ?? '')
  );
}

function drawLinkLabel(
  labelLayer: SVGGElement,
  a: NodePosition,
  b: NodePosition,
  srcH: number,
  tgtH: number,
  link: TopologyLink,
  srcNode: TopologyNode | undefined,
  tgtNode: TopologyNode | undefined,
  stroke: string,
  isPublicLink: boolean
): void {
  const srcType = srcNode?.type;
  const tgtType = tgtNode?.type;
  if (isPublicLink && b.lateralPublic && link.label) {
    drawPill(
      labelLayer,
      b.x,
      b.y - tgtH / DOUBLE - LABEL_OFFSET_SM,
      link.label,
      PUB_COLOR,
      '#e0f2fe',
      FONT_SM
    );
  } else if (link.band === 'backhaul' && link.label) {
    drawBackhaulLabels(labelLayer, b, tgtH, link.label);
  } else if (srcType === 'wan') {
    const rate =
      (link.rx_mbps !== null && link.rx_mbps !== undefined) ||
      (link.tx_mbps !== null && link.tx_mbps !== undefined)
        ? `${link.rx_mbps ?? 0} / ${link.tx_mbps ?? 0} Mbps`
        : '';
    drawPill(
      labelLayer,
      a.x,
      a.y + srcH / DOUBLE + WAN_LABEL_OFFSET,
      [link.label ?? '', rate],
      stroke,
      '#e4e4e7',
      FONT_LG
    );
  } else if (tgtType === 'switch' || tgtType === 'router') {
    drawPortRatePill(labelLayer, b, tgtH, LABEL_OFFSET_MD, link, stroke, FONT_LG);
  } else if (srcType === 'router' && (tgtType === 'ap' || tgtType === 'nvr')) {
    if (link.label) {
      drawPortRatePill(labelLayer, b, tgtH, LABEL_OFFSET_SM, link, '#22c55e', FONT_LG);
    }
  } else if (
    tgtNode &&
    (tgtType === 'wifi_client' ||
      (tgtType === 'host' && (isWirelessBand(link.band) || link.rssi !== undefined)))
  ) {
    drawWifiClientLabel(labelLayer, b, tgtH, link, tgtNode, stroke);
  } else if (
    (srcType === 'switch' || isRouterAccessPortLink(srcType, link)) &&
    (tgtType === 'host' || tgtType === 'hub' || tgtType === 'nvr' || tgtType === 'ap')
  ) {
    const pill = resolveSwitchChildPill(link, tgtNode);
    drawPortRatePill(labelLayer, b, tgtH, LABEL_OFFSET_SM, pill.link, pill.color, FONT_MD);
  }
}

export function renderTopologyLink(
  linkLayer: SVGGElement,
  labelLayer: SVGGElement,
  link: TopologyLink,
  a: NodePosition,
  b: NodePosition,
  srcNode: TopologyNode | undefined,
  tgtNode: TopologyNode | undefined,
  arpHeaderAnchor?: ArpHeaderAnchor
): void {
  const stroke = resolveLinkStroke(link);
  const isWireless = isWirelessBand(link.band) || link.band === 'backhaul';
  const isPublicLink = tgtNode?.zone === 'public';
  const isArpFallback = link.status === 'arp' && !isPublicLink;
  const { pathD, srcH, tgtH } = buildLinkPath(
    a,
    b,
    srcNode,
    tgtNode,
    isPublicLink,
    arpHeaderAnchor
  );

  const attrs: Record<SvgAttrKey, string | number> = {
    d: pathD,
    fill: 'none',
    stroke: isPublicLink ? PUB_COLOR : isArpFallback ? '#64748b' : stroke,
    'stroke-width':
      link.band === 'backhaul' ? BACKHAUL_STROKE_W : isArpFallback ? ARP_STROKE_W : STD_STROKE_W,
    'stroke-opacity': isArpFallback ? ARP_OPACITY : STD_OPACITY
  };
  if (isWireless || isPublicLink) attrs['stroke-dasharray'] = '6,4';
  else if (isArpFallback) attrs['stroke-dasharray'] = '2,3';
  linkLayer.appendChild(svgEl('path', attrs));

  drawLinkLabel(labelLayer, a, b, srcH, tgtH, link, srcNode, tgtNode, stroke, isPublicLink);
}
