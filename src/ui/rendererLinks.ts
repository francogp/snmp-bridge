/**
 * SVG link path routing and label rendering coordinator for the topology canvas.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { NodePosition } from './layout.ts';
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

function resolveLinkStroke(link: TopologyLink): string {
  if (link.band === '5G') return '#3b82f6';
  if (link.band === '2.4G') return '#f59e0b';
  if (link.band === 'backhaul') return '#a855f7';
  if (link.status === 'up') return '#22c55e';
  if (link.status === 'stale') return '#f59e0b';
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
