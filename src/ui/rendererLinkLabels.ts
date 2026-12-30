/**
 * SVG link label rendering helpers for Wi-Fi signal pills, backhaul lines, and port pills.
 */
import { shortPortLabel } from '../shared/format.ts';
import { isRouterFallbackLinkLabel } from '../shared/routerFallbackLabels.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { formatSyntheticLinkLabel } from './detailLabels.ts';
import type { NodePosition } from './layout.ts';
import { nodeSize } from './nodeGeometry.ts';
import { drawPill, drawSignalPill, formatRateCompact } from './rendererPills.ts';

const DEFAULT_NODE_W = 132;

const PUB_COLOR = '#38bdf8';
const DOUBLE = 2;
const LABEL_OFFSET_SM = 11;
const LABEL_OFFSET_MD = 12;
const WAN_LABEL_OFFSET = 24;
const BACKHAUL_STEP = 19;
const FONT_SIG = 8.2;
const FONT_SM = 8.6;
const FONT_MD = 8.8;
const FONT_LG = 9.0;
const BACKHAUL_RE = /^(.*?)\s*(-?\d+)\s*dBm$/i;

export function isWirelessBand(band: TopologyLink['band']): boolean {
  return band === '2.4G' || band === '5G' || band === '6G';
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
  if (band) parts.push(formatSyntheticLinkLabel(band));
  if (
    tgtNode.tx_rate_mbps !== null &&
    tgtNode.tx_rate_mbps !== undefined &&
    tgtNode.tx_rate_mbps > 0
  ) {
    parts.push(`${Math.round(tgtNode.tx_rate_mbps)}M`);
  }
  const rssi = link.rssi ?? tgtNode.rssi;
  const textColor =
    stroke === '#3b82f6'
      ? '#bfdbfe'
      : stroke === '#14b8a6'
        ? '#ccfbf1'
        : stroke === '#f59e0b'
          ? '#fef3c7'
          : stroke === '#52525b'
            ? '#cbd5e1'
            : '#dcfce7';
  if (band !== 'wired' && rssi !== null && rssi !== undefined && Number(rssi) !== 0) {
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
  const txt = parts.join(' ') || (link.label ? formatSyntheticLinkLabel(link.label) : '');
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

export function computeWanLabelPosition(
  a: NodePosition,
  b: NodePosition,
  srcW: number,
  srcH: number,
  tgtW: number,
  lateralWan: boolean
): { x: number; y: number } {
  if (lateralWan) {
    return {
      x: (a.x + srcW / DOUBLE + b.x - tgtW / DOUBLE) / DOUBLE,
      y: a.y
    };
  }
  return { x: a.x, y: a.y + srcH / DOUBLE + WAN_LABEL_OFFSET };
}

function drawPortRatePill(
  labelLayer: SVGGElement,
  b: NodePosition,
  tgtH: number,
  offsetY: number,
  link: TopologyLink,
  stroke: string,
  fontSize: number,
  tooltipText?: string,
  showQualityBadge = true
): void {
  const txt = [
    link.label ? formatSyntheticLinkLabel(shortPortLabel(link.label)) : '',
    formatRateCompact(link.rx_mbps, link.tx_mbps)
  ]
    .filter(Boolean)
    .join(' · ');
  if (txt) {
    drawPill(labelLayer, b.x, b.y - tgtH / DOUBLE - offsetY, txt, stroke, '#e4e4e7', fontSize, {
      ...(showQualityBadge && link.quality?.quality ? { quality: link.quality.quality } : {}),
      ...(tooltipText ? { tooltipText } : {})
    });
  }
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

function isRouterAccessPortLink(srcType: string | undefined, link: TopologyLink): boolean {
  return srcType === 'router' && Boolean(link.label) && !isRouterFallbackLinkLabel(link.label);
}

function drawWanRatePill(
  labelLayer: SVGGElement,
  a: NodePosition,
  b: NodePosition,
  srcH: number,
  link: TopologyLink,
  srcNode: TopologyNode | undefined,
  tgtNode: TopologyNode | undefined,
  stroke: string,
  tooltipText?: string
): void {
  const hasRate =
    (link.rx_mbps !== null && link.rx_mbps !== undefined) ||
    (link.tx_mbps !== null && link.tx_mbps !== undefined);
  const rate = hasRate ? `${link.rx_mbps ?? 0} / ${link.tx_mbps ?? 0} Mbps` : '';
  const srcW = srcNode ? nodeSize(srcNode).w : DEFAULT_NODE_W;
  const tgtW = tgtNode ? nodeSize(tgtNode).w : DEFAULT_NODE_W;
  const pos = computeWanLabelPosition(a, b, srcW, srcH, tgtW, a.lateralWan === true);
  drawPill(labelLayer, pos.x, pos.y, [link.label ?? '', rate], stroke, '#e4e4e7', FONT_LG, {
    ...(link.quality?.quality ? { quality: link.quality.quality } : {}),
    ...(tooltipText ? { tooltipText } : {})
  });
}

function isWifiClientTarget(
  link: TopologyLink,
  tgtNode: TopologyNode | undefined
): tgtNode is Extract<TopologyNode, { readonly type: 'wifi_client' | 'host' }> {
  if (!tgtNode) return false;
  if (tgtNode.type === 'wifi_client') return true;
  return tgtNode.type === 'host' && (isWirelessBand(link.band) || link.rssi !== undefined);
}

export function drawLinkLabel(
  labelLayer: SVGGElement,
  a: NodePosition,
  b: NodePosition,
  srcH: number,
  tgtH: number,
  link: TopologyLink,
  srcNode: TopologyNode | undefined,
  tgtNode: TopologyNode | undefined,
  stroke: string,
  isPublicLink: boolean,
  tooltipText?: string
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
    return;
  }
  if (link.band === 'backhaul' && link.label) {
    drawBackhaulLabels(labelLayer, b, tgtH, link.label);
    return;
  }
  if (srcType === 'wan') {
    drawWanRatePill(labelLayer, a, b, srcH, link, srcNode, tgtNode, stroke, tooltipText);
    return;
  }
  if (tgtType === 'switch' || tgtType === 'router') {
    drawPortRatePill(labelLayer, b, tgtH, LABEL_OFFSET_MD, link, stroke, FONT_LG, tooltipText);
    return;
  }
  if (srcType === 'router' && (tgtType === 'ap' || tgtType === 'nvr') && link.label) {
    drawPortRatePill(
      labelLayer,
      b,
      tgtH,
      LABEL_OFFSET_SM,
      link,
      '#22c55e',
      FONT_LG,
      tooltipText,
      false
    );
    return;
  }
  if (tgtNode && isWifiClientTarget(link, tgtNode)) {
    drawWifiClientLabel(labelLayer, b, tgtH, link, tgtNode, stroke);
    return;
  }
  if (
    (srcType === 'switch' || isRouterAccessPortLink(srcType, link)) &&
    (tgtType === 'host' || tgtType === 'hub' || tgtType === 'nvr' || tgtType === 'ap')
  ) {
    const pill = resolveSwitchChildPill(link, tgtNode);
    drawPortRatePill(
      labelLayer,
      b,
      tgtH,
      LABEL_OFFSET_SM,
      pill.link,
      pill.color,
      FONT_MD,
      tooltipText,
      false
    );
  }
}
