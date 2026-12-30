/**
 * SVG link path routing and label rendering coordinator for the topology canvas.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { formatPortQualityTooltip } from './detailLabels.ts';
import type { NodePosition } from './layout.ts';
import { nodeColor } from './nodeColors.ts';
import { drawLinkLabel, isWirelessBand } from './rendererLinkLabels.ts';
import { buildLinkPath, type ArpHeaderAnchor } from './rendererLinkPaths.ts';
import { svgEl, type SvgAttrKey } from './svgDom.ts';

export { buildLinkPath };

const PUB_COLOR = '#38bdf8';
const BACKHAUL_STROKE_W = 3;
const ARP_STROKE_W = 1.2;
const STD_STROKE_W = 1.8;
const ARP_OPACITY = 0.55;
const STD_OPACITY = 0.85;

function isUplinkSeverityLink(
  srcNode: TopologyNode | undefined,
  tgtNode: TopologyNode | undefined
): boolean {
  return srcNode?.type === 'wan' || tgtNode?.type === 'router' || tgtNode?.type === 'switch';
}

function resolveLinkStroke(
  link: TopologyLink,
  srcNode?: TopologyNode,
  tgtNode?: TopologyNode
): string {
  if (link.anchored === true && tgtNode) return nodeColor(tgtNode);
  if (link.status === 'down') return '#52525b';
  if (link.status === 'stale') return '#f59e0b';
  if (link.band === '5G') return '#3b82f6';
  if (link.band === '2.4G') return '#14b8a6';
  if (link.band === 'backhaul') return '#a855f7';
  const showSeverity = isUplinkSeverityLink(srcNode, tgtNode);
  if (showSeverity && link.status === 'up' && link.quality?.quality === 'crit') return '#ef4444';
  if (showSeverity && link.status === 'up' && link.quality?.quality === 'warn') return '#f59e0b';
  if (link.status === 'up') return '#22c55e';
  return '#52525b';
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
  const stroke = resolveLinkStroke(link, srcNode, tgtNode);
  const isWireless = isWirelessBand(link.band) || link.band === 'backhaul';
  const isPublicLink = tgtNode?.zone === 'public';
  const isOfflineRetainedQuiet =
    tgtNode?.source === 'offline_retained' && tgtNode.alert_mode !== 'critical';
  const isArpOrRetained =
    !link.anchored && (link.status === 'arp' || isOfflineRetainedQuiet) && !isPublicLink;
  const isDownLink = link.status === 'down' && !isPublicLink;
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
    stroke: isPublicLink ? PUB_COLOR : isArpOrRetained ? '#64748b' : stroke,
    'stroke-width':
      link.band === 'backhaul' && !isArpOrRetained && !isDownLink
        ? BACKHAUL_STROKE_W
        : isArpOrRetained
          ? ARP_STROKE_W
          : STD_STROKE_W,
    'stroke-opacity': isArpOrRetained ? ARP_OPACITY : STD_OPACITY
  };
  const tooltipText = formatPortQualityTooltip(link.quality, link.speed_mbps);
  if (tooltipText) attrs.title = tooltipText;
  if (link.anchored === true) attrs['stroke-dasharray'] = '4,3';
  else if (isArpOrRetained) attrs['stroke-dasharray'] = '2,3';
  else if (isDownLink) attrs['stroke-dasharray'] = '5,4';
  else if (isWireless || isPublicLink) attrs['stroke-dasharray'] = '6,4';
  else if (
    isUplinkSeverityLink(srcNode, tgtNode) &&
    link.status === 'up' &&
    link.quality?.quality === 'crit'
  ) {
    attrs['stroke-dasharray'] = '6,4';
  }
  linkLayer.appendChild(svgEl('path', attrs));

  drawLinkLabel(
    labelLayer,
    a,
    b,
    srcH,
    tgtH,
    link,
    srcNode,
    tgtNode,
    stroke,
    isPublicLink,
    tooltipText
  );
}
