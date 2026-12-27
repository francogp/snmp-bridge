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
import type { DeviceKind } from '../shared/deviceKinds.ts';
import { countUnsavedDescendantsForRouter } from '../shared/intruder.ts';
import type {
  BulkTelegramBody,
  TelegramMePayload,
  TelegramNodeAlertModeMap,
  TelegramTestBody,
  TelegramTestResult,
  UserTelegramSettingsPatch
} from '../shared/telegram.ts';
import type {
  SettingsApiPayload,
  SettingsUpdatePatch,
  ThresholdsConfig
} from '../shared/thresholds.ts';
import type {
  AlertMode,
  HistoryPayload,
  TopologyLink,
  TopologyNode,
  TopologyPayload,
  WolResult,
  WolUiState
} from '../shared/types.ts';
import { isNodeWolOnline, WOL_WAKE_TIMEOUT_MS } from '../shared/wol.ts';
import { createAlertsPanel } from './alertsPanel.ts';
import { destroyDetailPanel, isDetailAliasEditing, renderDetailPanel } from './detailPanel.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { toggleQueuesCollapsed } from './gauges.ts';
import {
  listHistoryFilterOptions,
  renderHistoryCharts,
  renderNodeHistoryCharts
} from './historyView.ts';
import type { NodePosition } from './layout.ts';
import { createLegendPanel, DEFAULT_LEGEND_ITEMS } from './legendPanel.ts';
import { readLocalTopologyPrefs, writeLocalTopologyPrefs } from './localPrefs.ts';
import { createLoginView, type LoginViewHandle } from './loginView.ts';
import { nodeSize } from './nodeGeometry.ts';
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
import { attachSvgCamera } from './svgCamera.ts';
import { hEl, svgEl } from './svgDom.ts';
import {
  fetchTelegramMeApi,
  saveBulkTelegramAlertsApi,
  saveNodeTelegramAlertsApi,
  saveTelegramSettingsApi,
  sendTelegramTestApi
} from './telegramApi.ts';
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
  let settingsPayload: SettingsApiPayload | null = null;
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
      globalThis.document.createTextNode('Refrescar')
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
    globalThis.document.createTextNode('Centrar todo')
  );
  const titleWrap = hEl(
    'div',
    'sb-title-wrap',
    `Topología de Red - ${options.siteName ?? 'Homelab'}`
  );

  const tabs = hEl('div', 'sb-tabs');
  const tabTopo = hEl('button', 'sb-btn sb-active', 'Topología');
  tabTopo.id = 'sb-tab-topo';
  tabTopo.type = 'button';
  tabTopo.setAttribute('aria-pressed', 'true');
  const tabHist = hEl('button', 'sb-btn', 'Histórico');
  tabHist.id = 'sb-tab-hist';
  tabHist.type = 'button';
  tabHist.setAttribute('aria-pressed', 'false');
  const tabSettings = hEl('button', 'sb-btn sb-btn-icon');
  tabSettings.id = 'sb-tab-settings';
  tabSettings.type = 'button';
  tabSettings.setAttribute('aria-label', 'Configuración');
  tabSettings.setAttribute('title', 'Configuración');
  tabSettings.setAttribute('aria-pressed', 'false');
  const gearIcon = createFaIconSvg(FA_UI_ICONS.gear, { size: BTN_ICON_SIZE });
  gearIcon.setAttribute('aria-hidden', 'true');
  tabSettings.appendChild(gearIcon);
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
  const makeAllDevicesOption = (): HTMLOptionElement => {
    const opt = globalThis.document.createElement('option');
    opt.value = '';
    opt.textContent = 'Todos los equipos';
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
  histView.append(histToolbar, charts);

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
    renderNodeHistoryCharts(detailPanel, node, lastHistory);
    lastDetailHistoryKey = { nodeId: node.id, historyRef: lastHistory };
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

  const showHistTab = (): void => {
    activeTab = 'hist';
    closeDetailPanel();
    tooltip.style.display = 'none';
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
    tooltip.style.display = 'none';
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
    if (isAuthenticated && telegramMePayload === null && !isAdminRole()) {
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
    settingsPanel.resetTelegramState();
    settingsPanel.resetUsersState();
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

  const syncTelegramViews = (): void => {
    if (destroyed) return;
    if (activeTab === 'settings') {
      settingsPanel.updateTelegram(telegramMePayload, lastData?.nodes ?? [], lastData?.links ?? []);
    }
    if (selectedNodeId !== null && lastData) {
      const target = lastNodeById.get(selectedNodeId);
      if (target) openDetailPanel(target, lastIncomingLink.get(target.id));
    }
  };

  const fetchTelegramMe = async (): Promise<void> => {
    if (!isAuthenticated || destroyed) return;
    if (telegramInFlight) return telegramInFlight;
    telegramFetchSeq += 1;
    const seq = telegramFetchSeq;
    const run = (async (): Promise<void> => {
      try {
        const data = await fetchTelegramMeApi(fetchFn, baseUrl);
        if (seq !== telegramFetchSeq || destroyed || !isAuthenticated) return;
        telegramMePayload = data;
        syncTelegramViews();
      } catch {
        // Keep panel usable with retry on next open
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

  const saveTelegramSettings = (
    patch: UserTelegramSettingsPatch
  ): Promise<TelegramMePayload | null> =>
    applyTelegramMutation(() => saveTelegramSettingsApi(fetchFn, baseUrl, patch));

  const sendTelegramTest = async (
    body: TelegramTestBody
  ): Promise<TelegramTestResult & { readonly error?: string }> => {
    if (!isAuthenticated) return { ok: false, error: 'Sesión no iniciada.' };
    return sendTelegramTestApi(fetchFn, baseUrl, body);
  };

  const saveTelegramNodeAlerts = (
    nodeId: string,
    alerts: TelegramNodeAlertModeMap
  ): Promise<TelegramMePayload | null> =>
    applyTelegramMutation(() => saveNodeTelegramAlertsApi(fetchFn, baseUrl, nodeId, alerts));

  const saveTelegramBulkAlerts = (body: BulkTelegramBody): Promise<TelegramMePayload | null> =>
    applyTelegramMutation(() => saveBulkTelegramAlertsApi(fetchFn, baseUrl, body));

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
    histRangeSelect.textContent = '';
    for (const h of optionsList) {
      const opt = globalThis.document.createElement('option');
      opt.value = String(h);
      opt.textContent = formatRangeLabel(h);
      histRangeSelect.appendChild(opt);
    }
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
    method: 'PUT' | 'DELETE' = 'PUT'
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

  const saveNodeState = async (
    nodeId: string,
    saved: boolean,
    alertMode: AlertMode
  ): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-state',
      { id: nodeId, saved, alert_mode: alertMode },
      'updating node trust and alert state',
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

  const linkNodeMac = async (nodeId: string, mac: string): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-identity',
      { id: nodeId, mac },
      'linking secondary MAC',
      false
    );

  const unlinkNodeMac = async (nodeId: string, mac: string): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-identity',
      { id: nodeId, mac },
      'unlinking secondary MAC',
      false,
      'DELETE'
    );

  const saveRouterIntruderPolicy = async (
    nodeId: string,
    detectIntruders: boolean
  ): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/router-intruder-policy',
      { id: nodeId, detect_intruders: detectIntruders },
      'updating router intruder policy',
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
        } else if (state === 'online') {
          wolStates.delete(id);
        }
      }
    }
    if (wolDeadlines.size === 0) clearWolPollTimer();
  };

  const saveNodeWolEnabled = async (nodeId: string, wolEnabled: boolean): Promise<boolean> =>
    runNodeMutation(
      nodeId,
      '/topology/node-wol',
      { id: nodeId, wol_enabled: wolEnabled },
      'updating node Wake-on-LAN state',
      false
    );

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
        if (lastData) renderGraph(lastData);
        throw new WolHttpError(res.status, detail);
      }
      const result = (await res.json()) as WolResult;
      if (result.ok) {
        wolStates.set(nodeId, 'waking');
        wolDeadlines.set(nodeId, Temporal.Now.instant().epochMilliseconds + WOL_WAKE_TIMEOUT_MS);
        scheduleWolPoll();
      } else {
        wolStates.set(nodeId, 'error');
      }
      if (lastData) renderGraph(lastData);
      return result;
    } catch (err) {
      if (wolStates.get(nodeId) === 'sending') {
        wolStates.set(nodeId, 'error');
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
    const ok = await runNodeMutation(
      nodeId,
      '/topology/node',
      { id: nodeId },
      'deleting node',
      true,
      'DELETE'
    );
    if (ok && selectedNodeId === nodeId) {
      closeDetailPanel();
    }
    return ok;
  };

  const renderSelectedDetail = (
    node: TopologyNode,
    inc: TopologyLink | undefined,
    unsavedCount: number
  ): void => {
    const admin = isAdminRole();
    renderDetailPanel(
      detailPanel,
      node,
      inc,
      closeDetailPanel,
      admin ? saveNodeState : undefined,
      admin ? saveNodeAlias : undefined,
      admin ? saveRouterIntruderPolicy : undefined,
      admin ? saveNodeIconKind : undefined,
      admin ? deleteNode : undefined,
      admin ? saveNodeHypervisor : undefined,
      unsavedCount,
      currentThresholdsConfig,
      admin ? linkNodeMac : undefined,
      admin ? unlinkNodeMac : undefined,
      {
        readOnly: !admin,
        wolState: wolStates.get(node.id),
        onSaveWolEnabled: admin ? saveNodeWolEnabled : undefined,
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
    const size = nodeSize(node);
    const cx = pos.x + size.w / 2;
    const cy = pos.y + size.h / 2;
    vb.x = cx - vb.w / 2;
    vb.y = cy - vb.h / 2;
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
    if (!skipRender && lastData) renderGraph(lastData);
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
        const body = (await res.json()) as { error?: string };
        if (typeof body.error === 'string' && body.error.trim()) errMsg = body.error;
      } catch {
        // Keep HTTP error label
      }
      reportError(new Error(errMsg), res.status);
      throw new Error(errMsg);
    }
    const updated = (await res.json()) as SettingsApiPayload;
    if (!destroyed) applySettingsPayload(updated, true);
    return updated;
  };

  const settingsPanel = createSettingsPanel({
    onSave: saveSettings,
    onUsersOpen: () => {
      if (!isAuthenticated || !isAdminRole()) return;
      void (async (): Promise<void> => {
        try {
          const next = await requestManagedUsers(fetchFn, baseUrl);
          if (!destroyed && isAuthenticated && isAdminRole()) {
            settingsPanel.updateUsers(next);
          }
        } catch (err: unknown) {
          if (!destroyed) {
            settingsPanel.setUsersError(
              err instanceof Error ? err.message : 'Error al cargar usuarios.'
            );
          }
        }
      })();
    },
    onUsersCreate: (body) => requestCreateUser(fetchFn, baseUrl, body),
    onUsersUpdate: (body) => requestUpdateUser(fetchFn, baseUrl, body),
    onUsersDelete: (body) => requestDeleteUser(fetchFn, baseUrl, body),
    onTelegramSaveSettings: saveTelegramSettings,
    onTelegramTest: sendTelegramTest,
    onTelegramBulkSave: saveTelegramBulkAlerts,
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
  const historyEtags = new Map<HistoryRangeHours, string>();
  const historyByHours = new Map<HistoryRangeHours, HistoryPayload>();
  let historyFetchSeq = 0;
  let lastData: TopologyPayload | null = null;
  let lastHistory: HistoryPayload | null = null;
  let pendingHistDeviceId: string | null = null;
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

  const renderGraph = (data: TopologyPayload, forceDetailRefresh = false): void => {
    if (!userMoved) readTopoSize();
    tooltip.style.display = 'none';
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
        if (lastData) renderGraph(lastData);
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
        if (lastData) renderGraph(lastData);
      },
      onToggleQueues: (nodeId) => {
        toggleQueuesCollapsed(nodeId);
        if (lastData) renderGraph(lastData);
      },
      onHoverNode: (ev, node, inc) =>
        showTooltip(tooltip, main, ev, node, inc, lastHistory, currentThresholdsConfig),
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
    if (searchQuery.trim()) {
      const prevId = searchIndex >= 0 ? searchMatches[searchIndex] : undefined;
      searchMatches = findMatchingNodeIds(data.nodes ?? [], incomingLink, searchQuery);
      if (searchMatches.length === 0) {
        searchIndex = -1;
      } else if (prevId && searchMatches.includes(prevId)) {
        searchIndex = searchMatches.indexOf(prevId);
      } else {
        searchIndex = Math.min(Math.max(0, searchIndex), searchMatches.length - 1);
      }
    } else {
      searchMatches = [];
      searchIndex = -1;
    }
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
      lastEtag = res.headers.get('ETag');
      return (await res.json()) as TopologyPayload;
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
    histSwitchSelect.textContent = '';
    histSwitchSelect.appendChild(makeAllDevicesOption());
    for (const item of listHistoryFilterOptions(data, lastData?.nodes)) {
      const opt = globalThis.document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      histSwitchSelect.appendChild(opt);
    }
    const matched = [...histSwitchSelect.options].find(
      (o) => o.value.toLowerCase() === prevSw.toLowerCase()
    );
    if (matched) {
      histSwitchSelect.value = matched.value;
      if (pendingHistDeviceId !== null) pendingHistDeviceId = null;
    }
    renderHistoryCharts(charts, data, histFilter.value, histSwitchSelect.value, lastData?.nodes);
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
        if (cached) applyHistoryPayload(cached);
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
          lastData?.nodes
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
        lastData?.nodes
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
    try {
      const res = await fetchFn(`${baseUrl}/topology/settings`);
      if (res.status === HTTP_UNAUTHORIZED) {
        handleUnauthorizedResponse();
        return;
      }
      if (res.status === HTTP_FORBIDDEN) {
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
      refreshBtn.textContent = 'Refrescando…';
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
            refreshBtn.textContent = `Esperá ${data.cooldown_seconds}s`;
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
