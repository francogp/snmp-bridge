/**
 * Embeddable IPDiff plugin entrypoint (SSR-safe; zero window/document access at module eval time).
 * Host applications should import the stylesheet explicitly: `import 'snmp-bridge/plugin.css'`.
 */
import type { DeviceKind } from '../shared/deviceKinds.ts';
import type {
  HistoryPayload,
  TopologyLink,
  TopologyNode,
  TopologyPayload,
  TopologyPrefs
} from '../shared/types.ts';
import { createAlertsPanel } from './alertsPanel.ts';
import { destroyDetailPanel, isDetailAliasEditing, renderDetailPanel } from './detailPanel.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { toggleQueuesCollapsed } from './gauges.ts';
import {
  listHistorySwitches,
  renderHistoryCharts,
  renderNodeHistoryCharts
} from './historyView.ts';
import type { NodePosition } from './layout.ts';
import { nodeSize } from './nodeGeometry.ts';
import {
  cancelTooltip,
  destroyTooltipCache,
  renderStatusBar,
  renderTopologySvg,
  showTooltip
} from './renderer.ts';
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

  const BTN_ICON_SIZE = 12;
  const setRefreshBtnIdle = (btn: HTMLButtonElement): void => {
    btn.textContent = '';
    btn.append(
      createFaIconSvg(FA_UI_ICONS.refresh, { size: BTN_ICON_SIZE }),
      globalThis.document.createTextNode(' Refrescar')
    );
  };
  const refreshBtn = hEl('button', 'sb-btn');
  refreshBtn.id = 'sb-btn-refresh';
  refreshBtn.type = 'button';
  setRefreshBtnIdle(refreshBtn);
  const fitBtn = hEl('button', 'sb-btn');
  fitBtn.id = 'sb-btn-fit';
  fitBtn.type = 'button';
  fitBtn.append(
    createFaIconSvg(FA_UI_ICONS.crosshairs, { size: BTN_ICON_SIZE }),
    globalThis.document.createTextNode(' Centrar todo')
  );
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

  let layoutReady = false;
  let alertsLayoutRafId: number | null = null;
  const syncAlertsLayout = (collapsed: boolean): void => {
    main.classList.toggle('sb-alerts-open', !collapsed);
    main.classList.toggle('sb-alerts-collapsed', collapsed);
    if (
      layoutReady &&
      !userMoved &&
      lastBounds &&
      typeof globalThis.requestAnimationFrame === 'function'
    ) {
      if (alertsLayoutRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(alertsLayoutRafId);
      }
      alertsLayoutRafId = globalThis.requestAnimationFrame(() => {
        alertsLayoutRafId = null;
        if (!destroyed && !userMoved && lastBounds) applyBounds(lastBounds);
      });
    }
  };

  let lastPositions = new Map<string, NodePosition>();
  let lastIncomingLink = new Map<string, TopologyLink>();

  const showTopoTab = (): void => {
    tabTopo.classList.add('sb-active');
    tabHist.classList.remove('sb-active');
    tabTopo.setAttribute('aria-pressed', 'true');
    tabHist.setAttribute('aria-pressed', 'false');
    topoView.style.display = 'block';
    histView.style.display = 'none';
  };

  const expandAncestors = (nodeId: string, data: TopologyPayload): void => {
    const parentByTarget = new Map<string, string>();
    for (const l of data.links ?? []) parentByTarget.set(l.target, l.source);
    let cur: string | undefined = nodeId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const parent = parentByTarget.get(cur);
      if (parent) expandedParents.add(parent);
      cur = parent;
    }
  };

  const closeDetailPanel = (): void => {
    const hadSelection = selectedNodeId !== null;
    selectedNodeId = null;
    detailPanel.style.display = 'none';
    main.classList.remove('sb-detail-open');
    if (hadSelection && lastData) renderGraph(lastData);
  };

  let detailMutationInFlight = false;
  let fastScanTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleFastScanPoll = (data: TopologyPayload): void => {
    if (fastScanTimer !== null) {
      clearTimeout(fastScanTimer);
      fastScanTimer = null;
    }
    const disc = data.collectors?.discovery;
    if (disc?.active && !destroyed) {
      const SCAN_POLL_MS = 2500;
      fastScanTimer = setTimeout(() => {
        fastScanTimer = null;
        void fetchTopology();
      }, SCAN_POLL_MS);
    }
  };

  const runNodeMutation = async (
    nodeId: string,
    path: string,
    payload: Record<string, unknown>,
    errorLabel: string,
    removeIfMissing: boolean
  ): Promise<boolean> => {
    detailMutationInFlight = true;
    try {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        reportError(new Error(`HTTP ${String(res.status)} ${errorLabel}`), res.status);
        return false;
      }
      const etag = res.headers.get('ETag');
      if (etag) lastEtag = etag;
      const body = (await res.json()) as { topology?: TopologyPayload; etag?: string };
      if (body.etag && !etag) lastEtag = body.etag;
      if (body.topology && !destroyed) {
        // Clear before renderGraph so the detail panel refreshes with confirmed server state
        detailMutationInFlight = false;
        const stillExists = body.topology.nodes.some((n) => n.id === nodeId);
        if (removeIfMissing && !stillExists && selectedNodeId === nodeId) {
          closeDetailPanel();
        }
        renderGraph(body.topology, selectedNodeId === nodeId);
      }
      return true;
    } catch (err) {
      reportError(err);
      return false;
    } finally {
      detailMutationInFlight = false;
    }
  };

  const toggleNodeCritical = async (nodeId: string, critical: boolean): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-critical',
      { id: nodeId, critical },
      'updating node critical flag',
      true
    );

  const saveNodeAlias = async (nodeId: string, alias: string | null): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-alias',
      { id: nodeId, alias },
      'updating node custom name',
      false
    );

  const saveNodeHypervisor = async (
    nodeId: string,
    hypervisorName: string | null,
    notes: string | null
  ): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-hypervisor',
      { id: nodeId, hypervisor_name: hypervisorName, notes },
      'updating node hypervisor metadata',
      false
    );

  const toggleNodeIgnoreAlerts = async (nodeId: string, ignoreAlerts: boolean): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-ignore-alerts',
      { id: nodeId, ignore_alerts: ignoreAlerts },
      'updating node ignore_alerts flag',
      false
    );

  const saveNodeIconKind = async (nodeId: string, iconKind: DeviceKind | null): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/icon-kind',
      { id: nodeId, icon_kind: iconKind },
      'updating node icon_kind',
      false
    );

  const deleteNode = async (nodeId: string): Promise<boolean> => {
    detailMutationInFlight = true;
    try {
      const res = await fetchFn(`${baseUrl}/topology/node`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: nodeId })
      });
      if (!res.ok) {
        reportError(new Error(`HTTP ${res.status} deleting node`), res.status);
        return false;
      }
      const raw: unknown = await res.json();
      if (!raw || typeof raw !== 'object') return false;
      const body = raw as { topology?: TopologyPayload; etag?: string };
      if (destroyed) return true;
      if (typeof body.etag === 'string') lastEtag = body.etag;
      if (selectedNodeId === nodeId) closeDetailPanel();
      if (body.topology) renderGraph(body.topology, true);
      return true;
    } catch (err) {
      reportError(err);
      return false;
    } finally {
      detailMutationInFlight = false;
    }
  };

  const openDetailPanel = (node: TopologyNode, inc: TopologyLink | undefined): void => {
    selectedNodeId = node.id;
    main.classList.add('sb-detail-open');
    if (lastData) {
      renderGraph(lastData, true);
    } else {
      renderDetailPanel(
        detailPanel,
        node,
        inc,
        closeDetailPanel,
        toggleNodeCritical,
        saveNodeAlias,
        toggleNodeIgnoreAlerts,
        saveNodeIconKind,
        deleteNode,
        saveNodeHypervisor
      );
      if (lastHistory) renderNodeHistoryCharts(detailPanel, node, lastHistory);
    }
    if (!lastHistory) void fetchHistory();
  };

  const focusNodeOnCanvas = (node: TopologyNode): void => {
    if (topoView.style.display === 'none') showTopoTab();
    let pos = lastPositions.get(node.id);
    if (!pos && lastData) {
      expandAncestors(node.id, lastData);
      renderGraph(lastData);
      pos = lastPositions.get(node.id);
    }
    if (!pos) return;
    const size = nodeSize(node);
    const cx = pos.x + size.w / 2;
    const cy = pos.y + size.h / 2;
    vb.x = cx - vb.w / 2;
    vb.y = cy - vb.h / 2;
    userMoved = true;
    applyVbNow();
    scheduleSaveVb();
  };

  const alertsPanel = createAlertsPanel(baseUrl, {
    onSelectNode: (node) => {
      openDetailPanel(node, lastIncomingLink.get(node.id));
      focusNodeOnCanvas(node);
      options.onNodeSelect?.(node);
    },
    onCollapseChange: syncAlertsLayout
  });

  main.append(topoView, histView, tooltip, detailPanel, alertsPanel.element);
  root.append(header, main);
  container.textContent = '';
  container.appendChild(root);

  const expandedParents = new Set<string>();
  const ARP_COLLAPSED_PREFIX = 'sb_arp_collapsed:';
  const collapsedArpParents = new Set<string>();
  const hydratedArpParents = new Set<string>();
  const isArpCollapsed = (parentId: string): boolean => {
    try {
      return globalThis.localStorage.getItem(`${ARP_COLLAPSED_PREFIX}${parentId}`) === '1';
    } catch {
      return false;
    }
  };
  const toggleArpCollapsed = (parentId: string): void => {
    const next = !collapsedArpParents.has(parentId);
    hydratedArpParents.add(parentId);
    if (next) collapsedArpParents.add(parentId);
    else collapsedArpParents.delete(parentId);
    try {
      globalThis.localStorage.setItem(`${ARP_COLLAPSED_PREFIX}${parentId}`, next ? '1' : '0');
    } catch {
      // Ignore storage quota/privacy errors
    }
  };
  const syncCollapsedArpFromStorage = (data: TopologyPayload): void => {
    for (const n of data.nodes ?? []) {
      if (hydratedArpParents.has(n.id)) continue;
      hydratedArpParents.add(n.id);
      if (isArpCollapsed(n.id)) collapsedArpParents.add(n.id);
    }
  };
  let expandAllHosts = false;
  let lastEtag: string | null = null;
  let lastData: TopologyPayload | null = null;
  let lastHistory: HistoryPayload | null = null;
  let selectedNodeId: string | null = null;
  const DEFAULT_VB_X = -400;
  const DEFAULT_VB_W = 1320;
  const DEFAULT_VB_H = 760;
  const VB_SAVE_DEBOUNCE_MS = 150;
  const HIST_FILTER_DEBOUNCE_MS = 120;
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
  let lastBounds: { minX: number; minY: number; maxX: number; maxY: number } | null = null;
  let lastNodeById = new Map<string, TopologyNode>();
  let dragging: {
    id: number;
    x: number;
    y: number;
    vbX: number;
    vbY: number;
    rect: DOMRect;
  } | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let destroyed = false;
  let vbRafId: number | null = null;

  const applyVbNow = (): void => {
    if (vbRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(vbRafId);
    }
    vbRafId = null;
    svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
  };
  const applyVb = (): void => {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      if (vbRafId === null) {
        vbRafId = globalThis.requestAnimationFrame(applyVbNow);
      }
      return;
    }
    applyVbNow();
  };
  applyVbNow();

  const applyBounds = (b: { minX: number; minY: number; maxX: number; maxY: number }): void => {
    const bw = Math.max(1, b.maxX - b.minX);
    const bh = Math.max(1, b.maxY - b.minY);
    const rect = topoView.getBoundingClientRect();
    const viewW = rect.width > 0 ? rect.width : DEFAULT_VB_W;
    const viewH = rect.height > 0 ? rect.height : DEFAULT_VB_H;
    const viewAspect = viewW / viewH;
    const boundsAspect = bw / bh;
    const cx = b.minX + bw / 2;
    const cy = b.minY + bh / 2;
    if (boundsAspect > viewAspect) {
      const fitH = bw / viewAspect;
      vb = { x: b.minX, y: cy - fitH / 2, w: bw, h: fitH };
    } else {
      const fitW = bh * viewAspect;
      vb = { x: cx - fitW / 2, y: b.minY, w: fitW, h: bh };
    }
    applyVbNow();
  };
  layoutReady = true;

  const renderGraph = (data: TopologyPayload, forceDetailRefresh = false): void => {
    tooltip.style.display = 'none';
    lastData = data;
    syncCollapsedArpFromStorage(data);
    renderStatusBar(statusBar, data.collectors);
    scheduleFastScanPoll(data);
    const { nodeById, incomingLink, positions, alertsById } = renderTopologySvg(svg, data, {
      expandedParents,
      expandAllHosts,
      collapsedArpParents,
      onToggleArpSection: (parentId) => {
        toggleArpCollapsed(parentId);
        if (lastData) renderGraph(lastData);
      },
      selectedNodeId,
      isDragging: () => dragging !== null,
      shouldSelect: (cx, cy) =>
        dragStart !== null && Math.hypot(cx - dragStart.x, cy - dragStart.y) < 5,
      onSelectNode: (node, inc) => {
        openDetailPanel(node, inc);
        options.onNodeSelect?.(node);
      },
      onToggleExpand: (nodeId) => {
        if (expandedParents.has(nodeId)) expandedParents.delete(nodeId);
        else expandedParents.add(nodeId);
        if (lastData) renderGraph(lastData);
      },
      onToggleQueues: (nodeId) => {
        toggleQueuesCollapsed(nodeId);
        if (lastData) renderGraph(lastData);
      },
      onHoverNode: (ev, node, inc) => showTooltip(tooltip, main, ev, node, inc, lastHistory),
      onLeaveNode: () => {
        cancelTooltip(tooltip);
      },
      onFitBounds: (b) => {
        lastBounds = b;
        if (!userMoved) applyBounds(b);
      }
    });
    lastNodeById = nodeById;
    lastIncomingLink = incomingLink;
    lastPositions = positions;
    alertsPanel.update(data.nodes ?? [], alertsById);
    const editingAlias = !forceDetailRefresh && isDetailAliasEditing(detailPanel);
    if (selectedNodeId && !detailMutationInFlight && !editingAlias) {
      const sel = nodeById.get(selectedNodeId);
      if (sel) {
        renderDetailPanel(
          detailPanel,
          sel,
          incomingLink.get(selectedNodeId),
          closeDetailPanel,
          toggleNodeCritical,
          saveNodeAlias,
          toggleNodeIgnoreAlerts,
          saveNodeIconKind,
          deleteNode,
          saveNodeHypervisor
        );
        if (lastHistory) renderNodeHistoryCharts(detailPanel, sel, lastHistory);
      }
    }
  };

  const fitAll = (): void => {
    clearSavedVb();
    userMoved = false;
    if (lastBounds) {
      applyBounds(lastBounds);
      return;
    }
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
      if (selectedNodeId) {
        const sel = lastNodeById.get(selectedNodeId);
        if (sel) renderNodeHistoryCharts(detailPanel, sel, data);
      }
    } catch (err) {
      reportError(err);
    }
  };

  const cleanups: Array<() => void> = [];
  const bind = <K extends keyof HTMLElementEventMap>(
    el: HTMLElement,
    type: K,
    handler: (ev: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions
  ): void => {
    el.addEventListener(type, handler, opts);
    cleanups.push(() => el.removeEventListener(type, handler, opts));
  };
  const bindSvg = <K extends keyof SVGElementEventMap>(
    el: SVGSVGElement,
    type: K,
    handler: (ev: SVGElementEventMap[K]) => void,
    opts?: AddEventListenerOptions
  ): void => {
    el.addEventListener(type, handler, opts);
    cleanups.push(() => el.removeEventListener(type, handler, opts));
  };

  let histFilterTimer: ReturnType<typeof setTimeout> | null = null;
  bind(histFilter, 'input', () => {
    if (histFilterTimer !== null) clearTimeout(histFilterTimer);
    histFilterTimer = setTimeout(() => {
      histFilterTimer = null;
      if (lastHistory) {
        renderHistoryCharts(charts, lastHistory, histFilter.value, histSwitchSelect.value);
      }
    }, HIST_FILTER_DEBOUNCE_MS);
  });
  bind(histSwitchSelect, 'change', () => {
    if (lastHistory) {
      renderHistoryCharts(charts, lastHistory, histFilter.value, histSwitchSelect.value);
    }
  });

  const fetchPrefs = async (): Promise<void> => {
    try {
      const res = await fetchFn(`${baseUrl}/topology/prefs`);
      if (!res.ok) return;
      const prefs = (await res.json()) as TopologyPrefs;
      const next = Boolean(prefs.expand_all_hosts);
      const changed = next !== expandAllHosts;
      expandAllHosts = next;
      expandChk.checked = expandAllHosts;
      if (changed && lastData) renderGraph(lastData);
    } catch {
      // Optional endpoint; default false
    }
  };

  let capturedPointerId: number | null = null;
  bindSvg(svg, 'pointerdown', (e) => {
    if (e.target instanceof Element && e.target.closest('[data-no-pan]')) return;
    if (e.button === 0) {
      dragStart = { x: e.clientX, y: e.clientY };
      return;
    }
    if (e.button !== 1) return;
    e.preventDefault();
    dragging = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      vbX: vb.x,
      vbY: vb.y,
      rect: svg.getBoundingClientRect()
    };
  });
  bindSvg(svg, 'auxclick', (e) => {
    if (e.button === 1) e.preventDefault();
  });
  bindSvg(svg, 'pointermove', (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    if (
      capturedPointerId === null &&
      Math.hypot(e.clientX - dragging.x, e.clientY - dragging.y) >= 5
    ) {
      svg.setPointerCapture?.(e.pointerId);
      capturedPointerId = e.pointerId;
    }
    const { rect } = dragging;
    if (rect.width <= 0 || rect.height <= 0) return;
    vb.x = dragging.vbX - ((e.clientX - dragging.x) / rect.width) * vb.w;
    vb.y = dragging.vbY - ((e.clientY - dragging.y) / rect.height) * vb.h;
    userMoved = true;
    applyVb();
    scheduleSaveVb();
  });
  const endDrag = (e: PointerEvent): void => {
    if (dragging && e.pointerId === dragging.id) {
      if (capturedPointerId === e.pointerId) {
        svg.releasePointerCapture?.(e.pointerId);
        capturedPointerId = null;
      }
      dragging = null;
    }
  };
  bindSvg(svg, 'pointerup', endDrag);
  bindSvg(svg, 'pointercancel', endDrag);
  bindSvg(svg, 'click', (e) => {
    if (!selectedNodeId) return;
    if (e.target !== svg) return;
    if (dragStart !== null && Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) >= 5) {
      return;
    }
    closeDetailPanel();
  });
  let cachedSvgRect: DOMRect | null = null;
  const invalidateSvgRect = (): void => {
    cachedSvgRect = null;
  };
  let svgResizeObserver: ResizeObserver | null = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    svgResizeObserver = new globalThis.ResizeObserver(invalidateSvgRect);
    svgResizeObserver.observe(svg);
  }
  globalThis.window?.addEventListener('resize', invalidateSvgRect, { passive: true });
  globalThis.window?.addEventListener('scroll', invalidateSvgRect, {
    capture: true,
    passive: true
  });
  cleanups.push(() => {
    svgResizeObserver?.disconnect();
    globalThis.window?.removeEventListener('resize', invalidateSvgRect);
    globalThis.window?.removeEventListener('scroll', invalidateSvgRect, true);
  });
  bindSvg(
    svg,
    'wheel',
    (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.12 : 0.89;
      const rect = cachedSvgRect ?? svg.getBoundingClientRect();
      cachedSvgRect = rect;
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
    { passive: false }
  );

  bind(tabTopo, 'click', showTopoTab);
  bind(tabHist, 'click', () => {
    tabHist.classList.add('sb-active');
    tabTopo.classList.remove('sb-active');
    tabHist.setAttribute('aria-pressed', 'true');
    tabTopo.setAttribute('aria-pressed', 'false');
    topoView.style.display = 'none';
    histView.style.display = 'block';
    void fetchHistory();
  });

  bind(fitBtn, 'click', () => {
    if (topoView.style.display === 'none') tabTopo.click();
    fitAll();
  });

  bind(expandChk, 'change', () => {
    expandAllHosts = expandChk.checked;
    if (lastData) renderGraph(lastData);
    void fetchFn(`${baseUrl}/topology/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expand_all_hosts: expandAllHosts })
    }).catch((err: unknown) => {
      console.warn('Failed to persist topology prefs:', err);
    });
  });

  bind(refreshBtn, 'click', () => {
    void (async () => {
      refreshBtn.disabled = true;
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
        setRefreshBtnIdle(refreshBtn);
        refreshBtn.disabled = false;
      }
    })();
  });

  let timer: ReturnType<typeof setInterval> | null = setInterval(() => {
    if (!globalThis.document?.hidden) void fetchTopology();
  }, refreshMs);

  const onVisibilityChange = (): void => {
    if (globalThis.document?.hidden) {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (fastScanTimer !== null) {
        clearTimeout(fastScanTimer);
        fastScanTimer = null;
      }
      return;
    }
    if (timer === null) {
      timer = setInterval(() => {
        if (!globalThis.document?.hidden) void fetchTopology();
      }, refreshMs);
    }
    void fetchTopology();
  };
  globalThis.document?.addEventListener('visibilitychange', onVisibilityChange);
  cleanups.push(() => {
    globalThis.document?.removeEventListener('visibilitychange', onVisibilityChange);
  });

  void Promise.allSettled([fetchPrefs(), fetchTopology()]).then(() => {
    void fetchHistory();
  });

  return {
    refresh: fetchTopology,
    destroy: () => {
      destroyed = true;
      if (vbSaveTimer !== null) {
        clearTimeout(vbSaveTimer);
        vbSaveTimer = null;
      }
      if (fastScanTimer !== null) {
        clearTimeout(fastScanTimer);
        fastScanTimer = null;
      }
      if (histFilterTimer !== null) {
        clearTimeout(histFilterTimer);
        histFilterTimer = null;
      }
      if (vbRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(vbRafId);
        vbRafId = null;
      }
      if (alertsLayoutRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(alertsLayoutRafId);
        alertsLayoutRafId = null;
      }
      destroyTooltipCache(tooltip);
      destroyDetailPanel(detailPanel);
      alertsPanel.destroy();
      for (const cleanup of cleanups) cleanup();
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      container.textContent = '';
    }
  };
}
