/**
 * Embeddable IPDiff plugin entrypoint (SSR-safe; zero window/document access at module eval time).
 * Host applications should import the stylesheet explicitly: `import 'snmp-bridge/plugin.css'`.
 */
import {
  type AuthRole,
  type AuthSessionPayload,
  formatRangeLabel,
  HISTORY_RANGE_OPTIONS_HOURS,
  type HistoryRangeHours,
  isHistoryRangeHours
} from '../shared/auth.ts';
import type { ErrorLogListPayload } from '../shared/errorLog.ts';
import { countUnsavedDescendantsForRouter } from '../shared/intruder.ts';
import type { LocationRecord } from '../shared/locations.ts';
import type { NodeNamePreference, NodeNameSource } from '../shared/nodeDisplayName.ts';
import type {
  BulkTelegramBody,
  TelegramMePayload,
  TelegramNodeAlertModeMap,
  TelegramTestBody,
  TelegramTestResult,
  UserTelegramSettingsPatch
} from '../shared/telegram.ts';
import {
  TELEGRAM_SEND_LOG_MAX_ROWS,
  type TelegramSendLogListPayload
} from '../shared/telegramSendLog.ts';
import type {
  SettingsApiPayload,
  SettingsUpdatePatch,
  ThresholdsConfig
} from '../shared/thresholds.ts';
import {
  TOPOLOGY_MOVE_LOG_MAX_ROWS,
  type TopologyMoveLogListPayload
} from '../shared/topologyMoveLog.ts';
import type {
  AlertMode,
  HistoryPayload,
  TopologyLink,
  TopologyNode,
  TopologyPayload,
  WolResult,
  WolUiState
} from '../shared/types.ts';
import type { UsersListPayload } from '../shared/users.ts';
import { isNodeWolOnline, WOL_WAKE_TIMEOUT_MS } from '../shared/wol.ts';
import { createAlertsPanel } from './alertsPanel.ts';
import { createAsyncPanel } from './asyncPanel.ts';
import {
  destroyDetailPanel,
  isDetailAliasEditing,
  renderDetailPanel,
  setDetailTelegramLoading
} from './detailPanel.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import {
  type ErrorLogsQuery,
  requestClearErrorLogs,
  requestErrorLogs,
  requestReportClientError
} from './errorsApi.ts';
import { toggleQueuesCollapsed } from './gauges.ts';
import { installGlobalTitleTooltips } from './globalTooltip.ts';
import {
  listHistoryFilterOptions,
  renderHistoryCharts,
  renderNodeHistoryCharts
} from './historyView.ts';
import type { NodePosition } from './layout.ts';
import { createLegendPanel, DEFAULT_LEGEND_ITEMS } from './legendPanel.ts';
import { createLoadingRegion, createSkeletonBlock, syncLoadingShell } from './loadingState.ts';
import { readLocalTopologyPrefs, writeLocalTopologyPrefs } from './localPrefs.ts';
import { requestLocations, requestSetNodeLocation } from './locationsApi.ts';
import { createLoginView, type LoginViewHandle } from './loginView.ts';
import { centerViewBoxOnPoint, findMatchingNodeIds } from './nodeSearch.ts';
import {
  cancelTooltip,
  destroyTooltipCache,
  renderStatusBar,
  renderTopologySvg,
  showTooltip
} from './renderer.ts';
import { syncSelectionAura } from './rendererCards.ts';
import { createSearchPanel } from './searchPanel.ts';
import { createSettingsPanel } from './settingsPanel.ts';
import { attachSvgCamera, stabilizeViewBoxByAnchor } from './svgCamera.ts';
import { hEl, svgEl } from './svgDom.ts';
import {
  fetchTelegramMeApi,
  HttpError,
  saveBulkTelegramAlertsApi,
  saveNodeTelegramAlertsApi,
  saveTelegramSettingsApi,
  sendTelegramTestApi,
  readErrorDetail
} from './telegramApi.ts';
import {
  requestClearTelegramSendLogs,
  requestTelegramSendLogs,
  type TelegramLogsQuery
} from './telegramLogsApi.ts';
import { createToastHost, type ToastOptions } from './toast.ts';
import {
  requestClearTopologyMoveLogs,
  requestTopologyMoveLogs,
  type TopologyMovesQuery
} from './topologyMovesApi.ts';
import {
  requestCreateUser,
  requestDeleteUser,
  requestManagedUsers,
  requestUpdateUser
} from './usersApi.ts';
import { openWolConfirmModal, WolHttpError } from './wolModal.ts';

export type { TopologyNode, TopologyPayload, HistoryPayload };

export interface TopologyPluginOptions {
  readonly baseUrl?: string;
  readonly siteName?: string;
  readonly embed?: boolean;
  readonly theme?: 'dark' | 'light' | 'auto';
  readonly refreshIntervalMs?: number;
  readonly initialSession?: AuthSessionPayload;
  /** Prefer proxying X-API-Key server-side via custom fetcher instead of embedding keys in browsers. */
  readonly fetcher?: typeof fetch;
  readonly onNodeSelect?: (node: TopologyNode) => void;
  readonly onError?: (error: Error, status?: number) => void;
}

export interface TopologyWidgetHandle {
  refresh: () => Promise<void>;
  destroy: () => void;
}

