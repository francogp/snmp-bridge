/**
 * Embeddable IPDiff plugin entrypoint (SSR-safe; zero window/document access at module eval time).
 * Host applications should import the stylesheet explicitly: `import 'snmp-bridge/plugin.css'`.
 */
import type {
  HistoryPayload,
  TopologyNode,
  TopologyPayload,
  TopologyPrefs
} from '../shared/types.ts';
import { hEl, renderDetailPanel } from './detailPanel.ts';
import { renderHistoryCharts } from './historyView.ts';
import { renderStatusBar, renderTopologySvg, showTooltip } from './renderer.ts';

export type { TopologyNode, TopologyPayload, TopologyPrefs, HistoryPayload };

export interface TopologyPluginOptions {
  readonly baseUrl?: string;
  readonly siteName?: string;
  readonly embed?: boolean;
  readonly theme?: 'dark' | 'light' | 'auto';
  readonly refreshIntervalMs?: number;
  /** Prefer proxying X-API-Key server-side via custom fetcher instead of embedding keys in browsers. */
  readonly fetcher?: typeof fetch;
  readonly onNodeSelect?: (node: TopologyNode) => void;
  readonly onError?: (error: Error, status?: number) => void;
}

export interface TopologyWidgetHandle {
  refresh: () => Promise<void>;
  destroy: () => void;
}

const LEGEND_ITEMS: ReadonlyArray<{ label: string; border: string; style?: string }> = [
  { label: 'WAN / ISP', border: '#0ea5e9' },
  { label: 'Router', border: '#2563eb' },
  { label: 'Switch', border: '#7c3aed' },
  { label: 'Switch no admin / Multi-MAC', border: '#f59e0b', style: 'sb-dashed' },
  { label: 'NVR', border: '#06b6d4' },
  { label: 'AP EasyMesh', border: '#d97706' },
  { label: 'Cableado / Activo', border: '#16a34a' },
  { label: 'Wi-Fi 5 GHz', border: '#3b82f6' },
  { label: 'Wi-Fi 2.4 GHz', border: '#f59e0b' },
  { label: 'LAN / Caché ARP', border: '#64748b', style: 'sb-dotted' },
  { label: 'Sin uso / Desconectado', border: '#52525b', style: 'sb-dashed' },
  { label: 'Alerta critica', border: '#ef4444' }
];

function resolveTheme(container: HTMLElement, mode: 'dark' | 'light' | 'auto'): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode;
  if (container.closest('.light')) return 'light';
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

