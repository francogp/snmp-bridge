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
import { renderDetailPanel } from './detailPanel.ts';
import {
  listHistorySwitches,
  renderHistoryCharts,
  renderNodeHistoryCharts
} from './historyView.ts';
import { renderStatusBar, renderTopologySvg, showTooltip } from './renderer.ts';
import { hEl, svgEl } from './svgDom.ts';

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
  { label: 'Switch no administrable / Multi-MAC', border: '#f59e0b', style: 'sb-dashed' },
  { label: 'NVR', border: '#06b6d4' },
  { label: 'AP EasyMesh', border: '#d97706' },
  { label: 'Cableado / Activo', border: '#16a34a' },
  { label: 'Wi-Fi 5 GHz', border: '#3b82f6' },
  { label: 'Wi-Fi 2.4 GHz', border: '#f59e0b' },
  { label: 'LAN / Caché ARP (sin AP)', border: '#64748b', style: 'sb-dotted' },
  { label: 'Sin uso / Desconectado', border: '#52525b', style: 'sb-dashed' },
  { label: 'Alerta critica', border: '#ef4444' }
];

function resolveTheme(container: HTMLElement, mode: 'dark' | 'light' | 'auto'): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode;
  if (container.closest('.light')) return 'light';
  if (typeof globalThis.matchMedia === 'function') {
    return globalThis.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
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
  refreshBtn.id = 'sb-btn-refresh';
  refreshBtn.type = 'button';
  const fitBtn = hEl('button', 'sb-btn', '⌖ Centrar todo');
  fitBtn.id = 'sb-btn-fit';
  fitBtn.type = 'button';
  const titleWrap = hEl(
    'div',
    'sb-title-wrap',
    `Topología de Red - ${options.siteName ?? 'Homelab'}`
  );

  const tabs = hEl('div', 'sb-tabs');
  const tabTopo = hEl('button', 'sb-btn sb-active', 'Topologia');
  tabTopo.id = 'sb-tab-topo';
  tabTopo.type = 'button';
  tabTopo.setAttribute('aria-pressed', 'true');
  const tabHist = hEl('button', 'sb-btn', 'Historico 24h');
  tabHist.id = 'sb-tab-hist';
  tabHist.type = 'button';
  tabHist.setAttribute('aria-pressed', 'false');
  tabs.append(tabTopo, tabHist);

  const expandLabel = hEl('label', 'sb-toggle-opt');
  const expandChk = hEl('input');
  expandChk.id = 'sb-chk-expand-all';
  expandChk.type = 'checkbox';
  expandLabel.append(expandChk, globalThis.document.createTextNode('Expandir hosts'));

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
    row.append(sw, globalThis.document.createTextNode(li.label));
    legend.appendChild(row);
  }
  const svg = svgEl('svg', { class: 'sb-svg', viewBox: '0 0 1320 760' });
  topoView.append(legend, svg);

  const histView = hEl('div', 'sb-hist-view');
  const histToolbar = hEl('div', 'sb-hist-toolbar');
  const histFilter = globalThis.document.createElement('input');
  histFilter.type = 'search';
  histFilter.className = 'sb-hist-filter';
  histFilter.placeholder = 'Filtrar gráficas por nombre, IP o puerto...';
  histFilter.setAttribute('aria-label', 'Filtrar gráficas de historial');
  const histSwitchSelect = globalThis.document.createElement('select');
  histSwitchSelect.className = 'sb-hist-switch-select';
  histSwitchSelect.setAttribute('aria-label', 'Filtrar por switch');
  const makeAllDevicesOption = (): HTMLOptionElement => {
    const opt = globalThis.document.createElement('option');
    opt.value = '';
    opt.textContent = 'Todos los equipos';
    return opt;
  };
  histSwitchSelect.appendChild(makeAllDevicesOption());
  histToolbar.append(histFilter, histSwitchSelect);
  const charts = hEl('div', 'sb-chart-grid');
  histView.append(histToolbar, charts);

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
  let lastHistory: HistoryPayload | null = null;
  let selectedNodeId: string | null = null;
  const DEFAULT_VB_X = -400;
  const DEFAULT_VB_W = 1320;
  const DEFAULT_VB_H = 760;
  const VB_SAVE_DEBOUNCE_MS = 150;
  const vbStorageKey = `snmp-bridge:camera-vb:${baseUrl}`;

  const loadSavedVb = (): { x: number; y: number; w: number; h: number } | null => {
    try {
      const raw = globalThis.localStorage?.getItem(vbStorageKey);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const obj = parsed as Record<string, unknown>;
      const { x, y, w, h } = obj;
      if (
        typeof x === 'number' &&
        typeof y === 'number' &&
        typeof w === 'number' &&
        typeof h === 'number' &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(w) &&
        Number.isFinite(h) &&
        w > 0 &&
        h > 0
      ) {
        return { x, y, w, h };
      }
    } catch {
      // Ignore unavailable/blocked storage
    }
    return null;
  };

  let vbSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSavedVb = (): void => {
    if (vbSaveTimer !== null) {
      clearTimeout(vbSaveTimer);
      vbSaveTimer = null;
    }
    try {
      globalThis.localStorage?.removeItem(vbStorageKey);
    } catch {
      // Ignore unavailable/blocked storage
    }
  };
  const scheduleSaveVb = (): void => {
    if (vbSaveTimer !== null) clearTimeout(vbSaveTimer);
    vbSaveTimer = setTimeout(() => {
      vbSaveTimer = null;
      try {
        globalThis.localStorage?.setItem(vbStorageKey, JSON.stringify(vb));
      } catch {
        // Ignore quota/blocked storage
      }
    }, VB_SAVE_DEBOUNCE_MS);
  };

  const savedVb = loadSavedVb();
  let userMoved = savedVb !== null;
  let vb = savedVb ?? { x: DEFAULT_VB_X, y: 0, w: DEFAULT_VB_W, h: DEFAULT_VB_H };
  let dragging: { id: number; x: number; y: number; vbX: number; vbY: number } | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let destroyed = false;

  const applyVb = (): void => {
    svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  };
  applyVb();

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
        if (lastHistory) renderNodeHistoryCharts(detailPanel, node, lastHistory);
        else void fetchHistory();
        options.onNodeSelect?.(node);
      },
      onToggleExpand: (nodeId) => {
        if (expandedParents.has(nodeId)) expandedParents.delete(nodeId);
        else expandedParents.add(nodeId);
        if (lastData) renderGraph(lastData);
      },
      onHoverNode: (ev, node, inc) => showTooltip(tooltip, main, ev, node, inc, lastHistory),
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
        if (lastHistory) renderNodeHistoryCharts(detailPanel, sel, lastHistory);
      }
    }
  };

  const fitAll = (): void => {
    clearSavedVb();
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
      const headers: HeadersInit = lastEtag ? { 'If-None-Match': lastEtag } : {};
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
      if (destroyed) return;
      lastHistory = data;
      const prevSw = histSwitchSelect.value;
      histSwitchSelect.textContent = '';
      histSwitchSelect.appendChild(makeAllDevicesOption());
      for (const swName of listHistorySwitches(data)) {
        const opt = globalThis.document.createElement('option');
        opt.value = swName;
        opt.textContent = swName;
        histSwitchSelect.appendChild(opt);
      }
      if ([...histSwitchSelect.options].some((o) => o.value === prevSw)) {
        histSwitchSelect.value = prevSw;
      }
      renderHistoryCharts(charts, data, histFilter.value, histSwitchSelect.value);
      if (selectedNodeId && lastData) {
        const sel = lastData.nodes.find((n) => n.id === selectedNodeId);
        if (sel) renderNodeHistoryCharts(detailPanel, sel, data);
      }
    } catch (err) {
      reportError(err);
    }
  };

  histFilter.addEventListener('input', () => {
    if (lastHistory) {
      renderHistoryCharts(charts, lastHistory, histFilter.value, histSwitchSelect.value);
    }
  });
  histSwitchSelect.addEventListener('change', () => {
    if (lastHistory) {
      renderHistoryCharts(charts, lastHistory, histFilter.value, histSwitchSelect.value);
    }
  });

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

  const listeners = new AbortController();
  const { signal } = listeners;

  let capturedPointerId: number | null = null;
  svg.addEventListener(
    'pointerdown',
    (e) => {
      if (e.target instanceof Element && e.target.closest('[data-no-pan]')) return;
      dragging = { id: e.pointerId, x: e.clientX, y: e.clientY, vbX: vb.x, vbY: vb.y };
      dragStart = { x: e.clientX, y: e.clientY };
    },
    { signal }
  );
  svg.addEventListener(
    'pointermove',
    (e) => {
      if (!dragging || e.pointerId !== dragging.id) return;
      if (
        capturedPointerId === null &&
        Math.hypot(e.clientX - dragging.x, e.clientY - dragging.y) >= 5
      ) {
        svg.setPointerCapture?.(e.pointerId);
        capturedPointerId = e.pointerId;
      }
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      vb.x = dragging.vbX - ((e.clientX - dragging.x) / rect.width) * vb.w;
      vb.y = dragging.vbY - ((e.clientY - dragging.y) / rect.height) * vb.h;
      userMoved = true;
      applyVb();
      scheduleSaveVb();
    },
    { signal }
  );
  const endDrag = (e: PointerEvent): void => {
    if (dragging && e.pointerId === dragging.id) {
      if (capturedPointerId === e.pointerId) {
        svg.releasePointerCapture?.(e.pointerId);
        capturedPointerId = null;
      }
      dragging = null;
    }
  };
  svg.addEventListener('pointerup', endDrag, { signal });
  svg.addEventListener('pointercancel', endDrag, { signal });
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
      scheduleSaveVb();
    },
    { passive: false, signal }
  );

  tabTopo.addEventListener(
    'click',
    () => {
      tabTopo.classList.add('sb-active');
      tabHist.classList.remove('sb-active');
      tabTopo.setAttribute('aria-pressed', 'true');
      tabHist.setAttribute('aria-pressed', 'false');
      topoView.style.display = 'block';
      histView.style.display = 'none';
    },
    { signal }
  );
  tabHist.addEventListener(
    'click',
    () => {
      tabHist.classList.add('sb-active');
      tabTopo.classList.remove('sb-active');
      tabHist.setAttribute('aria-pressed', 'true');
      tabTopo.setAttribute('aria-pressed', 'false');
      topoView.style.display = 'none';
      histView.style.display = 'block';
      void fetchHistory();
    },
    { signal }
  );

  fitBtn.addEventListener(
    'click',
    () => {
      if (topoView.style.display === 'none') tabTopo.click();
      fitAll();
    },
    { signal }
  );

  expandChk.addEventListener(
    'change',
    () => {
      expandAllHosts = expandChk.checked;
      if (lastData) renderGraph(lastData);
      void fetchFn(`${baseUrl}/topology/prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expand_all_hosts: expandAllHosts })
      }).catch((err: unknown) => {
        console.warn('Failed to persist topology prefs:', err);
      });
    },
    { signal }
  );

  refreshBtn.addEventListener(
    'click',
    () => {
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
            } else if (data.cooldown_seconds !== null && data.cooldown_seconds !== undefined) {
              refreshBtn.textContent = `Espera ${data.cooldown_seconds}s`;
              const COOLDOWN_NOTICE_MS = 1500;
              await new Promise((r) => setTimeout(r, COOLDOWN_NOTICE_MS));
            }
          }
        } catch (err) {
          reportError(err);
        } finally {
          refreshBtn.textContent = orig;
          refreshBtn.disabled = false;
        }
      })();
    },
    { signal }
  );

  const timer = setInterval(() => {
    void fetchTopology();
  }, refreshMs);

  void (async () => {
    await fetchPrefs();
    await fetchTopology();
    void fetchHistory();
  })();

  return {
    refresh: fetchTopology,
    destroy: () => {
      destroyed = true;
      if (vbSaveTimer !== null) {
        clearTimeout(vbSaveTimer);
        vbSaveTimer = null;
      }
      listeners.abort();
      svg.removeEventListener('pointerup', endDrag);
      svg.removeEventListener('pointercancel', endDrag);
      clearInterval(timer);
      container.textContent = '';
    }
  };
}
