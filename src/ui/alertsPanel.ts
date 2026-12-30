/**
 * Permanent collapsible right-hand alerts sidebar (XSS-safe via textContent).
 * Independent from the click-to-open node detail panel.
 */
import { ALERT_CATEGORY_META, type AlertCategory } from '../shared/alertRegistry.ts';
import { getNodeAlerts, type NodeAlert } from '../shared/nodeAlerts.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import type { TopologyNode } from '../shared/types.ts';
import { createFaIconSvg, FA_ALERT_ICONS, FA_UI_ICONS, type AlertIconKey } from './deviceIcons.ts';
import { resolveNodeTitleText } from './nodeTitle.ts';
import { renderStandaloneNodeCardSvg } from './rendererCards.ts';
import { hasSelectionInside, hEl } from './svgDom.ts';

interface AlertsPanelState {
  readonly collapsed: boolean;
  readonly filtersCollapsed: boolean;
  readonly showCrit: boolean;
  readonly showWarn: boolean;
  readonly hiddenCategories: readonly AlertCategory[];
}

export interface AlertsPanelOptions {
  readonly onSelectNode: (node: TopologyNode) => void;
  readonly onCollapseChange?: (collapsed: boolean) => void;
}

export interface AlertsPanelHandle {
  readonly element: HTMLElement;
  readonly update: (
    nodes: readonly TopologyNode[],
    alertsById?: ReadonlyMap<string, readonly NodeAlert[]>,
    thresholdsConfig?: ThresholdsConfig
  ) => void;
  readonly isCollapsed: () => boolean;
  readonly destroy: () => void;
}

interface NodeAlertEntry {
  readonly node: TopologyNode;
  readonly title: string;
  readonly alerts: readonly NodeAlert[];
  readonly hasIntruder: boolean;
  readonly hasIpConflict: boolean;
  readonly hasCrit: boolean;
}

const DEFAULT_STATE: AlertsPanelState = {
  collapsed: false,
  filtersCollapsed: true,
  showCrit: true,
  showWarn: true,
  hiddenCategories: []
};

const TOGGLE_ICON_SIZE = 12;
let filtersBodySeq = 0;

function isValidCategory(value: unknown): value is AlertCategory {
  return typeof value === 'string' && ALERT_CATEGORY_META.has(value as AlertCategory);
}

function detectCompactAlertsViewport(): boolean {
  if (typeof globalThis.matchMedia !== 'function') return false;
  return globalThis.matchMedia('(max-width: 720px), (pointer: coarse)').matches;
}

function loadState(storageKey: string): AlertsPanelState {
  const defaultCollapsed = detectCompactAlertsViewport();
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return { ...DEFAULT_STATE, collapsed: defaultCollapsed };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_STATE, collapsed: defaultCollapsed };
    }
    const obj = parsed as Record<string, unknown>;
    const hidden = Array.isArray(obj.hiddenCategories)
      ? obj.hiddenCategories.filter(isValidCategory)
      : [];
    return {
      collapsed: typeof obj.collapsed === 'boolean' ? obj.collapsed : defaultCollapsed,
      filtersCollapsed: typeof obj.filtersCollapsed === 'boolean' ? obj.filtersCollapsed : true,
      showCrit: typeof obj.showCrit === 'boolean' ? obj.showCrit : true,
      showWarn: typeof obj.showWarn === 'boolean' ? obj.showWarn : true,
      hiddenCategories: hidden
    };
  } catch {
    return { ...DEFAULT_STATE, collapsed: defaultCollapsed };
  }
}

function saveState(storageKey: string, state: AlertsPanelState): void {
  try {
    globalThis.localStorage?.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Ignore quota/blocked storage
  }
}

