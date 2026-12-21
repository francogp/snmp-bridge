/**
 * SVG topology renderer using orthogonal shared-trunk bus routing and textContent-only escaping.
 */
import type {
  CollectorsMap,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import { buildNodeFields } from './detailFields.ts';
import { computeLayout } from './layout.ts';
import { renderTopologyNode, type NodeCardCallbacks } from './rendererCards.ts';
import { renderTopologyLink } from './rendererLinks.ts';
import { hEl, svgEl } from './svgDom.ts';

const TOOLTIP_OFFSET = 12;
const TOOLTIP_PAD = 8;
const TOOLTIP_MAX_W = 290;
const TOOLTIP_MAX_H = 210;

function collectStatusItems(
  collectors: CollectorsMap
): Array<{ label: string; status: 'up' | 'stale' | 'down'; age?: number | null }> {
  const items: Array<{ label: string; status: 'up' | 'stale' | 'down'; age?: number | null }> = [];
  const { router: rInfo, switch: sInfo, wifi, nvr } = collectors;
  if (rInfo) {
    const label =
      rInfo.total_count && rInfo.total_count > 1
        ? `Routers ${rInfo.online_count ?? 0}/${rInfo.total_count}`
        : 'Router';
    items.push({ label, status: rInfo.online ? 'up' : 'down', age: rInfo.age_seconds });
  }
  if (sInfo) {
    const label =
      sInfo.total_count && sInfo.total_count > 1
        ? `Switches ${sInfo.online_count ?? 0}/${sInfo.total_count}`
        : 'Switch';
    items.push({ label, status: sInfo.online ? 'up' : 'down', age: sInfo.age_seconds });
  }
  if (wifi) {
    items.push({
      label: 'Wi-Fi',
      status: wifi.online ? (wifi.stale ? 'stale' : 'up') : 'down',
      age: wifi.age_seconds
    });
  }
  if (nvr) {
    items.push({
      label: 'NVR',
      status: nvr.online ? (nvr.stale ? 'stale' : 'up') : 'down',
      age: nvr.age_seconds
    });
  }
  return items;
}

export function renderStatusBar(container: HTMLElement, collectors?: CollectorsMap): void {
  container.textContent = '';
  if (!collectors) return;
  for (const item of collectStatusItems(collectors)) {
    const wrap = hEl('span');
    wrap.appendChild(hEl('span', `sb-dot sb-${item.status}`));
    const ageTxt = item.age !== null && item.age !== undefined ? ` (${item.age}s)` : '';
    wrap.appendChild(document.createTextNode(`${item.label}${ageTxt}`));
    container.appendChild(wrap);
  }
}

export interface RenderCallbacks extends NodeCardCallbacks {
  readonly onFitBounds: (bounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }) => void;
}

export function showTooltip(
  tooltip: HTMLElement,
  hostContainer: HTMLElement,
  event: MouseEvent,
  node: TopologyNode,
  linkInfo?: TopologyLink
): void {
  tooltip.textContent = '';
  for (const f of buildNodeFields(node, linkInfo).filter((fld) => fld.critical)) {
    const line = hEl('div');
    line.appendChild(hEl('strong', '', `${f.k}: `));
    line.appendChild(document.createTextNode(f.v));
    tooltip.appendChild(line);
  }
  const rect = hostContainer.getBoundingClientRect();
  const relX = event.clientX - rect.left + TOOLTIP_OFFSET;
  const relY = event.clientY - rect.top + TOOLTIP_OFFSET;
  tooltip.style.display = 'block';
  tooltip.style.left = `${Math.max(TOOLTIP_PAD, Math.min(rect.width - TOOLTIP_MAX_W, relX))}px`;
  tooltip.style.top = `${Math.max(TOOLTIP_PAD, Math.min(rect.height - TOOLTIP_MAX_H, relY))}px`;
}

export function renderTopologySvg(
  svg: SVGSVGElement,
  data: TopologyPayload,
  cb: RenderCallbacks
): { nodeById: Map<string, TopologyNode>; incomingLink: Map<string, TopologyLink> } {
  svg.textContent = '';
  const nodes = data.nodes ?? [];
  const links = data.links ?? [];
  const { positions, hiddenHostCounts, bounds } = computeLayout(
    nodes,
    links,
    cb.expandedParents,
    cb.expandAllHosts
  );
  cb.onFitBounds(bounds);

  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const incomingLink = new Map<string, TopologyLink>(links.map((l) => [l.target, l]));
  const positionsMap = new Map(Object.entries(positions));
  const hiddenMap = new Map(Object.entries(hiddenHostCounts));

  const linkLayer = svgEl('g');
  const labelLayer = svgEl('g');
  const nodeLayer = svgEl('g');
  svg.appendChild(linkLayer);
  svg.appendChild(labelLayer);
  svg.appendChild(nodeLayer);

  for (const l of links) {
    const a = positionsMap.get(l.source);
    const b = positionsMap.get(l.target);
    if (a && b) {
      renderTopologyLink(
        linkLayer,
        labelLayer,
        l,
        a,
        b,
        nodeById.get(l.source),
        nodeById.get(l.target)
      );
    }
  }
  for (const n of nodes) {
    const p = positionsMap.get(n.id);
    if (p) {
      renderTopologyNode(nodeLayer, n, p, incomingLink.get(n.id), hiddenMap.get(n.id) ?? 0, cb);
    }
  }
  return { nodeById, incomingLink };
}