export function mountTopologyWidget(
  container: HTMLElement,
  options: TopologyPluginOptions = {}
): TopologyWidgetHandle {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchFn = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const refreshMs = options.refreshIntervalMs ?? 30_000;
  const theme = resolveTheme(container, options.theme ?? 'auto');

  const root = hEl(
    'div',
    `sb-topo-root${options.embed ? ' sb-embed' : ''}${theme === 'light' ? ' sb-theme-light' : ''}`
  );
  const header = hEl('header', 'sb-header');
  const headerLeft = hEl('div', 'sb-header-left');

  const refreshBtn = hEl('button', 'sb-btn', '↻ Refrescar');
  refreshBtn.type = 'button';
  const fitBtn = hEl('button', 'sb-btn', '⌖ Centrar todo');
  fitBtn.type = 'button';
  const titleWrap = hEl(
    'div',
    'sb-title-wrap',
    `Topología de Red - ${options.siteName ?? 'Homelab'}`
  );

  const tabs = hEl('div', 'sb-tabs');
  const tabTopo = hEl('button', 'sb-btn sb-active', 'Topologia');
  tabTopo.type = 'button';
  tabTopo.setAttribute('aria-pressed', 'true');
  const tabHist = hEl('button', 'sb-btn', 'Historico 24h');
  tabHist.type = 'button';
  tabHist.setAttribute('aria-pressed', 'false');
  tabs.append(tabTopo, tabHist);

  const expandLabel = hEl('label', 'sb-toggle-opt');
  const expandChk = document.createElement('input');
  expandChk.type = 'checkbox';
  expandLabel.append(expandChk, document.createTextNode('Expandir hosts'));

  headerLeft.append(refreshBtn, fitBtn, titleWrap, tabs, expandLabel);
  const statusBar = hEl('div', 'sb-status-row');
  header.append(headerLeft, statusBar);

  const main = hEl('div', 'sb-main');
  const topoView = hEl('div', 'sb-topo-view');
  const legend = hEl('div', 'sb-legend');
  legend.setAttribute('aria-label', 'Leyenda de colores');
  for (const li of LEGEND_ITEMS) {
    const row = hEl('div', 'sb-lg-item');
    const sw = hEl('span', `sb-lg-swatch${li.style ? ` ${li.style}` : ''}`);
    sw.style.borderColor = li.border;
    row.append(sw, document.createTextNode(li.label));
    legend.appendChild(row);
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'sb-svg');
  svg.setAttribute('viewBox', '0 0 1320 760');
  topoView.append(legend, svg);

  const histView = hEl('div', 'sb-hist-view');
  const charts = hEl('div', 'sb-chart-grid');
  histView.appendChild(charts);

  const tooltip = hEl('div', 'sb-tooltip');
  const detailPanel = hEl('aside', 'sb-detail-panel');
  detailPanel.setAttribute('aria-label', 'Detalle del nodo');

  main.append(topoView, histView, tooltip, detailPanel);
  root.append(header, main);
  container.textContent = '';
  container.appendChild(root);

  const expandedParents = new Set<string>();
  let expandAllHosts = false;
  let lastEtag: string | null = null;
  let lastData: TopologyPayload | null = null;
  let selectedNodeId: string | null = null;
  let userMoved = false;
  let vb = { x: -400, y: 0, w: 1320, h: 760 };
  let dragging: { id: number; x: number; y: number; vbX: number; vbY: number } | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let destroyed = false;

  const applyVb = (): void => {
    svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  };

  const renderGraph = (data: TopologyPayload): void => {
    tooltip.style.display = 'none';
    lastData = data;
    renderStatusBar(statusBar, data.collectors);
    const { nodeById, incomingLink } = renderTopologySvg(svg, data, {
      expandedParents,
      expandAllHosts,
      isDragging: () => dragging !== null,
      shouldSelect: (cx, cy) =>
        dragStart !== null && Math.hypot(cx - dragStart.x, cy - dragStart.y) < 5,
      onSelectNode: (node, inc) => {
        selectedNodeId = node.id;
        renderDetailPanel(detailPanel, node, inc, () => {
          selectedNodeId = null;
          detailPanel.style.display = 'none';
        });
        options.onNodeSelect?.(node);
      },
      onToggleExpand: (nodeId) => {
        if (expandedParents.has(nodeId)) expandedParents.delete(nodeId);
        else expandedParents.add(nodeId);
        if (lastData) renderGraph(lastData);
      },
      onHoverNode: (ev, node, inc) => showTooltip(tooltip, main, ev, node, inc),
      onLeaveNode: () => {
        tooltip.style.display = 'none';
      },
      onFitBounds: (b) => {
        if (!userMoved) {
          vb = { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY };
          applyVb();
        }
      }
    });
    if (selectedNodeId) {
      const sel = nodeById.get(selectedNodeId);
      if (sel) {
        renderDetailPanel(detailPanel, sel, incomingLink.get(selectedNodeId), () => {
          selectedNodeId = null;
          detailPanel.style.display = 'none';
        });
      }
    }
  };

  const fitAll = (): void => {
    userMoved = false;
    if (lastData) renderGraph(lastData);
  };

  const reportError = (err: unknown, status?: number): void => {
    const error = err instanceof Error ? err : new Error(String(err));
    options.onError?.(error, status);
  };

  const fetchTopology = async (): Promise<void> => {
    if (destroyed) return;
    try {
      const headers: Record<string, string> = lastEtag ? { 'If-None-Match': lastEtag } : {};
      const res = await fetchFn(`${baseUrl}/topology/data`, { headers });
      if (res.status === 304 && lastData) return;
      if (!res.ok) {
        reportError(new Error(`HTTP ${res.status} fetching topology`), res.status);
        return;
      }
      lastEtag = res.headers.get('ETag');
      const data = (await res.json()) as TopologyPayload;
      if (!destroyed) renderGraph(data);
    } catch (err) {
      reportError(err);
    }
  };

  const fetchHistory = async (): Promise<void> => {
    if (destroyed) return;
    try {
      const res = await fetchFn(`${baseUrl}/topology/history?hours=24`);
      if (!res.ok) {
        reportError(new Error(`HTTP ${res.status} fetching history`), res.status);
        return;
      }
      const data = (await res.json()) as HistoryPayload;
      if (!destroyed) renderHistoryCharts(charts, data);
    } catch (err) {
      reportError(err);
    }
  };

  const fetchPrefs = async (): Promise<void> => {
    try {
      const res = await fetchFn(`${baseUrl}/topology/prefs`);
      if (!res.ok) return;
      const prefs = (await res.json()) as TopologyPrefs;
      expandAllHosts = Boolean(prefs.expand_all_hosts);
      expandChk.checked = expandAllHosts;
    } catch {
      // Optional endpoint; default false
    }
  };

  svg.addEventListener('pointerdown', (e) => {
    if (e.target instanceof Element && e.target.closest('[data-no-pan]')) return;
    dragging = { id: e.pointerId, x: e.clientX, y: e.clientY, vbX: vb.x, vbY: vb.y };
    dragStart = { x: e.clientX, y: e.clientY };
    svg.setPointerCapture?.(e.pointerId);
  });
  svg.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    vb.x = dragging.vbX - ((e.clientX - dragging.x) / rect.width) * vb.w;
    vb.y = dragging.vbY - ((e.clientY - dragging.y) / rect.height) * vb.h;
    userMoved = true;
    applyVb();
  });
  const endDrag = (e: PointerEvent): void => {
    if (dragging && e.pointerId === dragging.id) {
      svg.releasePointerCapture?.(e.pointerId);
      dragging = null;
    }
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.12 : 0.89;
      const rect = svg.getBoundingClientRect();
      const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
      const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
      const newW = Math.max(240, Math.min(8000, vb.w * factor));
      const newH = Math.max(160, Math.min(6000, vb.h * factor));
      vb.x += (vb.w - newW) * rx;
      vb.y += (vb.h - newH) * ry;
      vb.w = newW;
      vb.h = newH;
      userMoved = true;
      applyVb();
    },
    { passive: false }
  );

  tabTopo.addEventListener('click', () => {
    tabTopo.classList.add('sb-active');
    tabHist.classList.remove('sb-active');
    tabTopo.setAttribute('aria-pressed', 'true');
    tabHist.setAttribute('aria-pressed', 'false');
    topoView.style.display = 'block';
    histView.style.display = 'none';
  });
  tabHist.addEventListener('click', () => {
    tabHist.classList.add('sb-active');
    tabTopo.classList.remove('sb-active');
    tabHist.setAttribute('aria-pressed', 'true');
    tabTopo.setAttribute('aria-pressed', 'false');
    topoView.style.display = 'none';
    histView.style.display = 'block';
    void fetchHistory();
  });

  fitBtn.addEventListener('click', () => {
    if (topoView.style.display === 'none') tabTopo.click();
    fitAll();
  });

  expandChk.addEventListener('change', () => {
    expandAllHosts = expandChk.checked;
    if (lastData) renderGraph(lastData);
    void fetchFn(`${baseUrl}/topology/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expand_all_hosts: expandAllHosts })
    }).catch(() => undefined);
  });

  refreshBtn.addEventListener('click', () => {
    void (async () => {
      refreshBtn.disabled = true;
      const orig = '↻ Refrescar';
      refreshBtn.textContent = 'Refrescando…';
      try {
        const res = await fetchFn(`${baseUrl}/topology/refresh`, { method: 'POST' });
        if (res.ok) {
          const data = (await res.json()) as {
            triggered?: boolean;
            cooldown_seconds?: number;
            topology?: TopologyPayload;
          };
          if (data.triggered) {
            const etag = res.headers.get('ETag');
            if (etag) lastEtag = etag;
            if (data.topology) renderGraph(data.topology);
          } else if (data.cooldown_seconds != null) {
            refreshBtn.textContent = `Espera ${data.cooldown_seconds}s`;
            await new Promise((r) => setTimeout(r, 1500));
          }
        }
      } catch (err) {
        reportError(err);
      } finally {
        refreshBtn.textContent = orig;
        refreshBtn.disabled = false;
      }
    })();
  });

  const timer = setInterval(() => {
    void fetchTopology();
  }, refreshMs);

  void (async () => {
    await fetchPrefs();
    await fetchTopology();
  })();

  return {
    refresh: fetchTopology,
    destroy: () => {
      destroyed = true;
      clearInterval(timer);
      container.textContent = '';
    }
  };
}