function resolveTheme(container: HTMLElement, mode: 'dark' | 'light' | 'auto'): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode;
  if (container.closest('.light')) return 'light';
  if (typeof globalThis.matchMedia === 'function') {
    return globalThis.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

const DEFAULT_REFRESH_MS = 30_000;
const DEFERRED_HISTORY_DELAY_MS = 1_500;
const DEFAULT_HISTORY_HOURS: HistoryRangeHours = 24;
type ActiveTab = 'topo' | 'hist' | 'settings';
const HOURS_PER_DAY = 24;
const SECONDS_PER_MINUTE = 60;
const PAD_TWO = 2;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_MODIFIED = 304;
const HTTP_TOO_MANY_REQUESTS = 429;
const WOL_POLL_INTERVAL_MS = 5_000;

export function mountTopologyWidget(
  container: HTMLElement,
  options: TopologyPluginOptions = {}
): TopologyWidgetHandle {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchFn = options.fetcher ?? globalThis.fetch.bind(globalThis);
  let currentRefreshMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_MS;
  let currentThresholdsConfig: ThresholdsConfig | undefined;
  let currentNameOrder: readonly NodeNameSource[] | undefined;
  let settingsPayload: SettingsApiPayload | null = null;
  let cachedLocations: LocationRecord[] = [];
  let locationsLoaded = false;
  const theme = resolveTheme(container, options.theme ?? 'auto');

  const root = hEl(
    'div',
    `sb-topo-root${options.embed ? ' sb-embed' : ''}${theme === 'light' ? ' sb-theme-light' : ''}`
  );
  const CLIENT_ERR_WINDOW_MS = 60_000;
  const CLIENT_ERR_MAX_PER_WINDOW = 10;
  let clientErrWindowStart = 0;
  let clientErrCount = 0;
  let reportingClientError = false;
  const forwardClientError = (
    scope: string,
    message: string,
    stack: string | null = null,
    level: 'error' | 'warn' = 'error'
  ): void => {
    if (destroyed || !isAuthenticated || reportingClientError) return;
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    if (nowMs - clientErrWindowStart >= CLIENT_ERR_WINDOW_MS) {
      clientErrWindowStart = nowMs;
      clientErrCount = 0;
    }
    if (clientErrCount >= CLIENT_ERR_MAX_PER_WINDOW) return;
    clientErrCount += 1;
    reportingClientError = true;
    void requestReportClientError(fetchFn, baseUrl, {
      level,
      scope,
      message,
      stack,
      context: JSON.stringify({ url: globalThis.location?.pathname ?? '/' })
    }).finally(() => {
      reportingClientError = false;
    });
  };
  const toasts = createToastHost(root, {
    onErrorReport: (opts: ToastOptions) => {
      const msg = opts.message ? `${opts.title}: ${opts.message}` : opts.title;
      forwardClientError(opts.scope ?? 'ui:toast', msg, null, 'error');
    }
  });
  const globalTooltips = installGlobalTitleTooltips(root);
  const onWindowError = (ev: ErrorEvent): void => {
    const err = ev.error instanceof Error ? ev.error : null;
    forwardClientError(
      'window',
      err?.message ?? ev.message ?? 'Uncaught error',
      err?.stack ?? null
    );
  };
  const onWindowUnhandledRejection = (ev: PromiseRejectionEvent): void => {
    const reason = ev.reason;
    const message = reason instanceof Error ? reason.message : String(reason);
    const stack = reason instanceof Error ? (reason.stack ?? null) : null;
    forwardClientError('window:promise', message, stack);
  };
  globalThis.window?.addEventListener('error', onWindowError);
  globalThis.window?.addEventListener('unhandledrejection', onWindowUnhandledRejection);
  const header = hEl('header', 'sb-header');
  const headerLeft = hEl('div', 'sb-header-left');

  const BTN_ICON_SIZE = 13;
  const createHeaderIconBtn = (
    id: string,
    label: string,
    icon: Parameters<typeof createFaIconSvg>[0],
    extraClass = ''
  ): HTMLButtonElement => {
    const btn = hEl(
      'button',
      extraClass ? `sb-btn sb-btn-icon ${extraClass}` : 'sb-btn sb-btn-icon'
    );
    btn.id = id;
    btn.type = 'button';
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
    const svg = createFaIconSvg(icon, { size: BTN_ICON_SIZE });
    svg.setAttribute('aria-hidden', 'true');
    btn.appendChild(svg);
    return btn;
  };
  const setRefreshBtnIdle = (btn: HTMLButtonElement): void => {
    btn.setAttribute('aria-label', 'Refrescar');
    btn.setAttribute('title', 'Refrescar');
  };
  const refreshBtn = createHeaderIconBtn('sb-btn-refresh', 'Refrescar', FA_UI_ICONS.refresh);
  const fitBtn = createHeaderIconBtn('sb-btn-fit', 'Centrar todo', FA_UI_ICONS.crosshairs);
  const titleWrap = hEl(
    'div',
    'sb-title-wrap',
    `Topología de Red - ${options.siteName ?? 'Homelab'}`
  );

  const tabs = hEl('div', 'sb-tabs');
  const tabTopo = createHeaderIconBtn(
    'sb-tab-topo',
    'Topología',
    FA_UI_ICONS.diagramProject,
    'sb-active'
  );
  tabTopo.setAttribute('aria-pressed', 'true');
  const tabHist = createHeaderIconBtn('sb-tab-hist', 'Histórico', FA_UI_ICONS.chartLine);
  tabHist.setAttribute('aria-pressed', 'false');
  const tabSettings = createHeaderIconBtn('sb-tab-settings', 'Configuración', FA_UI_ICONS.gear);
  tabSettings.setAttribute('aria-pressed', 'false');
  tabs.append(tabTopo, tabHist, tabSettings);

  const expandLabel = hEl('label', 'sb-toggle-opt');
  const expandChk = hEl('input');
  expandChk.id = 'sb-chk-expand-all';
  expandChk.type = 'checkbox';
  expandLabel.append(expandChk, globalThis.document.createTextNode('Expandir hosts'));

  const earLabel = hEl('label', 'sb-toggle-opt');
  const earChk = hEl('input');
  earChk.id = 'sb-chk-status-ear';
  earChk.type = 'checkbox';
  earChk.checked = true;
  earLabel.append(earChk, globalThis.document.createTextNode('Mostrar estados'));

  const authBadge = hEl('span', 'sb-auth-badge');
  authBadge.id = 'sb-auth-badge';
  authBadge.hidden = true;
  const loginBtn = hEl('button', 'sb-btn sb-btn-login', 'Iniciar sesión');
  loginBtn.id = 'sb-btn-login';
  loginBtn.type = 'button';
  loginBtn.hidden = true;
  const logoutBtn = hEl('button', 'sb-btn sb-btn-logout', 'Salir');
  logoutBtn.id = 'sb-btn-logout';
  logoutBtn.type = 'button';
  logoutBtn.hidden = true;

  headerLeft.append(
    refreshBtn,
    fitBtn,
    titleWrap,
    tabs,
    expandLabel,
    earLabel,
    authBadge,
    loginBtn,
    logoutBtn
  );
  const statusBar = hEl('div', 'sb-status-row');
  header.append(headerLeft, statusBar);

  const main = hEl('main', 'sb-main');
  const topoView = hEl('div', 'sb-topo-view');
  const topLeftStack = hEl('div', 'sb-top-left-stack');
  const searchPanel = createSearchPanel({
    onQueryChange: (q) => handleSearchQuery(q),
    onNavigate: (delta) => navigateSearch(delta)
  });
  const legendPanel = createLegendPanel(DEFAULT_LEGEND_ITEMS, {
    storageKey: `sb_legend_collapsed:${baseUrl}`
  });
  topLeftStack.append(searchPanel.element, legendPanel.element);
  const svg = svgEl('svg', { class: 'sb-svg', viewBox: '0 0 1320 760' });
  topoView.append(topLeftStack, svg);

  const histView = hEl('div', 'sb-hist-view');
  const histToolbar = hEl('div', 'sb-hist-toolbar');
  const histFilter = globalThis.document.createElement('input');
  histFilter.id = 'sb-hist-filter';
  histFilter.name = 'sb-hist-filter';
  histFilter.type = 'search';
  histFilter.className = 'sb-hist-filter';
  histFilter.placeholder = 'Filtrar gráficas por nombre, IP o puerto...';
  histFilter.setAttribute('aria-label', 'Filtrar gráficas de historial');
  const histSwitchSelect = globalThis.document.createElement('select');
  histSwitchSelect.id = 'sb-hist-switch-select';
  histSwitchSelect.name = 'sb-hist-switch-select';
  histSwitchSelect.className = 'sb-hist-switch-select';
  histSwitchSelect.setAttribute('aria-label', 'Filtrar por switch');
  const ALL_DEVICES_LABEL = 'Todos los equipos';
  const makeAllDevicesOption = (): HTMLOptionElement => {
    const opt = globalThis.document.createElement('option');
    opt.value = '';
    opt.textContent = ALL_DEVICES_LABEL;
    return opt;
  };
  histSwitchSelect.appendChild(makeAllDevicesOption());
  const histRangeSelect = globalThis.document.createElement('select');
  histRangeSelect.id = 'sb-hist-range';
  histRangeSelect.name = 'history_range';
  histRangeSelect.className = 'sb-hist-range';
  histRangeSelect.setAttribute('aria-label', 'Rango temporal de histórico');
  histToolbar.append(histFilter, histSwitchSelect, histRangeSelect);
  const charts = hEl('div', 'sb-chart-grid');
  const histLoadingRegion = createLoadingRegion({ label: 'Cargando histórico…' });
  const histSkeleton = hEl('div', 'sb-skeleton-chart-grid sb-skeleton-wrap');
  histSkeleton.setAttribute('aria-hidden', 'true');
  histSkeleton.hidden = true;
  histSkeleton.append(
    createSkeletonBlock('sb-skeleton-chart'),
    createSkeletonBlock('sb-skeleton-chart'),
    createSkeletonBlock('sb-skeleton-chart')
  );
  histView.append(
    histLoadingRegion.announcer,
    histLoadingRegion.syncSlot,
    histToolbar,
    histSkeleton,
    charts
  );

  const tooltip = hEl('div', 'sb-tooltip');
  const detailPanel = hEl('aside', 'sb-detail-panel');
  detailPanel.setAttribute('aria-label', 'Detalle del nodo');

  let layoutReady = false;
  let cachedTopoSize: { w: number; h: number } | null = null;
  const invalidateTopoSize = (): void => {
    cachedTopoSize = null;
  };
  let alertsLayoutRafId: number | null = null;
  const syncAlertsLayout = (collapsed: boolean): void => {
    main.classList.toggle('sb-alerts-open', !collapsed);
    main.classList.toggle('sb-alerts-collapsed', collapsed);
    invalidateTopoSize();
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
  let searchQuery = '';
  let searchMatches: string[] = [];
  let searchIndex = -1;

  const applySearchHighlight = (): void => {
    const hasQuery = searchQuery.trim().length > 0;
    const matchSet = new Set(searchMatches);
    const activeId = searchIndex >= 0 ? searchMatches[searchIndex] : undefined;
    const nodes = svg.querySelectorAll<SVGGElement>('.sb-layer-nodes > g[data-node-id]');
    for (const el of nodes) {
      const id = el.getAttribute('data-node-id');
      if (!id) continue;
      const isMatch = hasQuery && matchSet.has(id);
      const isActive = hasQuery && id === activeId;
      el.classList.toggle('sb-search-match', isMatch);
      el.classList.toggle('sb-search-active', isActive);
      el.classList.toggle('sb-search-dim', hasQuery && !isMatch);
    }
    searchPanel.setMatchState(searchIndex, searchMatches.length);
  };

  const focusSearchMatch = (index: number): void => {
    if (searchMatches.length === 0 || !lastData) return;
    const len = searchMatches.length;
    searchIndex = ((index % len) + len) % len;
    const nodeId = searchMatches[searchIndex];
    if (!nodeId) return;
    let pos = lastPositions.get(nodeId);
    if (!pos) {
      expandAncestors(nodeId, lastData);
      const inc = lastIncomingLink.get(nodeId);
      if (inc && collapsedArpParents.has(inc.source)) {
        toggleArpCollapsed(inc.source);
      }
      renderGraph(lastData);
      pos = lastPositions.get(nodeId);
    }
    applySearchHighlight();
    if (pos) {
      vb = centerViewBoxOnPoint(vb, pos.x, pos.y);
      userMoved = true;
      applyVbNow();
      scheduleSaveVb();
    }
  };

  const handleSearchQuery = (query: string): void => {
    searchQuery = query;
    if (!lastData || !query.trim()) {
      searchMatches = [];
      searchIndex = -1;
      applySearchHighlight();
      return;
    }
    searchMatches = findMatchingNodeIds(lastData.nodes ?? [], lastIncomingLink, query);
    searchIndex = searchMatches.length > 0 ? 0 : -1;
    applySearchHighlight();
  };

  const navigateSearch = (delta: -1 | 1): void => {
    if (searchMatches.length === 0) return;
    focusSearchMatch(searchIndex + delta);
  };

  let lastDetailHistoryKey: { nodeId: string; historyRef: HistoryPayload } | null = null;
  const syncDetailHistoryCharts = (node: TopologyNode, force = false): void => {
    if (!lastHistory) return;
    if (
      !force &&
      lastDetailHistoryKey?.nodeId === node.id &&
      lastDetailHistoryKey.historyRef === lastHistory
    ) {
      return;
    }
    const rendered = renderNodeHistoryCharts(
      detailPanel,
      node,
      lastHistory,
      currentThresholdsConfig
    );
    if (rendered) {
      lastDetailHistoryKey = { nodeId: node.id, historyRef: lastHistory };
    }
  };

  const closeDetailPanel = (): void => {
    const hadSelection = selectedNodeId !== null;
    selectedNodeId = null;
    lastDetailHistoryKey = null;
    detailPanel.style.display = 'none';
    main.classList.remove('sb-detail-open');
    if (hadSelection) syncSelectionAura(svg, null, lastNodeById, showStatusEar);
  };

  let activeTab: ActiveTab = 'topo';

  const showTopoTab = (): void => {
    activeTab = 'topo';
    pendingHistDeviceId = null;
    tabTopo.classList.add('sb-active');
    tabHist.classList.remove('sb-active');
    tabSettings.classList.remove('sb-active');
    tabTopo.setAttribute('aria-pressed', 'true');
    tabHist.setAttribute('aria-pressed', 'false');
    tabSettings.setAttribute('aria-pressed', 'false');
    main.classList.remove('sb-settings-open');
    topoView.style.display = 'block';
    histView.style.display = 'none';
    settingsPanel.element.style.display = 'none';
  };

  let hoveredNodeId: string | null = null;
  let lastHoverPos: { readonly clientX: number; readonly clientY: number } | null = null;

  const clearHoveredTooltip = (): void => {
    hoveredNodeId = null;
    lastHoverPos = null;
    cancelTooltip(tooltip);
  };

  const showHistTab = (): void => {
    activeTab = 'hist';
    closeDetailPanel();
    clearHoveredTooltip();
    tabHist.classList.add('sb-active');
    tabTopo.classList.remove('sb-active');
    tabSettings.classList.remove('sb-active');
    tabHist.setAttribute('aria-pressed', 'true');
    tabTopo.setAttribute('aria-pressed', 'false');
    tabSettings.setAttribute('aria-pressed', 'false');
    main.classList.remove('sb-settings-open');
    topoView.style.display = 'none';
    histView.style.display = 'block';
    settingsPanel.element.style.display = 'none';
    if (lastHistory && (renderedHistoryRef !== lastHistory || pendingHistDeviceId !== null)) {
      renderHistoryViewIfVisible(lastHistory);
    }
    void fetchHistory();
  };

  const showSettingsTab = (): void => {
    activeTab = 'settings';
    pendingHistDeviceId = null;
    closeDetailPanel();
    clearHoveredTooltip();
    tabSettings.classList.add('sb-active');
    tabTopo.classList.remove('sb-active');
    tabHist.classList.remove('sb-active');
    tabSettings.setAttribute('aria-pressed', 'true');
    tabTopo.setAttribute('aria-pressed', 'false');
    tabHist.setAttribute('aria-pressed', 'false');
    main.classList.add('sb-settings-open');
    topoView.style.display = 'none';
    histView.style.display = 'none';
    settingsPanel.element.style.display = 'block';
    if (settingsPayload && settingsPanelSyncedPayload !== settingsPayload) {
      settingsPanel.update(settingsPayload, false);
      settingsPanelSyncedPayload = settingsPayload;
    }
    if (!settingsPayload && isAdminRole()) void fetchSettings();
    if (isAdminRole() && !locationsLoaded) {
      void ensureLocationsLoaded();
    }
    if (isAuthenticated && telegramMePayload === null) {
      void fetchTelegramMe();
    } else if (isAuthenticated && telegramMePayload !== null) {
      syncTelegramViews();
    }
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

  let detailMutationInFlight = false;
  let fastScanTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredHistoryTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredHistoryIdleId: number | null = null;

  const cancelDeferredHistory = (): void => {
    if (deferredHistoryTimer !== null) {
      clearTimeout(deferredHistoryTimer);
      deferredHistoryTimer = null;
    }
    if (deferredHistoryIdleId !== null && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(deferredHistoryIdleId);
      deferredHistoryIdleId = null;
    }
  };

  const scheduleDeferredHistory = (): void => {
    if (destroyed || activeLoginView !== null || lastHistory !== null) return;
    cancelDeferredHistory();
    const run = (): void => {
      deferredHistoryTimer = null;
      deferredHistoryIdleId = null;
      if (!destroyed && activeLoginView === null && lastHistory === null) {
        void fetchHistory();
      }
    };
    deferredHistoryTimer = setTimeout(() => {
      deferredHistoryTimer = null;
      if (destroyed || activeLoginView !== null || lastHistory !== null) return;
      if (typeof globalThis.requestIdleCallback === 'function') {
        deferredHistoryIdleId = globalThis.requestIdleCallback(run, { timeout: 1000 });
        return;
      }
      run();
    }, DEFERRED_HISTORY_DELAY_MS);
  };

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

  let currentRole: AuthRole | null = null;
  let currentUsername: string | null = null;
  let publicViewerEnabled = false;
  let isAuthenticated = false;
  let activeLoginView: LoginViewHandle | null = null;
  let authBootErrorBox: HTMLElement | null = null;
  let telegramMePayload: TelegramMePayload | null = null;
  let telegramFetchSeq = 0;
  let telegramInFlight: Promise<void> | null = null;

  const isAdminRole = (): boolean => currentRole === 'admin';

  const stopTimers = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (fastScanTimer !== null) {
      clearTimeout(fastScanTimer);
      fastScanTimer = null;
    }
    cancelDeferredHistory();
    clearWolPollTimer();
  };

  const applyAuthRoleUi = (): void => {
    const admin = isAdminRole();
    refreshBtn.hidden = !admin;
    tabSettings.hidden = !isAuthenticated;
    settingsPanel.setAuthenticated(isAuthenticated);
    settingsPanel.setRole(admin);
    if (!isAuthenticated && main.classList.contains('sb-settings-open')) {
      showTopoTab();
    }
    if (isAuthenticated && currentRole) {
      authBadge.hidden = false;
      authBadge.className = `sb-auth-badge ${admin ? 'sb-role-badge-admin' : 'sb-role-badge-viewer'}`;
      const roleText = admin ? 'Admin' : 'Solo lectura';
      authBadge.textContent = currentUsername ? `${currentUsername} · ${roleText}` : roleText;
      loginBtn.hidden = true;
      logoutBtn.hidden = false;
    } else if (publicViewerEnabled && currentRole === 'viewer') {
      authBadge.hidden = false;
      authBadge.className = 'sb-auth-badge sb-role-badge-viewer';
      authBadge.textContent = 'Solo lectura';
      loginBtn.hidden = false;
      logoutBtn.hidden = true;
    } else {
      authBadge.hidden = true;
      loginBtn.hidden = true;
      logoutBtn.hidden = true;
    }
  };

  const clearAuthErrorBox = (): void => {
    authBootErrorBox?.remove();
    authBootErrorBox = null;
  };

  const unmountLoginView = (): void => {
    if (activeLoginView) {
      activeLoginView.destroy();
      activeLoginView = null;
    }
  };

  const clearTelegramState = (): void => {
    telegramMePayload = null;
    telegramFetchSeq += 1;
    telegramInFlight = null;
    usersPanel.reset();
    errorsPanel.reset();
    movesPanel.reset();
    telegramLogsPanel.reset();
    settingsPanel.resetTelegramState();
    settingsPanel.resetUsersState();
    settingsPanel.resetErrorsState();
    settingsPanel.resetMovesState();
    settingsPanel.resetTelegramLogsState();
    setDetailTelegramLoading(detailPanel, 'idle');
    destroyDetailPanel(detailPanel);
  };

  const resetAuthState = (): void => {
    lastEtag = null;
    historyEtags.clear();
    historyByHours.clear();
    isAuthenticated = false;
    currentUsername = null;
    currentRole = null;
    clearTelegramState();
  };

  const syncSelectOptionsIfChanged = (
    select: HTMLSelectElement,
    nextOptions: ReadonlyArray<{ readonly value: string; readonly label: string }>
  ): void => {
    const cur = select.options;
    if (
      cur.length === nextOptions.length &&
      nextOptions.every((o, i) => cur[i]?.value === o.value && cur[i]?.textContent === o.label)
    ) {
      return;
    }
    select.textContent = '';
    for (const item of nextOptions) {
      const opt = globalThis.document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      select.appendChild(opt);
    }
  };

  const syncTelegramViews = (): void => {
    if (destroyed) return;
    if (activeTab === 'settings') {
      settingsPanel.updateTelegram(telegramMePayload, lastData?.nodes ?? [], lastData?.links ?? []);
    }
    if (selectedNodeId !== null && lastData) {
      const target = lastNodeById.get(selectedNodeId);
      if (target) {
        const unsavedCount =
          target.type === 'router'
            ? countUnsavedDescendantsForRouter(
                lastData.nodes ?? [],
                lastData.links ?? [],
                target.id
              )
            : 0;
        renderSelectedDetail(target, lastIncomingLink.get(target.id), unsavedCount);
      }
    }
  };

  const fetchTelegramMe = async (): Promise<void> => {
    if (!isAuthenticated || destroyed) return;
    if (telegramInFlight) return telegramInFlight;
    telegramFetchSeq += 1;
    const seq = telegramFetchSeq;
    const loadingState = telegramMePayload === null ? 'initial' : 'refreshing';
    settingsPanel.setTelegramLoading(loadingState);
    setDetailTelegramLoading(detailPanel, loadingState);
    const run = (async (): Promise<void> => {
      try {
        const data = await fetchTelegramMeApi(fetchFn, baseUrl);
        if (seq !== telegramFetchSeq || destroyed || !isAuthenticated) return;
        telegramMePayload = data;
        settingsPanel.setTelegramLoading('idle');
        setDetailTelegramLoading(detailPanel, 'idle');
        syncTelegramViews();
      } catch (err: unknown) {
        if (seq !== telegramFetchSeq || destroyed || !isAuthenticated) return;
        setDetailTelegramLoading(detailPanel, 'idle');
        if (err instanceof HttpError && err.status === HTTP_UNAUTHORIZED) {
          settingsPanel.setTelegramLoading('idle');
          handleUnauthorizedResponse();
          return;
        }
        const msg =
          err instanceof Error ? err.message : 'Error al cargar la configuración de Telegram.';
        settingsPanel.setTelegramError(msg);
      } finally {
        if (seq === telegramFetchSeq) telegramInFlight = null;
      }
    })();
    telegramInFlight = run;
    return run;
  };

  const applyTelegramMutation = async (
    run: () => Promise<TelegramMePayload>
  ): Promise<TelegramMePayload | null> => {
    if (!isAuthenticated) return null;
    const next = await run();
    if (!destroyed && isAuthenticated) {
      telegramMePayload = next;
      syncTelegramViews();
    }
    return next;
  };

  const saveTelegramSettings = async (
    patch: UserTelegramSettingsPatch
  ): Promise<TelegramMePayload | null> => {
    try {
      const next = await applyTelegramMutation(() =>
        saveTelegramSettingsApi(fetchFn, baseUrl, patch)
      );
      if (next) toasts.show({ tone: 'ok', title: 'Configuración de Telegram guardada' });
      return next;
    } catch (err: unknown) {
      toasts.show({
        tone: 'error',
        title: 'Error al guardar Telegram',
        message: err instanceof Error ? err.message : undefined
      });
      throw err;
    }
  };

  const sendTelegramTest = async (
    body: TelegramTestBody
  ): Promise<TelegramTestResult & { readonly error?: string }> => {
    if (!isAuthenticated) return { ok: false, error: 'Sesión no iniciada.' };
    try {
      const res = await sendTelegramTestApi(fetchFn, baseUrl, body);
      if (res.ok) {
        toasts.show({ tone: 'ok', title: 'Mensaje de prueba enviado' });
      } else {
        toasts.show({
          tone: 'error',
          title: 'Error al enviar prueba',
          message: res.error
        });
      }
      return res;
    } catch (err: unknown) {
      toasts.show({
        tone: 'error',
        title: 'Error al enviar prueba',
        message: err instanceof Error ? err.message : undefined
      });
      throw err;
    }
  };

  const saveTelegramNodeAlerts = async (
    nodeId: string,
    alerts: TelegramNodeAlertModeMap
  ): Promise<TelegramMePayload | null> => {
    try {
      const next = await applyTelegramMutation(() =>
        saveNodeTelegramAlertsApi(fetchFn, baseUrl, nodeId, alerts)
      );
      if (next) toasts.show({ tone: 'ok', title: 'Alertas de Telegram guardadas' });
      return next;
    } catch (err: unknown) {
      toasts.show({
        tone: 'error',
        title: 'Error al guardar alertas',
        message: err instanceof Error ? err.message : undefined
      });
      throw err;
    }
  };

  const saveTelegramBulkAlerts = async (
    body: BulkTelegramBody
  ): Promise<TelegramMePayload | null> => {
    try {
      const next = await applyTelegramMutation(() =>
        saveBulkTelegramAlertsApi(fetchFn, baseUrl, body)
      );
      if (next) toasts.show({ tone: 'ok', title: 'Suscripciones actualizadas' });
      return next;
    } catch (err: unknown) {
      toasts.show({
        tone: 'error',
        title: 'Error en actualización masiva',
        message: err instanceof Error ? err.message : undefined
      });
      throw err;
    }
  };

  const syncHistoryRangeOptions = (retentionDays: number | null): void => {
    const allowed =
      retentionDays === null
        ? [...HISTORY_RANGE_OPTIONS_HOURS]
        : HISTORY_RANGE_OPTIONS_HOURS.filter(
            (h) =>
              h <= Math.max(DEFAULT_HISTORY_HOURS, retentionDays * HOURS_PER_DAY) ||
              h === DEFAULT_HISTORY_HOURS
          );
    const optionsList = allowed.length > 0 ? allowed : [DEFAULT_HISTORY_HOURS];
    if (retentionDays !== null && !optionsList.includes(activeHistoryHours)) {
      activeHistoryHours = DEFAULT_HISTORY_HOURS;
      writeLocalTopologyPrefs(baseUrl, { history_hours: activeHistoryHours });
    }
    syncSelectOptionsIfChanged(
      histRangeSelect,
      optionsList.map((h) => ({ value: String(h), label: formatRangeLabel(h) }))
    );
    histRangeSelect.value = String(activeHistoryHours);
  };

  const showAuthBootError = (message: string): void => {
    stopTimers();
    unmountLoginView();
    clearAuthErrorBox();
    header.hidden = true;
    main.hidden = true;
    const box = hEl('main', 'sb-login-root sb-login-single');
    const card = hEl('div', 'sb-login-form-wrap');
    card.appendChild(hEl('h1', 'sb-login-title', 'No se pudo verificar la sesión'));
    const alertEl = hEl('div', 'sb-login-alert', message);
    alertEl.setAttribute('role', 'alert');
    const retryBtn = hEl('button', 'sb-login-submit', 'Reintentar');
    retryBtn.id = 'sb-auth-retry';
    retryBtn.type = 'button';
    retryBtn.addEventListener(
      'click',
      () => {
        void bootstrapAuth();
      },
      { once: true }
    );
    card.append(alertEl, retryBtn);
    box.appendChild(card);
    root.appendChild(box);
    authBootErrorBox = box;
  };

  const handleLoginSubmit = async (username: string, password: string): Promise<void> => {
    try {
      const res = await fetchFn(`${baseUrl}/topology/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      if (res.status === HTTP_TOO_MANY_REQUESTS) {
        let retrySec: number | null = null;
        try {
          const body = (await res.json()) as { retry_after_sec?: number };
          if (typeof body.retry_after_sec === 'number') retrySec = body.retry_after_sec;
        } catch {
          // Keep generic rate-limit copy
        }
        if (retrySec !== null) {
          const totalSec = Math.max(0, Math.ceil(retrySec));
          const mins = String(Math.floor(totalSec / SECONDS_PER_MINUTE));
          const secs = String(totalSec % SECONDS_PER_MINUTE).padStart(PAD_TWO, '0');
          activeLoginView?.setError(
            `Demasiados intentos. Esperá ${mins}:${secs} antes de volver a intentar.`
          );
        } else {
          activeLoginView?.setError('Demasiados intentos. Esperá unos minutos.');
        }
        return;
      }
      if (res.status === HTTP_UNAUTHORIZED) {
        activeLoginView?.setError('Usuario o contraseña incorrectos. Verificá tus credenciales.');
        return;
      }
      if (!res.ok) {
        activeLoginView?.setError('No se pudo conectar con el servidor. Intentá nuevamente.');
        return;
      }
      const session = (await res.json()) as AuthSessionPayload;
      if (!destroyed) {
        enterAppWithSession(session);
      }
    } catch {
      activeLoginView?.setError('No se pudo conectar con el servidor. Intentá nuevamente.');
    }
  };

  const showLoginScreen = (notice?: string): void => {
    stopTimers();
    clearAuthErrorBox();
    unmountLoginView();
    clearHoveredTooltip();
    destroyDetailPanel(detailPanel);
    closeDetailPanel();
    header.hidden = true;
    main.hidden = true;
    activeLoginView = createLoginView({
      siteName: options.siteName ?? 'Homelab',
      embed: Boolean(options.embed),
      publicViewerEnabled,
      initialNotice: notice,
      onSubmit: handleLoginSubmit,
      onCancelToViewer: publicViewerEnabled
        ? () => {
            unmountLoginView();
            header.hidden = false;
            main.hidden = false;
            if (isAuthenticated) clearTelegramState();
            currentRole = 'viewer';
            isAuthenticated = false;
            currentUsername = null;
            applyAuthRoleUi();
            if (lastData) renderGraph(lastData, true);
            rearmPollTimer(currentRefreshMs);
            void fetchTopology();
          }
        : undefined
    });
    root.appendChild(activeLoginView.element);
    activeLoginView.focus();
  };

  const handleUnauthorizedResponse = (): void => {
    resetAuthState();
    showLoginScreen('Tu sesión caducó. Iniciá sesión para continuar.');
  };

  const handleForbiddenDowngrade = async (): Promise<void> => {
    if (!publicViewerEnabled) return;
    try {
      const res = await fetchFn(`${baseUrl}/topology/auth/session`);
      if (!res.ok) return;
      const session = (await res.json()) as AuthSessionPayload;
      if (destroyed) return;
      const wasAdmin = isAdminRole();
      const wasAuthenticated = isAuthenticated;
      isAuthenticated = session.authenticated;
      currentRole = session.authenticated ? session.role : 'viewer';
      currentUsername = session.authenticated ? session.username : null;
      if (wasAuthenticated && !isAuthenticated) clearTelegramState();
      if (wasAdmin && !isAdminRole()) {
        movesPanel.reset();
        settingsPanel.resetErrorsState();
        settingsPanel.resetMovesState();
      }
      applyAuthRoleUi();
      if (wasAdmin && !isAdminRole()) {
        reportError(new Error('Tu sesión pasó a modo solo lectura.'), HTTP_FORBIDDEN);
        authBadge.title = 'Tu sesión caducó. Modo solo lectura activo.';
      }
      if (lastData) renderGraph(lastData, true);
    } catch {
      // Ignore transient network errors during role check
    }
  };

  const bootstrapInitialData = async (): Promise<void> => {
    const [, topoRes] = await Promise.allSettled([fetchSettings(true), fetchTopologyData()]);
    if (destroyed || activeLoginView !== null) return;
    if (topoRes.status === 'fulfilled' && topoRes.value) {
      renderGraph(topoRes.value);
    }
    scheduleDeferredHistory();
  };

  const enterAppWithSession = (session: AuthSessionPayload): void => {
    clearAuthErrorBox();
    unmountLoginView();
    const nextUser = session.authenticated ? session.username : null;
    if (
      (currentUsername !== null && currentUsername !== nextUser) ||
      (isAuthenticated && !session.authenticated)
    ) {
      clearTelegramState();
    }
    publicViewerEnabled = session.public_viewer_enabled;
    isAuthenticated = session.authenticated;
    currentRole = session.authenticated
      ? session.role
      : session.public_viewer_enabled
        ? 'viewer'
        : null;
    currentUsername = nextUser;
    header.hidden = false;
    main.hidden = false;
    applyAuthRoleUi();
    rearmPollTimer(currentRefreshMs);
    if (lastData) renderGraph(lastData, true);
    void bootstrapInitialData();
  };

  const bootstrapAuth = async (): Promise<void> => {
    if (destroyed) return;
    if (options.initialSession) {
      publicViewerEnabled = options.initialSession.public_viewer_enabled;
      if (options.initialSession.authenticated || options.initialSession.public_viewer_enabled) {
        enterAppWithSession(options.initialSession);
        return;
      }
      showLoginScreen();
      return;
    }
    try {
      const res = await fetchFn(`${baseUrl}/topology/auth/session`);
      if (!res.ok) {
        showAuthBootError(`No se pudo verificar la sesión (HTTP ${String(res.status)}).`);
        return;
      }
      const session = (await res.json()) as AuthSessionPayload;
      if (destroyed) return;
      publicViewerEnabled = session.public_viewer_enabled;
      if (session.authenticated || session.public_viewer_enabled) {
        enterAppWithSession(session);
        return;
      }
      showLoginScreen();
    } catch {
      if (!destroyed) {
        showAuthBootError('Error de conexión al verificar la sesión.');
      }
    }
  };

  const runNodeMutation = async (
    nodeId: string,
    path: string,
    payload: Record<string, unknown>,
    errorLabel: string,
    removeIfMissing: boolean,
    method: 'PUT' | 'POST' | 'DELETE' = 'PUT'
  ): Promise<boolean> => {
    detailMutationInFlight = true;
    try {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.status === HTTP_UNAUTHORIZED) {
        handleUnauthorizedResponse();
        return false;
      }
      if (res.status === HTTP_FORBIDDEN) {
        void handleForbiddenDowngrade();
      }
      if (!res.ok) {
        reportError(new Error(`HTTP ${String(res.status)} ${errorLabel}`), res.status);
        return false;
      }
      const etag = res.headers.get('ETag');
      const body = (await res.json()) as { topology?: TopologyPayload; etag?: string };
      if (body.topology && !destroyed) {
        topologyApplySeq += 1;
        if (etag) lastEtag = etag;
        else if (body.etag) lastEtag = body.etag;
        // Clear before renderGraph so the detail panel refreshes with confirmed server state
        detailMutationInFlight = false;
        const stillExists = body.topology.nodes.some((n) => n.id === nodeId);
        const selectedStillExists =
          selectedNodeId !== null && body.topology.nodes.some((n) => n.id === selectedNodeId);
        if (
          (removeIfMissing && !stillExists && selectedNodeId === nodeId) ||
          (selectedNodeId !== null && !selectedStillExists)
        ) {
          closeDetailPanel();
        }
        renderGraph(body.topology, selectedNodeId === nodeId);
      } else {
        if (etag) lastEtag = etag;
        else if (body.etag) lastEtag = body.etag;
      }
      return true;
    } catch (err) {
      reportError(err);
      return false;
    } finally {
      detailMutationInFlight = false;
    }
  };

  const getNodeLabel = (nodeId: string): string => {
    const node = lastNodeById.get(nodeId);
    if (node && node.name.trim().length > 0) return node.name;
    return 'el equipo';
  };

  const saveNodeState = async (
    nodeId: string,
    saved: boolean,
    alertMode: AlertMode
  ): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-state',
      { id: nodeId, saved, alert_mode: alertMode },
      'updating node trust and alert state',
      true
    );
    if (!ok) toasts.show({ tone: 'error', title: 'No se pudo guardar el estado del nodo' });
    return ok;
  };

  const saveNodeCustomName = async (
    nodeId: string,
    customName: string | null
  ): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-custom-name',
      { id: nodeId, custom_name: customName },
      'updating node custom name',
      false
    );
    if (ok) {
      toasts.show({
        tone: 'ok',
        title: customName ? 'Nombre local guardado' : 'Nombre local quitado'
      });
    } else {
      toasts.show({ tone: 'error', title: 'No se pudo guardar el nombre local' });
    }
    return ok;
  };

  const saveNodeNameSource = async (
    nodeId: string,
    nameSource: NodeNamePreference
  ): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-name-source',
      { id: nodeId, name_source: nameSource },
      'updating node name source',
      false
    );
    if (ok) {
      toasts.show({ tone: 'ok', title: 'Origen del nombre actualizado' });
    } else {
      toasts.show({ tone: 'error', title: 'No se pudo cambiar el origen del nombre' });
    }
    return ok;
  };

  const saveNodeIgnoreLabelDrift = async (nodeId: string, ignore: boolean): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-ignore-label-drift',
      { id: nodeId, ignore_label_drift: ignore },
      'updating label drift ignore setting',
      false
    );
    if (ok) {
      toasts.show({
        tone: 'ok',
        title: ignore ? 'Desincronización de etiqueta ignorada' : 'Alerta de etiqueta reactivada'
      });
    } else {
      toasts.show({ tone: 'error', title: 'No se pudo actualizar la preferencia' });
    }
    return ok;
  };

  const saveNodeHypervisor = async (
    nodeId: string,
    hypervisorName: string | null,
    notes: string | null
  ): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-hypervisor',
      { id: nodeId, hypervisor_name: hypervisorName, notes },
      'updating node hypervisor metadata',
      false
    );
    if (ok) toasts.show({ tone: 'ok', title: 'Hipervisor actualizado' });
    else toasts.show({ tone: 'error', title: 'No se pudo guardar el hipervisor' });
    return ok;
  };

  const linkNodeMac = async (nodeId: string, mac: string): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-identity',
      { id: nodeId, mac },
      'linking secondary MAC',
      false
    );
    if (ok) toasts.show({ tone: 'ok', title: 'MAC vinculada' });
    else toasts.show({ tone: 'error', title: 'No se pudo vincular la MAC' });
    return ok;
  };

  const unlinkNodeMac = async (nodeId: string, mac: string): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-identity',
      { id: nodeId, mac },
      'unlinking secondary MAC',
      false,
      'DELETE'
    );
    if (ok) toasts.show({ tone: 'ok', title: 'MAC desvinculada' });
    else toasts.show({ tone: 'error', title: 'No se pudo desvincular la MAC' });
    return ok;
  };

  const saveRouterIntruderPolicy = async (
    nodeId: string,
    detectIntruders: boolean
  ): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/router-intruder-policy',
      { id: nodeId, detect_intruders: detectIntruders },
      'updating router intruder policy',
      false
    );
    if (!ok) toasts.show({ tone: 'error', title: 'No se pudo actualizar la política de intrusos' });
    return ok;
  };

  const approveNodeDescription = async (nodeId: string): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node/approve-description',
      { id: nodeId },
      'approving node host description',
      false,
      'POST'
    );
    if (!ok) toasts.show({ tone: 'error', title: 'No se pudo aprobar la nueva descripción' });
    return ok;
  };

  const wolStates = new Map<string, WolUiState>();
  const wolDeadlines = new Map<string, number>();
  let wolPollTimer: ReturnType<typeof setTimeout> | null = null;

  const clearWolPollTimer = (): void => {
    if (wolPollTimer !== null) {
      clearTimeout(wolPollTimer);
      wolPollTimer = null;
    }
  };

  const scheduleWolPoll = (): void => {
    if (destroyed || wolDeadlines.size === 0 || wolPollTimer !== null) return;
    wolPollTimer = setTimeout(() => {
      wolPollTimer = null;
      if (destroyed) return;
      const nowMs = Temporal.Now.instant().epochMilliseconds;
      let timedOut = false;
      for (const [id, deadline] of wolDeadlines) {
        if (nowMs >= deadline) {
          wolDeadlines.delete(id);
          wolStates.set(id, 'timeout');
          toasts.show({
            tone: 'warn',
            title: 'Sin respuesta Wake-on-LAN',
            message: `${getNodeLabel(id)} no respondió tras 4 min.`
          });
          timedOut = true;
        }
      }
      if (timedOut && lastData) renderGraph(lastData);
      if (wolDeadlines.size > 0) {
        void fetchTopology().finally(() => {
          scheduleWolPoll();
        });
      }
    }, WOL_POLL_INTERVAL_MS);
  };

  const syncWolStatesFromTopology = (data: TopologyPayload): void => {
    const byId = new Map((data.nodes ?? []).map((n) => [n.id, n]));
    for (const [id, state] of wolStates.entries()) {
      const node = byId.get(id);
      if (node && isNodeWolOnline(node)) {
        wolDeadlines.delete(id);
        if (state === 'waking' || state === 'sending' || state === 'timeout' || state === 'error') {
          wolStates.set(id, 'online');
          toasts.show({
            tone: 'ok',
            title: 'Equipo en línea',
            message: `${node.name} respondió y ya está activo.`
          });
        } else if (state === 'online') {
          wolStates.delete(id);
        }
      }
    }
    if (wolDeadlines.size === 0) clearWolPollTimer();
  };

  const saveNodeWolEnabled = async (nodeId: string, wolEnabled: boolean): Promise<boolean> => {
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node-wol',
      { id: nodeId, wol_enabled: wolEnabled },
      'updating node Wake-on-LAN state',
      false
    );
    if (!ok) {
      toasts.show({ tone: 'error', title: 'No se pudo actualizar Wake-on-LAN' });
    }
    return ok;
  };

  const sendWolRequest = async (nodeId: string): Promise<WolResult> => {
    wolStates.set(nodeId, 'sending');
    if (lastData) renderGraph(lastData);
    try {
      const res = await fetchFn(`${baseUrl}/topology/node-wol`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: nodeId })
      });
      if (res.status === HTTP_UNAUTHORIZED) {
        handleUnauthorizedResponse();
        throw new WolHttpError(res.status, 'Sesión expirada');
      }
      if (res.status === HTTP_FORBIDDEN) {
        void handleForbiddenDowngrade();
      }
      if (!res.ok) {
        let detail = `HTTP ${String(res.status)}`;
        try {
          const body = (await res.json()) as { detail?: string };
          if (typeof body.detail === 'string' && body.detail.trim()) detail = body.detail;
        } catch {
          // Keep HTTP status message
        }
        wolStates.set(nodeId, 'error');
        toasts.show({
          tone: 'error',
          title: 'Error al enviar WoL',
          message: detail
        });
        if (lastData) renderGraph(lastData);
        throw new WolHttpError(res.status, detail);
      }
      const result = (await res.json()) as WolResult;
      if (result.ok) {
        wolStates.set(nodeId, 'waking');
        wolDeadlines.set(nodeId, Temporal.Now.instant().epochMilliseconds + WOL_WAKE_TIMEOUT_MS);
        scheduleWolPoll();
        toasts.show({
          tone: 'ok',
          title: 'Magic Packet enviado',
          message: `${getNodeLabel(nodeId)} (${result.broadcast_addr}). Esperando encendido…`
        });
      } else {
        wolStates.set(nodeId, 'error');
        toasts.show({
          tone: 'error',
          title: 'Error al enviar WoL',
          message: `El servidor no confirmó el envío para ${getNodeLabel(nodeId)}.`
        });
      }
      if (lastData) renderGraph(lastData);
      return result;
    } catch (err) {
      if (wolStates.get(nodeId) === 'sending') {
        wolStates.set(nodeId, 'error');
        toasts.show({
          tone: 'error',
          title: 'Error al enviar WoL',
          message: err instanceof Error ? err.message : undefined
        });
        if (lastData) renderGraph(lastData);
      }
      throw err;
    }
  };

  const handleWakeNode = (node: TopologyNode): void => {
    void openWolConfirmModal({
      root,
      node,
      onConfirm: sendWolRequest
    });
  };

  const deleteNode = async (nodeId: string): Promise<boolean> => {
    const label = getNodeLabel(nodeId);
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node',
      { id: nodeId },
      'deleting node',
      true,
      'DELETE'
    );
    if (ok) {
      toasts.show({ tone: 'ok', title: 'Nodo eliminado', message: label });
      if (selectedNodeId === nodeId) {
        closeDetailPanel();
      }
    } else {
      toasts.show({ tone: 'error', title: 'No se pudo eliminar el nodo', message: label });
    }
    return ok;
  };

  const ensureLocationsLoaded = async (): Promise<void> => {
    if (locationsLoaded || destroyed) return;
    locationsLoaded = true;
    try {
      const locs = await requestLocations(fetchFn, baseUrl);
      if (destroyed) return;
      cachedLocations = locs;
      settingsPanel.refreshLocations(locs);
      if (selectedNodeId && lastData) {
        const sel = (lastData.nodes ?? []).find((n) => n.id === selectedNodeId);
        if (sel) {
          const inc = (lastData.links ?? []).find((l) => l.target === sel.id);
          renderSelectedDetail(
            sel,
            inc,
            countUnsavedDescendantsForRouter(lastData.nodes ?? [], lastData.links ?? [], sel.id)
          );
        }
      }
    } catch (err: unknown) {
      locationsLoaded = false;
      if (destroyed) return;
      const msg = err instanceof Error ? err.message : 'No se pudieron cargar las ubicaciones.';
      toasts.show({ tone: 'error', title: 'Error al cargar ubicaciones', message: msg });
    }
  };

  const saveNodeLocation = async (nodeId: string, locationId: number | null): Promise<void> => {
    await requestSetNodeLocation(nodeId, locationId, fetchFn, baseUrl);
    if (!destroyed) await fetchTopology();
  };

  const renderSelectedDetail = (
    node: TopologyNode,
    inc: TopologyLink | undefined,
    unsavedCount: number
  ): void => {
    const admin = isAdminRole();
    if (admin && !locationsLoaded) {
      void ensureLocationsLoaded();
    }
    renderDetailPanel(
      detailPanel,
      node,
      inc,
      closeDetailPanel,
      admin ? saveNodeState : undefined,
      admin ? saveNodeCustomName : undefined,
      admin ? saveRouterIntruderPolicy : undefined,
      admin ? deleteNode : undefined,
      admin ? saveNodeHypervisor : undefined,
      unsavedCount,
      currentThresholdsConfig,
      admin ? linkNodeMac : undefined,
      admin ? unlinkNodeMac : undefined,
      {
        readOnly: !admin,
        onNotify: (opts) => {
          toasts.show(opts);
        },
        wolState: wolStates.get(node.id),
        onSaveWolEnabled: admin ? saveNodeWolEnabled : undefined,
        onApproveDescription: admin ? approveNodeDescription : undefined,
        onSaveIgnoreLabelDrift: admin ? saveNodeIgnoreLabelDrift : undefined,
        onSaveNameSource: admin ? saveNodeNameSource : undefined,
        nameOrder: currentNameOrder ?? lastData?.name_order,
        onSaveNodeLocation: admin ? saveNodeLocation : undefined,
        locations: cachedLocations,
        onWakeNode: admin ? handleWakeNode : undefined,
        canConfigureTelegram: isAuthenticated,
        telegramUsername: currentUsername ?? '',
        telegramPayload: telegramMePayload,
        onSaveTelegramNodeAlerts: isAuthenticated ? saveTelegramNodeAlerts : undefined,
        onTelegramLazyLoad: () => {
          void fetchTelegramMe();
        },
        onOpenTelegramSettings: () => {
          showSettingsTab();
          settingsPanel.openSubTab('telegram');
        },
        activityBaseUrl: baseUrl,
        onTopologyChanged: () => {
          void fetchTopology();
        },
        activityFetchFn: fetchFn,
        onSessionExpired: handleUnauthorizedResponse,
        onOpenHistory: (target) => {
          histFilter.value = '';
          pendingHistDeviceId = target.id;
          showHistTab();
        }
      }
    );
  };

  const openDetailPanel = (node: TopologyNode, inc: TopologyLink | undefined): void => {
    selectedNodeId = node.id;
    main.classList.add('sb-detail-open');
    syncSelectionAura(svg, selectedNodeId, lastNodeById, showStatusEar);
    const unsavedCount =
      lastData && node.type === 'router'
        ? countUnsavedDescendantsForRouter(lastData.nodes ?? [], lastData.links ?? [], node.id)
        : 0;
    renderSelectedDetail(node, inc, unsavedCount);
    syncDetailHistoryCharts(node, true);
    if (!lastHistory) void fetchHistory();
  };

  const focusNodeOnCanvas = (node: TopologyNode): void => {
    if (activeTab !== 'topo') showTopoTab();
    let pos = lastPositions.get(node.id);
    if (!pos && lastData) {
      expandAncestors(node.id, lastData);
      renderGraph(lastData);
      pos = lastPositions.get(node.id);
    }
    if (!pos) return;
    vb = centerViewBoxOnPoint(vb, pos.x, pos.y);
    userMoved = true;
    applyVbNow();
    scheduleSaveVb();
  };

  let settingsPanelSyncedPayload: SettingsApiPayload | null = null;
  let renderedHistoryRef: HistoryPayload | null = null;

  const applySettingsPayload = (
    payload: SettingsApiPayload,
    force = false,
    skipRender = false
  ): void => {
    settingsPayload = payload;
    currentThresholdsConfig = payload.thresholds;
    const prevOrder = currentNameOrder;
    const nextOrder = payload.name_order;
    const orderChanged =
      prevOrder !== undefined &&
      (prevOrder.length !== nextOrder.length || prevOrder.some((v, i) => v !== nextOrder[i]));
    currentNameOrder = nextOrder;
    const siteTitle = `Topología de Red - ${payload.runtime.site_name}`;
    titleWrap.textContent = siteTitle;
    if (!options.embed && globalThis.document) {
      globalThis.document.title = siteTitle;
    }
    const nextRefreshMs = payload.runtime.topology_ui_refresh_seconds * 1000;
    if (nextRefreshMs !== currentRefreshMs) {
      rearmPollTimer(nextRefreshMs);
    }
    if (activeTab === 'settings') {
      settingsPanel.update(payload, force);
      settingsPanelSyncedPayload = payload;
    } else {
      settingsPanelSyncedPayload = null;
    }
    syncHistoryRangeOptions(payload.runtime.retention_days);
    if (orderChanged) {
      if (selectedNodeId && lastData) {
        const selNode = lastNodeById.get(selectedNodeId);
        if (selNode) {
          const unsavedCount =
            selNode.type === 'router'
              ? countUnsavedDescendantsForRouter(
                  lastData.nodes ?? [],
                  lastData.links ?? [],
                  selNode.id
                )
              : 0;
          renderSelectedDetail(selNode, lastIncomingLink.get(selNode.id), unsavedCount);
        }
      }
      void fetchTopology();
    } else if (!skipRender && lastData) {
      renderGraph(lastData);
    }
  };

  const saveSettings = async (patch: SettingsUpdatePatch): Promise<SettingsApiPayload | null> => {
    const res = await fetchFn(`${baseUrl}/topology/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    if (res.status === HTTP_UNAUTHORIZED) {
      handleUnauthorizedResponse();
      throw new Error('Sesión expirada');
    }
    if (res.status === HTTP_FORBIDDEN) {
      void handleForbiddenDowngrade();
    }
    if (!res.ok) {
      let errMsg = `HTTP ${String(res.status)} guardando configuración`;
      try {
        const body = (await res.json()) as { detail?: string; error?: string };
        const rawMsg =
          typeof body.detail === 'string' && body.detail.trim()
            ? body.detail
            : typeof body.error === 'string' && body.error.trim()
              ? body.error
              : '';
        if (rawMsg) errMsg = rawMsg;
      } catch {
        // Keep HTTP error label
      }
      toasts.show({
        tone: 'error',
        title: 'No se pudo guardar la configuración',
        message: errMsg,
        reportError: res.status < 500 && res.headers.get('X-Error-Logged') !== '1',
        scope: 'ui:settings'
      });
      reportError(new Error(errMsg), res.status);
      throw new Error(errMsg);
    }
    const updated = (await res.json()) as SettingsApiPayload;
    if (!destroyed) applySettingsPayload(updated, true);
    toasts.show({ tone: 'ok', title: 'Configuración guardada y aplicada' });
    return updated;
  };

  const errorsPanel = createAsyncPanel<ErrorLogListPayload, ErrorLogsQuery>({
    label: 'registro de errores',
    queryKey: (q) => JSON.stringify([q.source ?? '', q.level ?? '', q.q ?? '', q.limit ?? '']),
    loader: (q) => requestErrorLogs(fetchFn, baseUrl, q),
    isActive: () => !destroyed && isAuthenticated && isAdminRole(),
    onStateChange: (state) => {
      settingsPanel.setErrorsLoading(state);
    },
    onData: (next) => {
      settingsPanel.updateErrors(next);
    },
    onError: (_err, msg) => {
      settingsPanel.setErrorsError(msg);
    },
    onUnauthorized: handleUnauthorizedResponse
  });

  const usersPanel = createAsyncPanel<UsersListPayload>({
    label: 'usuarios',
    loader: () => requestManagedUsers(fetchFn, baseUrl),
    isActive: () => !destroyed && isAuthenticated && isAdminRole(),
    onStateChange: (state) => {
      settingsPanel.setUsersLoading(state);
    },
    onData: (next) => {
      settingsPanel.updateUsers(next);
    },
    onError: (_err, msg) => {
      settingsPanel.setUsersError(msg);
    },
    onUnauthorized: handleUnauthorizedResponse
  });

  const loadErrors = (query: ErrorLogsQuery): void => {
    if (!isAuthenticated || !isAdminRole()) return;
    void errorsPanel.load(query);
  };

  let lastMovesMaxRows = TOPOLOGY_MOVE_LOG_MAX_ROWS;

  const movesPanel = createAsyncPanel<TopologyMoveLogListPayload, TopologyMovesQuery>({
    label: 'registro de cambios de puerto',
    queryKey: (q) => JSON.stringify([q.outcome ?? '', q.q ?? '', q.limit ?? '']),
    loader: (q) => requestTopologyMoveLogs(fetchFn, baseUrl, q),
    isActive: () => !destroyed && isAuthenticated && isAdminRole(),
    onStateChange: (state) => {
      settingsPanel.setMovesLoading(state);
    },
    onData: (next) => {
      lastMovesMaxRows = next.max_rows;
      settingsPanel.updateMoves(next);
    },
    onError: (_err, msg) => {
      settingsPanel.setMovesError(msg);
    },
    onUnauthorized: handleUnauthorizedResponse
  });

  let lastTelegramLogsMaxRows = TELEGRAM_SEND_LOG_MAX_ROWS;

  const telegramLogsPanel = createAsyncPanel<TelegramSendLogListPayload, TelegramLogsQuery>({
    label: 'historial de envíos de Telegram',
    queryKey: (q) => JSON.stringify([q.kind ?? '', q.q ?? '', q.limit ?? '']),
    loader: (q) => requestTelegramSendLogs(fetchFn, baseUrl, q),
    isActive: () => !destroyed && isAuthenticated,
    onStateChange: (state) => {
      settingsPanel.setTelegramLogsLoading(state);
    },
    onData: (next) => {
      lastTelegramLogsMaxRows = next.max_rows;
      settingsPanel.updateTelegramLogs(next);
    },
    onError: (_err, msg) => {
      settingsPanel.setTelegramLogsError(msg);
    },
    onUnauthorized: handleUnauthorizedResponse
  });

  const loadTelegramLogs = (query: TelegramLogsQuery): void => {
    if (!isAuthenticated) return;
    void telegramLogsPanel.load(query);
  };

  const loadMoves = (query: TopologyMovesQuery): void => {
    if (!isAuthenticated || !isAdminRole()) return;
    void movesPanel.load(query);
  };

  const loadUsers = (): void => {
    if (!isAuthenticated || !isAdminRole()) return;
    void usersPanel.load(undefined);
  };

  const downloadDbBackup = async (): Promise<void> => {
    try {
      const res = await fetchFn(`${baseUrl}/topology/admin/db-backup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      if (res.status === HTTP_UNAUTHORIZED) {
        handleUnauthorizedResponse();
        toasts.show({ tone: 'error', title: 'Sesión expirada' });
        return;
      }
      if (res.status === HTTP_FORBIDDEN) {
        void handleForbiddenDowngrade();
      }
      if (!res.ok) {
        const detail = await readErrorDetail(res, `HTTP ${String(res.status)}`);
        toasts.show({ tone: 'error', title: `No se pudo descargar el respaldo: ${detail}` });
        return;
      }
      const cd = res.headers.get('content-disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(cd);
      const rawName = match?.[1] ?? 'snmp-bridge-backup.db';
      const filename = rawName.replaceAll(/[/\\]/g, '').trim() || 'snmp-bridge-backup.db';
      const blob = await res.blob();
      const url = globalThis.URL.createObjectURL(blob);
      const anchor = globalThis.document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      globalThis.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      globalThis.URL.revokeObjectURL(url);
      toasts.show({ tone: 'ok', title: `Respaldo descargado: ${filename}` });
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'No se pudo generar el respaldo de la base de datos.';
      toasts.show({ tone: 'error', title: msg });
    }
  };

  const settingsPanel = createSettingsPanel({
    onSave: saveSettings,
    onDownloadBackup: downloadDbBackup,
    onNotify: (opts) => {
      toasts.show(opts);
    },
    locationsFetchFn: fetchFn,
    locationsBaseUrl: baseUrl,
    getLocations: () => cachedLocations,
    getNodes: () => lastData?.nodes ?? [],
    onLocationsChanged: (next) => {
      cachedLocations = next;
      locationsLoaded = true;
      void fetchTopology();
    },
    onTopologyChanged: () => {
      void fetchTopology();
    },
    onLocationsReordered: (next) => {
      cachedLocations = next;
      locationsLoaded = true;
    },
    onErrorsOpen: loadErrors,
    onErrorsRefresh: loadErrors,
    onErrorsRetry: () => loadErrors({}),
    onMovesOpen: loadMoves,
    onMovesRefresh: loadMoves,
    onMovesRetry: () => loadMoves({}),
    onTelegramLogsOpen: loadTelegramLogs,
    onTelegramLogsRefresh: loadTelegramLogs,
    onTelegramLogsRetry: () => loadTelegramLogs({}),
    onTelegramLogsClear: async () => {
      try {
        await requestClearTelegramSendLogs(fetchFn, baseUrl);
        const empty: TelegramSendLogListPayload = {
          logs: [],
          total: 0,
          counts: { alert: 0, recovery: 0, online: 0 },
          max_rows: lastTelegramLogsMaxRows,
          is_admin: isAdminRole()
        };
        telegramLogsPanel.setData(empty);
        settingsPanel.updateTelegramLogs(empty);
        toasts.show({ tone: 'ok', title: 'Historial de envíos limpiado' });
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al limpiar el historial.';
        toasts.show({ tone: 'error', title: 'Error al limpiar envíos', message: msg });
        return false;
      }
    },
    onMovesClear: async () => {
      try {
        await requestClearTopologyMoveLogs(fetchFn, baseUrl);
        const empty: TopologyMoveLogListPayload = {
          moves: [],
          total: 0,
          max_rows: lastMovesMaxRows,
          counts: { alert: 0, batch: 0, grace: 0, frozen: 0 }
        };
        movesPanel.setData(empty);
        settingsPanel.updateMoves(empty);
        toasts.show({ tone: 'ok', title: 'Registro de cambios limpiado' });
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al limpiar los cambios.';
        toasts.show({ tone: 'error', title: 'Error al limpiar los cambios', message: msg });
        return false;
      }
    },
    onErrorsClear: async () => {
      try {
        await requestClearErrorLogs(fetchFn, baseUrl);
        const empty: ErrorLogListPayload = {
          errors: [],
          total: 0,
          counts: { server: 0, client: 0 }
        };
        errorsPanel.setData(empty);
        settingsPanel.updateErrors(empty);
        toasts.show({ tone: 'ok', title: 'Registro de errores limpiado' });
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error al limpiar el registro.';
        toasts.show({ tone: 'error', title: 'Error al limpiar el registro', message: msg });
        return false;
      }
    },
    onUsersOpen: loadUsers,
    onUsersRetry: loadUsers,
    onUsersCreate: async (body) => {
      try {
        const res = await requestCreateUser(fetchFn, baseUrl, body);
        usersPanel.setData(res);
        toasts.show({ tone: 'ok', title: 'Usuario creado', message: body.username });
        return res;
      } catch (err: unknown) {
        toasts.show({
          tone: 'error',
          title: 'Error al crear usuario',
          message: err instanceof Error ? err.message : undefined
        });
        throw err;
      }
    },
    onUsersUpdate: async (body) => {
      try {
        const res = await requestUpdateUser(fetchFn, baseUrl, body);
        usersPanel.setData(res);
        const title = body.password
          ? 'Contraseña restablecida'
          : body.active === true
            ? 'Usuario activado'
            : body.active === false
              ? 'Usuario desactivado'
              : 'Usuario actualizado';
        toasts.show({ tone: 'ok', title, message: body.username });
        return res;
      } catch (err: unknown) {
        const title = body.password
          ? 'Error al restablecer contraseña'
          : 'Error al actualizar usuario';
        toasts.show({
          tone: 'error',
          title,
          message: err instanceof Error ? err.message : undefined
        });
        throw err;
      }
    },
    onUsersDelete: async (body) => {
      try {
        const res = await requestDeleteUser(fetchFn, baseUrl, body);
        usersPanel.setData(res);
        toasts.show({ tone: 'ok', title: 'Usuario eliminado', message: body.username });
        return res;
      } catch (err: unknown) {
        toasts.show({
          tone: 'error',
          title: 'Error al eliminar usuario',
          message: err instanceof Error ? err.message : undefined
        });
        throw err;
      }
    },
    onTelegramSaveSettings: saveTelegramSettings,
    onTelegramTest: sendTelegramTest,
    onTelegramBulkSave: saveTelegramBulkAlerts,
    onTelegramRetry: () => {
      void fetchTelegramMe();
    },
    onTelegramOpen: () => {
      if (isAuthenticated && telegramMePayload === null) {
        void fetchTelegramMe();
      } else if (isAuthenticated && telegramMePayload !== null) {
        syncTelegramViews();
      }
    }
  });
  settingsPanel.element.style.display = 'none';

  const alertsPanel = createAlertsPanel(baseUrl, {
    onSelectNode: (node) => {
      openDetailPanel(node, lastIncomingLink.get(node.id));
      focusNodeOnCanvas(node);
      options.onNodeSelect?.(node);
    },
    onCollapseChange: syncAlertsLayout
  });

  main.append(topoView, histView, settingsPanel.element, tooltip, detailPanel, alertsPanel.element);
  root.append(header, main);
  container.textContent = '';
  container.appendChild(root);

  const initialPrefs = readLocalTopologyPrefs(baseUrl);
  const expandedParents = new Set<string>(initialPrefs.expanded_parents);
  let activeHistoryHours: HistoryRangeHours = initialPrefs.history_hours;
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
  let expandAllHosts = initialPrefs.expand_all_hosts;
  let showStatusEar = initialPrefs.show_status_ear;
  expandChk.checked = expandAllHosts;
  earChk.checked = showStatusEar;
  let lastEtag: string | null = null;
  let topologyApplySeq = 0;
  const historyEtags = new Map<HistoryRangeHours, string>();
  const historyByHours = new Map<HistoryRangeHours, HistoryPayload>();
  let historyFetchSeq = 0;
  let lastData: TopologyPayload | null = null;
  let lastHistory: HistoryPayload | null = null;
  let pendingHistDeviceId: string | null = null;
  let selectedNodeId: string | null = null;
  let pendingAnchorNodeId: string | null = null;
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

  const readTopoSize = (): { w: number; h: number } => {
    if (cachedTopoSize && cachedTopoSize.w > 0 && cachedTopoSize.h > 0) {
      return cachedTopoSize;
    }
    const rect = topoView.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      cachedTopoSize = { w: rect.width, h: rect.height };
      return cachedTopoSize;
    }
    return { w: DEFAULT_VB_W, h: DEFAULT_VB_H };
  };

  let topoResizeObserver: ResizeObserver | null = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    topoResizeObserver = new globalThis.ResizeObserver(invalidateTopoSize);
    topoResizeObserver.observe(topoView);
  }
  globalThis.window?.addEventListener('resize', invalidateTopoSize, { passive: true });

  const applyBounds = (b: { minX: number; minY: number; maxX: number; maxY: number }): void => {
    const bw = Math.max(1, b.maxX - b.minX);
    const bh = Math.max(1, b.maxY - b.minY);
    const { w: viewW, h: viewH } = readTopoSize();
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

  const syncHoverTooltipAfterRender = (
    prevVb: typeof vb,
    prevPositions: ReadonlyMap<string, NodePosition>,
    positions: ReadonlyMap<string, NodePosition>,
    nodeById: ReadonlyMap<string, TopologyNode>,
    incomingLink: ReadonlyMap<string, TopologyLink>
  ): void => {
    const prevHoverPos = hoveredNodeId ? prevPositions.get(hoveredNodeId) : undefined;
    const nextHoverPos = hoveredNodeId ? positions.get(hoveredNodeId) : undefined;
    const hoveredNode = hoveredNodeId ? nodeById.get(hoveredNodeId) : undefined;
    const hoverScreenStable =
      prevHoverPos !== undefined &&
      nextHoverPos !== undefined &&
      Math.abs(nextHoverPos.x - prevHoverPos.x - (vb.x - prevVb.x)) <= 1 &&
      Math.abs(nextHoverPos.y - prevHoverPos.y - (vb.y - prevVb.y)) <= 1;
    if (hoveredNodeId && lastHoverPos && hoveredNode && hoverScreenStable) {
      showTooltip(
        tooltip,
        main,
        lastHoverPos,
        hoveredNode,
        incomingLink.get(hoveredNodeId),
        lastHistory,
        currentThresholdsConfig,
        { baseUrl, fetchFn }
      );
    } else {
      clearHoveredTooltip();
    }
  };

  const reconcileSearchAfterRender = (
    nodes: readonly TopologyNode[],
    incomingLink: ReadonlyMap<string, TopologyLink>
  ): void => {
    if (!searchQuery.trim()) {
      searchMatches = [];
      searchIndex = -1;
      return;
    }
    const prevId = searchIndex >= 0 ? searchMatches[searchIndex] : undefined;
    searchMatches = findMatchingNodeIds(nodes, incomingLink, searchQuery);
    if (searchMatches.length === 0) {
      searchIndex = -1;
    } else if (prevId && searchMatches.includes(prevId)) {
      searchIndex = searchMatches.indexOf(prevId);
    } else {
      searchIndex = Math.min(Math.max(0, searchIndex), searchMatches.length - 1);
    }
  };

  const applyPostRenderCamera = (
    prevVb: typeof vb,
    prevPositions: ReadonlyMap<string, NodePosition>,
    positions: ReadonlyMap<string, NodePosition>,
    overrideAnchorId: string | null
  ): void => {
    if (prevPositions.size === 0) {
      if (!userMoved && lastBounds) applyBounds(lastBounds);
      return;
    }
    const stabilized = stabilizeViewBoxByAnchor(prevVb, prevPositions, positions, [
      overrideAnchorId,
      selectedNodeId,
      hoveredNodeId
    ]);
    if (!stabilized) {
      if (!userMoved && lastBounds) applyBounds(lastBounds);
      return;
    }
    if (stabilized.shifted) {
      vb = stabilized.vb;
      applyVbNow();
      if (userMoved) scheduleSaveVb();
    }
  };

  const renderGraph = (data: TopologyPayload, forceDetailRefresh = false): void => {
    const prevPositions = lastPositions;
    const prevVb = vb;
    const overrideAnchorId = pendingAnchorNodeId;
    pendingAnchorNodeId = null;
    if (!userMoved) readTopoSize();
    lastData = data;
    syncWolStatesFromTopology(data);
    syncCollapsedArpFromStorage(data);
    renderStatusBar(statusBar, data.collectors);
    scheduleFastScanPoll(data);
    const { nodeById, incomingLink, positions, alertsById } = renderTopologySvg(svg, data, {
      expandedParents,
      expandAllHosts,
      showStatusEar,
      thresholdsConfig: currentThresholdsConfig,
      wolStates,
      ...(isAdminRole() ? { onWakeNode: handleWakeNode } : {}),
      collapsedArpParents,
      onToggleArpSection: (parentId) => {
        toggleArpCollapsed(parentId);
        if (lastData) {
          pendingAnchorNodeId = parentId;
          renderGraph(lastData);
        }
      },
      selectedNodeId,
      isDragging: () => camera.isDragging(),
      shouldSelect: (cx, cy) => camera.shouldSelect(cx, cy),
      onSelectNode: (node, inc) => {
        openDetailPanel(node, inc);
        options.onNodeSelect?.(node);
      },
      onToggleExpand: (nodeId) => {
        if (expandedParents.has(nodeId)) expandedParents.delete(nodeId);
        else expandedParents.add(nodeId);
        writeLocalTopologyPrefs(baseUrl, { expanded_parents: [...expandedParents] });
        if (lastData) {
          pendingAnchorNodeId = nodeId;
          renderGraph(lastData);
        }
      },
      onToggleQueues: (nodeId) => {
        toggleQueuesCollapsed(nodeId);
        if (lastData) {
          pendingAnchorNodeId = nodeId;
          renderGraph(lastData);
        }
      },
      onHoverNode: (ev, node, inc) => {
        hoveredNodeId = node.id;
        lastHoverPos = { clientX: ev.clientX, clientY: ev.clientY };
        showTooltip(tooltip, main, lastHoverPos, node, inc, lastHistory, currentThresholdsConfig, {
          baseUrl,
          fetchFn
        });
      },
      onLeaveNode: clearHoveredTooltip,
      onFitBounds: (b) => {
        lastBounds = b;
      }
    });
    applyPostRenderCamera(prevVb, prevPositions, positions, overrideAnchorId);
    lastNodeById = nodeById;
    lastIncomingLink = incomingLink;
    lastPositions = positions;
    syncHoverTooltipAfterRender(prevVb, prevPositions, positions, nodeById, incomingLink);
    reconcileSearchAfterRender(data.nodes ?? [], incomingLink);
    applySearchHighlight();
    alertsPanel.update(data.nodes ?? [], alertsById, currentThresholdsConfig);
    const editingAlias = !forceDetailRefresh && isDetailAliasEditing(detailPanel);
    if (selectedNodeId && !detailMutationInFlight && !editingAlias) {
      const sel = nodeById.get(selectedNodeId);
      if (sel) {
        const unsavedCount =
          sel.type === 'router'
            ? countUnsavedDescendantsForRouter(data.nodes ?? [], data.links ?? [], sel.id)
            : 0;
        renderSelectedDetail(sel, incomingLink.get(selectedNodeId), unsavedCount);
        syncDetailHistoryCharts(sel, forceDetailRefresh);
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

  const fetchTopologyData = async (): Promise<TopologyPayload | null> => {
    if (destroyed || activeLoginView !== null) return null;
    const reqSeq = topologyApplySeq;
    try {
      const headers: HeadersInit = lastEtag ? { 'If-None-Match': lastEtag } : {};
      const res = await fetchFn(`${baseUrl}/topology/data`, { headers });
      if (res.status === HTTP_UNAUTHORIZED) {
        handleUnauthorizedResponse();
        return null;
      }
      if (res.status === HTTP_NOT_MODIFIED && lastData) return null;
      if (!res.ok) {
        reportError(new Error(`HTTP ${res.status} fetching topology`), res.status);
        return null;
      }
      const nextEtag = res.headers.get('ETag');
      const payload = (await res.json()) as TopologyPayload;
      if (reqSeq !== topologyApplySeq) return null;
      lastEtag = nextEtag;
      return payload;
    } catch (err) {
      reportError(err);
      return null;
    }
  };

  const fetchTopology = async (): Promise<void> => {
    const data = await fetchTopologyData();
    if (data && !destroyed && activeLoginView === null) renderGraph(data);
  };

  const renderHistoryViewIfVisible = (data: HistoryPayload): void => {
    if (activeTab !== 'hist') return;
    const prevSw = pendingHistDeviceId ?? histSwitchSelect.value;
    syncSelectOptionsIfChanged(histSwitchSelect, [
      { value: '', label: ALL_DEVICES_LABEL },
      ...listHistoryFilterOptions(data, lastData?.nodes)
    ]);
    const matched = [...histSwitchSelect.options].find(
      (o) => o.value.toLowerCase() === prevSw.toLowerCase()
    );
    if (matched) {
      histSwitchSelect.value = matched.value;
      if (pendingHistDeviceId !== null) pendingHistDeviceId = null;
    }
    renderHistoryCharts(
      charts,
      data,
      histFilter.value,
      histSwitchSelect.value,
      lastData?.nodes,
      currentThresholdsConfig
    );
    renderedHistoryRef = data;
  };

  const applyHistoryPayload = (data: HistoryPayload): void => {
    lastHistory = data;
    renderHistoryViewIfVisible(data);
    if (selectedNodeId) {
      const sel = lastNodeById.get(selectedNodeId);
      if (sel) syncDetailHistoryCharts(sel);
    }
  };

  const fetchHistory = async (hours: HistoryRangeHours = activeHistoryHours): Promise<void> => {
    cancelDeferredHistory();
    if (destroyed || activeLoginView !== null) return;
    const seq = ++historyFetchSeq;
    const cachedForRange = historyByHours.get(hours);
    if (cachedForRange) {
      applyHistoryPayload(cachedForRange);
    }
    const isInitialHist = syncLoadingShell(
      histLoadingRegion,
      histView,
      lastHistory === null && !cachedForRange ? 'initial' : 'refreshing',
      lastHistory !== null || Boolean(cachedForRange)
    );
    histSkeleton.hidden = !isInitialHist;
    charts.hidden = isInitialHist;
    charts.classList.toggle('sb-loading-dim', !isInitialHist);
    const cachedEtag = historyEtags.get(hours);
    const headers: HeadersInit = cachedEtag ? { 'If-None-Match': cachedEtag } : {};
    try {
      const res = await fetchFn(`${baseUrl}/topology/history?hours=${String(hours)}`, { headers });
      if (seq !== historyFetchSeq || destroyed || activeLoginView !== null) return;
      if (res.status === HTTP_UNAUTHORIZED) {
        handleUnauthorizedResponse();
        return;
      }
      if (res.status === HTTP_NOT_MODIFIED) {
        const cached = historyByHours.get(hours);
        if (cached && cached !== cachedForRange) applyHistoryPayload(cached);
        return;
      }
      if (!res.ok) {
        reportError(new Error(`HTTP ${res.status} fetching history`), res.status);
        return;
      }
      const etag = res.headers.get('ETag');
      if (etag) historyEtags.set(hours, etag);
      const data = (await res.json()) as HistoryPayload;
      if (seq !== historyFetchSeq || destroyed || activeLoginView !== null) return;
      historyByHours.set(hours, data);
      applyHistoryPayload(data);
    } catch (err) {
      reportError(err);
    } finally {
      if (seq === historyFetchSeq && !destroyed) {
        syncLoadingShell(histLoadingRegion, histView, 'idle', true);
        histSkeleton.hidden = true;
        charts.hidden = false;
        charts.classList.remove('sb-loading-dim');
      }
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

  let histFilterTimer: ReturnType<typeof setTimeout> | null = null;
  bind(histFilter, 'input', () => {
    if (histFilterTimer !== null) clearTimeout(histFilterTimer);
    histFilterTimer = setTimeout(() => {
      histFilterTimer = null;
      if (lastHistory) {
        renderHistoryCharts(
          charts,
          lastHistory,
          histFilter.value,
          histSwitchSelect.value,
          lastData?.nodes,
          currentThresholdsConfig
        );
      }
    }, HIST_FILTER_DEBOUNCE_MS);
  });
  bind(histSwitchSelect, 'change', () => {
    pendingHistDeviceId = null;
    if (lastHistory) {
      renderHistoryCharts(
        charts,
        lastHistory,
        histFilter.value,
        histSwitchSelect.value,
        lastData?.nodes,
        currentThresholdsConfig
      );
    }
  });

  bind(histRangeSelect, 'change', () => {
    const parsed = Number.parseInt(histRangeSelect.value, 10);
    if (!isHistoryRangeHours(parsed)) return;
    activeHistoryHours = parsed;
    writeLocalTopologyPrefs(baseUrl, { history_hours: parsed });
    void fetchHistory(parsed);
  });

  const fetchSettings = async (skipRender = false): Promise<void> => {
    if (destroyed || activeLoginView !== null) return;
    settingsPanel.setLoading(settingsPayload === null ? 'initial' : 'refreshing');
    try {
      const res = await fetchFn(`${baseUrl}/topology/settings`);
      if (res.status === HTTP_UNAUTHORIZED) {
        settingsPanel.setLoading('idle');
        handleUnauthorizedResponse();
        return;
      }
      if (res.status === HTTP_FORBIDDEN) {
        settingsPanel.setLoading('idle');
        void handleForbiddenDowngrade();
        return;
      }
      if (!res.ok) {
        settingsPanel.setError(`No se pudo cargar la configuración (HTTP ${String(res.status)}).`);
        return;
      }
      const payload = (await res.json()) as SettingsApiPayload;
      if (!destroyed) applySettingsPayload(payload, false, skipRender);
    } catch (err) {
      reportError(err);
      if (!destroyed) settingsPanel.setError('Error de conexión al cargar la configuración.');
    } finally {
      if (!destroyed) settingsPanel.setLoading('idle');
    }
  };

  const camera = attachSvgCamera({
    svg,
    getVb: () => vb,
    setVb: (next) => {
      vb = next;
      applyVb();
    },
    onUserMove: () => {
      userMoved = true;
      scheduleSaveVb();
    },
    onFitAll: () => fitAll(),
    onClickBackground: () => {
      if (selectedNodeId) closeDetailPanel();
    }
  });
  cleanups.push(() => camera.destroy());

  bind(tabTopo, 'click', showTopoTab);
  bind(tabHist, 'click', showHistTab);
  bind(tabSettings, 'click', showSettingsTab);

  bind(fitBtn, 'click', () => {
    if (activeTab !== 'topo') tabTopo.click();
    fitAll();
  });

  bind(loginBtn, 'click', () => {
    showLoginScreen();
  });
  bind(logoutBtn, 'click', () => {
    void (async () => {
      try {
        const res = await fetchFn(`${baseUrl}/topology/auth/logout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        if (res.ok) {
          const next = (await res.json()) as AuthSessionPayload;
          publicViewerEnabled = next.public_viewer_enabled;
        }
      } catch {
        // Proceed to local sign-out state regardless
      }
      if (destroyed) return;
      resetAuthState();
      if (publicViewerEnabled) {
        currentRole = 'viewer';
        applyAuthRoleUi();
        if (lastData) renderGraph(lastData, true);
      } else {
        showLoginScreen();
      }
    })();
  });

  bind(expandChk, 'change', () => {
    expandAllHosts = expandChk.checked;
    writeLocalTopologyPrefs(baseUrl, { expand_all_hosts: expandAllHosts });
    if (lastData) renderGraph(lastData);
  });
  bind(earChk, 'change', () => {
    showStatusEar = earChk.checked;
    writeLocalTopologyPrefs(baseUrl, { show_status_ear: showStatusEar });
    if (lastData) renderGraph(lastData);
  });

  bind(refreshBtn, 'click', () => {
    void (async () => {
      refreshBtn.disabled = true;
      refreshBtn.setAttribute('aria-label', 'Refrescando…');
      refreshBtn.setAttribute('title', 'Refrescando…');
      try {
        const res = await fetchFn(`${baseUrl}/topology/refresh`, { method: 'POST' });
        if (res.status === HTTP_UNAUTHORIZED) {
          handleUnauthorizedResponse();
          return;
        }
        if (res.status === HTTP_FORBIDDEN) {
          void handleForbiddenDowngrade();
          return;
        }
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
            const waitMsg = `Esperá ${data.cooldown_seconds}s`;
            refreshBtn.setAttribute('aria-label', waitMsg);
            refreshBtn.setAttribute('title', waitMsg);
            const COOLDOWN_NOTICE_MS = 1500;
            await new Promise((r) => setTimeout(r, COOLDOWN_NOTICE_MS));
          }
        } else {
          toasts.show({
            tone: 'error',
            title: 'Error al refrescar topología',
            message: `HTTP ${String(res.status)}`
          });
        }
      } catch (err) {
        reportError(err);
        toasts.show({
          tone: 'error',
          title: 'Error al refrescar topología',
          message: err instanceof Error ? err.message : undefined
        });
      } finally {
        setRefreshBtnIdle(refreshBtn);
        refreshBtn.disabled = false;
      }
    })();
  });

  let timer: ReturnType<typeof setInterval> | null = null;
  const rearmPollTimer = (nextMs: number): void => {
    currentRefreshMs = nextMs;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (destroyed || activeLoginView !== null || globalThis.document?.hidden) return;
    timer = setInterval(() => {
      if (!globalThis.document?.hidden && activeLoginView === null) void fetchTopology();
    }, currentRefreshMs);
  };

  const onVisibilityChange = (): void => {
    if (activeLoginView !== null) return;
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
    if (timer === null && !destroyed) {
      rearmPollTimer(currentRefreshMs);
    }
    void fetchTopology();
  };
  globalThis.document?.addEventListener('visibilitychange', onVisibilityChange);
  cleanups.push(() => {
    globalThis.document?.removeEventListener('visibilitychange', onVisibilityChange);
  });

  syncHistoryRangeOptions(null);
  void bootstrapAuth();

  return {
    refresh: fetchTopology,
    destroy: () => {
      destroyed = true;
      unmountLoginView();
      clearAuthErrorBox();
      if (vbSaveTimer !== null) {
        clearTimeout(vbSaveTimer);
        vbSaveTimer = null;
      }
      if (fastScanTimer !== null) {
        clearTimeout(fastScanTimer);
        fastScanTimer = null;
      }
      cancelDeferredHistory();
      clearWolPollTimer();
      wolDeadlines.clear();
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
      topoResizeObserver?.disconnect();
      globalThis.window?.removeEventListener('resize', invalidateTopoSize);
      globalThis.window?.removeEventListener('error', onWindowError);
      globalThis.window?.removeEventListener('unhandledrejection', onWindowUnhandledRejection);
      toasts.destroy();
      globalTooltips.destroy();
      histLoadingRegion.destroy();
      errorsPanel.destroy();
      movesPanel.destroy();
      telegramLogsPanel.destroy();
      usersPanel.destroy();
      clearHoveredTooltip();
      destroyTooltipCache(tooltip);
      destroyDetailPanel(detailPanel);
      searchPanel.destroy();
      legendPanel.destroy();
      alertsPanel.destroy();
      settingsPanel.destroy();
      for (const cleanup of cleanups) cleanup();
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      container.textContent = '';
    }
  };
}