function collectEntries(
  nodes: readonly TopologyNode[],
  alertsById?: ReadonlyMap<string, readonly NodeAlert[]>,
  thresholdsConfig?: ThresholdsConfig
): {
  entries: NodeAlertEntry[];
  critNodes: number;
  warnNodes: number;
  categoryCounts: Map<AlertCategory, number>;
} {
  const entries: NodeAlertEntry[] = [];
  const categoryCounts = new Map<AlertCategory, number>();
  let critNodes = 0;
  let warnNodes = 0;

  for (const node of nodes) {
    const alerts = alertsById?.get(node.id) ?? getNodeAlerts(node, thresholdsConfig);
    if (alerts.length === 0) continue;
    const hasIntruder = alerts.some((a) => a.category === 'intruder');
    const hasIpConflict = alerts.some((a) => a.category === 'ip_conflict');
    const hasCrit = alerts.some((a) => a.level === 'crit');
    if (hasCrit) critNodes += 1;
    else warnNodes += 1;
    for (const alert of alerts) {
      categoryCounts.set(alert.category, (categoryCounts.get(alert.category) ?? 0) + 1);
    }
    entries.push({
      node,
      title: resolveNodeTitleText(node),
      alerts,
      hasIntruder,
      hasIpConflict,
      hasCrit
    });
  }

  entries.sort((a, b) => {
    if (a.hasIntruder !== b.hasIntruder) return a.hasIntruder ? -1 : 1;
    if (a.hasIpConflict !== b.hasIpConflict) return a.hasIpConflict ? -1 : 1;
    if (a.hasCrit !== b.hasCrit) return a.hasCrit ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  return { entries, critNodes, warnNodes, categoryCounts };
}

function makeCheckboxChip(
  className: string,
  filterKey: string,
  checked: boolean,
  iconKey: AlertIconKey,
  iconColor: string,
  labelText: string,
  onChange: (nextChecked: boolean) => void
): HTMLLabelElement {
  const label = hEl('label', className);
  const input = globalThis.document.createElement('input');
  input.type = 'checkbox';
  input.name = `sb-alert-filter-${filterKey}`;
  input.dataset.filterKey = filterKey;
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  const icon = createFaIconSvg(FA_ALERT_ICONS[iconKey], { size: 11, fill: iconColor });
  label.append(input, icon, globalThis.document.createTextNode(` ${labelText}`));
  return label;
}

export function createAlertsPanel(baseUrl: string, options: AlertsPanelOptions): AlertsPanelHandle {
  const storageKey = `snmp-bridge:alerts-panel:${baseUrl}`;
  let state: AlertsPanelState = loadState(storageKey);
  let lastNodes: readonly TopologyNode[] = [];
  let lastAlertsById: ReadonlyMap<string, readonly NodeAlert[]> | undefined;
  let lastThresholdsConfig: ThresholdsConfig | undefined;
  let lastRenderSignature = '';
  let lastFiltersSignature = '';

  const panel = hEl('aside', 'sb-alerts-panel');
  panel.setAttribute('aria-label', 'Alertas activas');

  const collapsedTab = hEl('button', 'sb-alerts-tab');
  collapsedTab.type = 'button';
  collapsedTab.setAttribute('aria-label', 'Mostrar panel de alertas');
  collapsedTab.setAttribute('title', 'Mostrar alertas activas');

  const inner = hEl('div', 'sb-alerts-inner');

  const header = hEl('div', 'sb-alerts-head');
  const headText = hEl('div', 'sb-alerts-head-text');
  const titleEl = hEl('div', 'sb-alerts-title', 'Alertas (0)');
  const countsEl = hEl('div', 'sb-alerts-counts');
  headText.append(titleEl, countsEl);

  const toggleBtn = hEl('button', 'sb-alerts-toggle');
  toggleBtn.type = 'button';
  toggleBtn.appendChild(createFaIconSvg(FA_UI_ICONS.caretRight, { size: TOGGLE_ICON_SIZE }));
  toggleBtn.setAttribute('aria-label', 'Ocultar panel de alertas');
  toggleBtn.setAttribute('title', 'Ocultar alertas');
  header.append(headText, toggleBtn);

  filtersBodySeq += 1;
  const filtersBodyId = `sb-alerts-filters-body-${String(filtersBodySeq)}`;

  const filtersWrap = hEl('div', 'sb-alerts-filters');
  const filtersToggle = hEl('button', 'sb-alerts-filters-toggle');
  filtersToggle.type = 'button';
  filtersToggle.setAttribute('aria-controls', filtersBodyId);
  const filtersToggleLabel = hEl('span', 'sb-alerts-filters-label');
  filtersToggleLabel.append(
    createFaIconSvg(FA_UI_ICONS.caretRight, { size: 10 }),
    globalThis.document.createTextNode(' Filtros')
  );
  const filtersToggleMeta = hEl('span', 'sb-alerts-filters-meta');
  filtersToggle.append(filtersToggleLabel, filtersToggleMeta);

  const filtersBody = hEl('div', 'sb-alerts-filters-body');
  filtersBody.id = filtersBodyId;
  const sevSection = hEl('div', 'sb-alerts-filter-group');
  sevSection.setAttribute('role', 'group');
  const sevTitleId = `${filtersBodyId}-sev-title`;
  sevSection.setAttribute('aria-labelledby', sevTitleId);
  const sevTitle = hEl('div', 'sb-alerts-filter-title', 'Severidad');
  sevTitle.id = sevTitleId;
  const severityRow = hEl('div', 'sb-alerts-filter-row');
  sevSection.append(sevTitle, severityRow);

  const catSection = hEl('div', 'sb-alerts-filter-group');
  catSection.setAttribute('role', 'group');
  const catTitleId = `${filtersBodyId}-cat-title`;
  catSection.setAttribute('aria-labelledby', catTitleId);
  const catHeader = hEl('div', 'sb-alerts-filter-group-hdr');
  const catTitle = hEl('span', 'sb-alerts-filter-title', 'Categorías');
  catTitle.id = catTitleId;
  const bulkRow = hEl('div', 'sb-alerts-filter-actions');
  const checkAllBtn = hEl('button', 'sb-alerts-bulk-btn', 'Todas');
  checkAllBtn.type = 'button';
  checkAllBtn.dataset.action = 'check-all';
  checkAllBtn.title = 'Tildar todas las categorías';
  const uncheckAllBtn = hEl('button', 'sb-alerts-bulk-btn', 'Ninguna');
  uncheckAllBtn.type = 'button';
  uncheckAllBtn.dataset.action = 'uncheck-all';
  uncheckAllBtn.title = 'Destildar todas las categorías';
  bulkRow.append(checkAllBtn, uncheckAllBtn);
  catHeader.append(catTitle, bulkRow);
  const onCheckAll = (): void => {
    persistAndRender({ ...state, hiddenCategories: [] });
  };
  const onUncheckAll = (): void => {
    persistAndRender({
      ...state,
      hiddenCategories: [...ALERT_CATEGORY_META.keys()]
    });
  };
  checkAllBtn.addEventListener('click', onCheckAll);
  uncheckAllBtn.addEventListener('click', onUncheckAll);
  const categoryRow = hEl('div', 'sb-alerts-filter-row sb-alerts-cat-row');
  catSection.append(catHeader, categoryRow);

  filtersBody.append(sevSection, catSection);
  filtersWrap.append(filtersToggle, filtersBody);

  const listEl = hEl('div', 'sb-alerts-list');
  let cachedScrollTop = 0;
  const onListScroll = (): void => {
    cachedScrollTop = listEl.scrollTop;
  };
  listEl.addEventListener('scroll', onListScroll, { passive: true });
  inner.append(header, filtersWrap, listEl);
  panel.append(collapsedTab, inner);

  const persistAndRender = (next: AlertsPanelState): void => {
    const collapsedChanged = next.collapsed !== state.collapsed;
    state = next;
    saveState(storageKey, state);
    applyCollapsedUi();
    render();
    if (collapsedChanged) options.onCollapseChange?.(state.collapsed);
  };

  const applyCollapsedUi = (): void => {
    panel.classList.toggle('sb-collapsed', state.collapsed);
    toggleBtn.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true');
    collapsedTab.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true');
    filtersBody.classList.toggle('sb-hidden', state.filtersCollapsed);
    filtersToggle.setAttribute('aria-expanded', state.filtersCollapsed ? 'false' : 'true');
    filtersToggleLabel.textContent = '';
    filtersToggleLabel.append(
      createFaIconSvg(state.filtersCollapsed ? FA_UI_ICONS.caretRight : FA_UI_ICONS.caretDown, {
        size: 10
      }),
      globalThis.document.createTextNode(' Filtros')
    );
  };

  const buildRenderSignature = (
    entries: readonly NodeAlertEntry[],
    critNodes: number,
    warnNodes: number,
    categoryCounts: ReadonlyMap<AlertCategory, number>
  ): string => {
    const entrySig = entries.map((e) => {
      const n = e.node;
      const alertsSig = e.alerts.map((a) => `${a.category}:${a.level}:${a.label}`).join(',');
      const cpu = 'cpu_pct' in n ? (n.cpu_pct ?? '') : '';
      const mem = 'mem_used_pct' in n ? (n.mem_used_pct ?? '') : '';
      const temp = 'temp_c' in n ? (n.temp_c ?? '') : '';
      const band = 'band' in n ? (n.band ?? '') : '';
      const rssi = 'rssi' in n ? (n.rssi ?? '') : '';
      const prnStatus = 'printer' in n && n.printer ? n.printer.hr_status : '';
      const prnPages = 'printer' in n && n.printer ? (n.printer.total_pages ?? '') : '';
      return `${n.id}|${e.title}|${n.ip ?? ''}|${n.mac ?? ''}|${n.status}|${n.source ?? ''}|${String(cpu)}|${String(mem)}|${String(temp)}|${String(band)}|${String(rssi)}|${prnStatus}|${String(prnPages)}|${n.icon_kind ?? ''}|${n.alert_mode ?? ''}|${n.is_intruder ? '1' : '0'}|${n.saved ? '1' : '0'}|${alertsSig}`;
    });
    const catSig = [...categoryCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${String(v)}`)
      .join(',');
    return JSON.stringify({
      collapsed: state.collapsed,
      filtersCollapsed: state.filtersCollapsed,
      showCrit: state.showCrit,
      showWarn: state.showWarn,
      hidden: [...state.hiddenCategories].sort(),
      critNodes,
      warnNodes,
      catSig,
      thresholds: lastThresholdsConfig ?? null,
      entries: entrySig
    });
  };

  const renderFiltersIfChanged = (
    critNodes: number,
    warnNodes: number,
    categoryCounts: ReadonlyMap<AlertCategory, number>,
    hiddenSet: ReadonlySet<AlertCategory>,
    focusedKey: string | undefined
  ): void => {
    const filtersSig = JSON.stringify({
      showCrit: state.showCrit,
      showWarn: state.showWarn,
      hidden: [...state.hiddenCategories].sort(),
      critNodes,
      warnNodes,
      cats: [...categoryCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${String(v)}`)
    });
    if (filtersSig === lastFiltersSignature) return;
    lastFiltersSignature = filtersSig;
    const allCats = ALERT_CATEGORY_META.size;
    checkAllBtn.disabled = hiddenSet.size === 0;
    uncheckAllBtn.disabled = hiddenSet.size >= allCats;
    severityRow.textContent = '';
    severityRow.append(
      makeCheckboxChip(
        'sb-alert-chk sb-alert-chk-crit',
        'sev:crit',
        state.showCrit,
        'crit',
        '#ef4444',
        `Críticos (${String(critNodes)})`,
        (checked) => {
          persistAndRender({ ...state, showCrit: checked });
        }
      ),
      makeCheckboxChip(
        'sb-alert-chk sb-alert-chk-warn',
        'sev:warn',
        state.showWarn,
        'warn',
        '#f59e0b',
        `Advertencias (${String(warnNodes)})`,
        (checked) => {
          persistAndRender({ ...state, showWarn: checked });
        }
      )
    );

    categoryRow.textContent = '';
    for (const [cat, meta] of ALERT_CATEGORY_META) {
      const count = categoryCounts.get(cat) ?? 0;
      const checked = !hiddenSet.has(cat);
      const cls =
        count === 0
          ? 'sb-alert-chk sb-alert-chk-cat sb-alert-chk-empty'
          : 'sb-alert-chk sb-alert-chk-cat';
      categoryRow.appendChild(
        makeCheckboxChip(
          cls,
          `cat:${cat}`,
          checked,
          meta.icon,
          'currentColor',
          `${meta.label} (${String(count)})`,
          (isChecked) => {
            const nextHidden = new Set(state.hiddenCategories);
            if (isChecked) nextHidden.delete(cat);
            else nextHidden.add(cat);
            persistAndRender({ ...state, hiddenCategories: [...nextHidden] });
          }
        )
      );
    }

    if (focusedKey) {
      const nextFocus = [...filtersWrap.querySelectorAll<HTMLInputElement>('input')].find(
        (el) => el.dataset.filterKey === focusedKey
      );
      nextFocus?.focus();
    }
  };

  const renderAlertItems = (
    entries: readonly NodeAlertEntry[],
    hiddenSet: ReadonlySet<AlertCategory>,
    focusedNodeId: string | undefined
  ): number => {
    listEl.textContent = '';
    let visibleCount = 0;
    for (const entry of entries) {
      const visibleAlerts = entry.alerts.filter((alert) => {
        if (alert.level === 'crit' && !state.showCrit) return false;
        if (alert.level === 'warn' && !state.showWarn) return false;
        return !hiddenSet.has(alert.category);
      });
      if (visibleAlerts.length === 0) continue;
      visibleCount += 1;

      const itemLevel = visibleAlerts.some((a) => a.level === 'crit') ? 'crit' : 'warn';
      const title = resolveNodeTitleText(entry.node);
      const summary = visibleAlerts.map((a) => a.label).join(' · ');
      const btn = hEl('button', `sb-alert-item sb-alert-${itemLevel}`);
      btn.type = 'button';
      btn.dataset.alertNodeId = entry.node.id;
      btn.title = `${title} — ${summary}`;
      btn.addEventListener('click', () => options.onSelectNode(entry.node));
      btn.appendChild(renderStandaloneNodeCardSvg(entry.node, lastThresholdsConfig, entry.alerts));
      listEl.appendChild(btn);
    }

    if (focusedNodeId) {
      const nextItem = [...listEl.querySelectorAll<HTMLButtonElement>('.sb-alert-item')].find(
        (b) => b.dataset.alertNodeId === focusedNodeId
      );
      nextItem?.focus();
    }
    return visibleCount;
  };

  const render = (): void => {
    const { entries, critNodes, warnNodes, categoryCounts } = collectEntries(
      lastNodes,
      lastAlertsById,
      lastThresholdsConfig
    );
    const sig = buildRenderSignature(entries, critNodes, warnNodes, categoryCounts);
    if (sig === lastRenderSignature) return;
    if (hasSelectionInside(panel)) return;
    lastRenderSignature = sig;

    const active = globalThis.document.activeElement;
    const focusedKey =
      active instanceof globalThis.HTMLInputElement && panel.contains(active)
        ? active.dataset.filterKey
        : undefined;
    const focusedNodeId =
      active instanceof globalThis.HTMLButtonElement &&
      active.classList.contains('sb-alert-item') &&
      listEl.contains(active)
        ? active.dataset.alertNodeId
        : undefined;

    const totalNodes = entries.length;
    const hiddenSet = new Set<AlertCategory>(state.hiddenCategories);

    titleEl.textContent = `Alertas (${String(totalNodes)})`;
    countsEl.textContent = '';
    countsEl.append(
      createFaIconSvg(FA_ALERT_ICONS.crit, { size: 11, fill: '#ef4444' }),
      globalThis.document.createTextNode(` ${String(critNodes)} · `),
      createFaIconSvg(FA_ALERT_ICONS.warn, { size: 11, fill: '#f59e0b' }),
      globalThis.document.createTextNode(` ${String(warnNodes)}`)
    );

    collapsedTab.textContent = '';
    collapsedTab.append(
      createFaIconSvg(FA_ALERT_ICONS.warn, { size: 12 }),
      globalThis.document.createTextNode(` ${String(totalNodes)}`)
    );
    collapsedTab.classList.toggle('sb-crit', critNodes > 0);
    collapsedTab.classList.toggle('sb-warn', critNodes === 0 && warnNodes > 0);

    renderFiltersIfChanged(critNodes, warnNodes, categoryCounts, hiddenSet, focusedKey);
    const visibleCount = renderAlertItems(entries, hiddenSet, focusedNodeId);

    if (visibleCount === 0) {
      const emptyMsg =
        totalNodes === 0
          ? 'Sin alertas activas.'
          : `Ninguna alerta coincide con los filtros (${String(totalNodes)} oculta(s) por filtros).`;
      listEl.appendChild(hEl('div', 'sb-alerts-empty', emptyMsg));
    }

    const totalChipCount = ALERT_CATEGORY_META.size + 2;
    const activeChipCount =
      (state.showCrit ? 1 : 0) +
      (state.showWarn ? 1 : 0) +
      (ALERT_CATEGORY_META.size - hiddenSet.size);
    const hasHiddenByFilter = totalNodes > 0 && visibleCount < totalNodes;
    filtersToggleMeta.classList.toggle('sb-filtered', hasHiddenByFilter);
    filtersToggleMeta.textContent = hasHiddenByFilter
      ? `${String(visibleCount)}/${String(totalNodes)} visibles`
      : `${String(activeChipCount)}/${String(totalChipCount)}`;
    if (visibleCount === 0) {
      cachedScrollTop = 0;
    } else if (cachedScrollTop > 0) {
      listEl.scrollTop = cachedScrollTop;
    }
  };

  const onCollapse = (): void => persistAndRender({ ...state, collapsed: true });
  const onExpand = (): void => persistAndRender({ ...state, collapsed: false });
  const onToggleFilters = (): void =>
    persistAndRender({ ...state, filtersCollapsed: !state.filtersCollapsed });
  toggleBtn.addEventListener('click', onCollapse);
  collapsedTab.addEventListener('click', onExpand);
  filtersToggle.addEventListener('click', onToggleFilters);

  applyCollapsedUi();
  render();
  options.onCollapseChange?.(state.collapsed);

  return {
    element: panel,
    update: (nodes, alertsById, thresholdsConfig) => {
      lastNodes = nodes;
      lastAlertsById = alertsById;
      lastThresholdsConfig = thresholdsConfig;
      render();
    },
    isCollapsed: () => state.collapsed,
    destroy: () => {
      listEl.removeEventListener('scroll', onListScroll);
      toggleBtn.removeEventListener('click', onCollapse);
      collapsedTab.removeEventListener('click', onExpand);
      filtersToggle.removeEventListener('click', onToggleFilters);
      checkAllBtn.removeEventListener('click', onCheckAll);
      uncheckAllBtn.removeEventListener('click', onUncheckAll);
      panel.remove();
    }
  };
}
