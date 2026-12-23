/**
 * SVG topology renderer using orthogonal shared-trunk bus routing and textContent-only escaping.
 */
import type {
  CollectorsMap,
  HistoryPayload,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import { buildNodeFields } from './detailFields.ts';
import { renderNodeHistorySparklines } from './historyView.ts';
import { computeLayout, type NodePosition } from './layout.ts';
import { getNodeAlerts, type NodeAlert } from './nodeAlerts.ts';
import { nodeSize } from './nodeGeometry.ts';
import { renderTopologyNode, type NodeCardCallbacks } from './rendererCards.ts';
import { renderTopologyLink } from './rendererLinks.ts';
import { hEl, svgEl } from './svgDom.ts';

const TOOLTIP_OFFSET = 12;
const TOOLTIP_PAD = 8;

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

const SCAN_PCT_MAX = 100;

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
  const disc = collectors.discovery;
  if (disc?.active && disc.total > 0 && disc.done < disc.total) {
    const pct = Math.min(
      SCAN_PCT_MAX,
      Math.max(0, Math.round((disc.done / disc.total) * SCAN_PCT_MAX))
    );
    const scanWrap = hEl('div', 'sb-scan-progress');
    scanWrap.setAttribute('role', 'progressbar');
    scanWrap.setAttribute('aria-label', 'Escaneo de red en curso');
    scanWrap.setAttribute('aria-valuemin', '0');
    scanWrap.setAttribute('aria-valuemax', String(disc.total));
    scanWrap.setAttribute('aria-valuenow', String(disc.done));
    const track = hEl('div', 'sb-scan-track');
    const fill = hEl('div', 'sb-scan-fill');
    fill.style.width = `${String(pct)}%`;
    track.appendChild(fill);
    const label = hEl(
      'span',
      'sb-scan-label',
      `Escaneando ${String(disc.done)}/${String(disc.total)}`
    );
    scanWrap.append(track, label);
    container.appendChild(scanWrap);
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

interface TooltipCache {
  node: TopologyNode;
  linkInfo: TopologyLink | undefined;
  historyRef: HistoryPayload | null | undefined;
  ttW: number;
  ttH: number;
  hostContainer: HTMLElement;
  hostRect: DOMRect | null;
  rafId: number | null;
  resizeObserver: ResizeObserver | null;
  onInvalidate: () => void;
}

const tooltipCaches = new WeakMap<HTMLElement, TooltipCache>();

function attachTooltipHostListeners(cache: TooltipCache): void {
  if (typeof globalThis.ResizeObserver === 'function') {
    const ro = new globalThis.ResizeObserver(() => {
      cache.hostRect = null;
    });
    ro.observe(cache.hostContainer);
    cache.resizeObserver = ro;
  }
  globalThis.window?.addEventListener('resize', cache.onInvalidate, { passive: true });
  globalThis.window?.addEventListener('scroll', cache.onInvalidate, {
    capture: true,
    passive: true
  });
}

export function cancelTooltip(tooltip: HTMLElement): void {
  const cache = tooltipCaches.get(tooltip);
  if (cache?.rafId !== null && cache?.rafId !== undefined) {
    globalThis.cancelAnimationFrame?.(cache.rafId);
    cache.rafId = null;
  }
  tooltip.style.display = 'none';
}

export function destroyTooltipCache(tooltip: HTMLElement): void {
  const cache = tooltipCaches.get(tooltip);
  if (!cache) return;
  if (cache.rafId !== null) {
    globalThis.cancelAnimationFrame?.(cache.rafId);
    cache.rafId = null;
  }
  cache.resizeObserver?.disconnect();
  globalThis.window?.removeEventListener('resize', cache.onInvalidate);
  globalThis.window?.removeEventListener('scroll', cache.onInvalidate, true);
  tooltipCaches.delete(tooltip);
}

export function showTooltip(
  tooltip: HTMLElement,
  hostContainer: HTMLElement,
  event: MouseEvent,
  node: TopologyNode,
  linkInfo?: TopologyLink,
  history?: HistoryPayload | null
): void {
  const existing = tooltipCaches.get(tooltip);
  const needsContent =
    !existing ||
    existing.node !== node ||
    existing.linkInfo !== linkInfo ||
    existing.historyRef !== history;
  let activeCache: TooltipCache;

  if (needsContent) {
    tooltip.textContent = '';
    for (const f of buildNodeFields(node, linkInfo).filter((fld) => fld.critical)) {
      const line = hEl('div');
      line.appendChild(hEl('strong', '', `${f.k}: `));
      line.appendChild(document.createTextNode(f.v));
      tooltip.appendChild(line);
    }
    renderNodeHistorySparklines(tooltip, node, history);
    tooltip.style.visibility = 'hidden';
    tooltip.style.display = 'block';
    tooltip.style.transform = 'translate3d(0, 0, 0)';
    if (existing && existing.hostContainer !== hostContainer) {
      destroyTooltipCache(tooltip);
    }
    const reused = tooltipCaches.get(tooltip);
    activeCache = reused ?? {
      node,
      linkInfo,
      historyRef: history,
      ttW: tooltip.offsetWidth,
      ttH: tooltip.offsetHeight,
      hostContainer,
      hostRect: null,
      rafId: null,
      resizeObserver: null,
      onInvalidate: () => {
        activeCache.hostRect = null;
      }
    };
    activeCache.node = node;
    activeCache.linkInfo = linkInfo;
    activeCache.historyRef = history;
    activeCache.ttW = tooltip.offsetWidth;
    activeCache.ttH = tooltip.offsetHeight;
    activeCache.hostRect = null;
    if (!reused) {
      tooltipCaches.set(tooltip, activeCache);
      attachTooltipHostListeners(activeCache);
    }
  } else {
    activeCache = existing;
    tooltip.style.display = 'block';
  }

  const clientX = event.clientX;
  const clientY = event.clientY;
  const applyPosition = (): void => {
    activeCache.rafId = null;
    const rect = activeCache.hostRect ?? hostContainer.getBoundingClientRect();
    activeCache.hostRect = rect;
    const mouseX = clientX - rect.left;
    const mouseY = clientY - rect.top;

    let left = mouseX + TOOLTIP_OFFSET;
    if (left + activeCache.ttW + TOOLTIP_PAD > rect.width) {
      left = mouseX - activeCache.ttW - TOOLTIP_OFFSET;
    }
    let top = mouseY + TOOLTIP_OFFSET;
    if (top + activeCache.ttH + TOOLTIP_PAD > rect.height) {
      top = mouseY - activeCache.ttH - TOOLTIP_OFFSET;
    }

    const maxLeft = Math.max(TOOLTIP_PAD, rect.width - activeCache.ttW - TOOLTIP_PAD);
    const maxTop = Math.max(TOOLTIP_PAD, rect.height - activeCache.ttH - TOOLTIP_PAD);
    const clampedX = Math.round(Math.max(TOOLTIP_PAD, Math.min(maxLeft, left)));
    const clampedY = Math.round(Math.max(TOOLTIP_PAD, Math.min(maxTop, top)));
    tooltip.style.transform = `translate3d(${String(clampedX)}px, ${String(clampedY)}px, 0)`;
    tooltip.style.visibility = 'visible';
  };

  if (typeof globalThis.requestAnimationFrame === 'function') {
    if (activeCache.rafId !== null) globalThis.cancelAnimationFrame(activeCache.rafId);
    activeCache.rafId = globalThis.requestAnimationFrame(applyPosition);
  } else {
    applyPosition();
  }
}

export function renderTopologySvg(
  svg: SVGSVGElement,
  data: TopologyPayload,
  cb: RenderCallbacks
): {
  nodeById: Map<string, TopologyNode>;
  incomingLink: Map<string, TopologyLink>;
  positions: Map<string, NodePosition>;
  alertsById: Map<string, NodeAlert[]>;
} {
  svg.textContent = '';
  const nodes = data.nodes ?? [];
  const links = data.links ?? [];
  const sizeById = new Map<string, { w: number; h: number }>();
  const alertsById = new Map<string, NodeAlert[]>();
  for (const n of nodes) {
    sizeById.set(n.id, nodeSize(n));
    alertsById.set(n.id, getNodeAlerts(n));
  }
  const enrichedCb: RenderCallbacks = { ...cb, sizeById, alertsById };
  const { positions, hiddenHostCounts, collapsibleHostCounts, bounds } = computeLayout(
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
  const collapsibleMap = new Map(Object.entries(collapsibleHostCounts));

  const linkLayer = svgEl('g', { class: 'sb-layer-links' });
  const labelLayer = svgEl('g');
  const nodeLayer = svgEl('g', { class: 'sb-layer-nodes' });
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
      renderTopologyNode(
        nodeLayer,
        n,
        p,
        incomingLink.get(n.id),
        hiddenMap.get(n.id) ?? 0,
        collapsibleMap.get(n.id) ?? 0,
        enrichedCb
      );
    }
  }
  return { nodeById, incomingLink, positions: positionsMap, alertsById };
}
