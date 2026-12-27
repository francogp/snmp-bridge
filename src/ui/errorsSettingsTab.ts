/**
 * Admin-only `Opciones → Errores` debug log tab.
 * Displays up to 1,000 persisted server/client errors with filtering, detail view,
 * inline-confirmed clearing, and HTTP-LAN/iOS-safe clipboard copy buttons.
 */
import {
  ERROR_LOG_LIMIT,
  type ErrorLogEntry,
  type ErrorLogListPayload,
  formatErrorLogMarkdown,
  formatErrorTimestamp,
  isErrorLogLevel,
  isErrorLogSource
} from '../shared/errorLog.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import type { ErrorLogsQuery } from './errorsApi.ts';
import {
  applyBodyInert,
  createLoadingRegion,
  createRetryCard,
  createSkeletonTableRows,
  type LoadingState,
  syncLoadingShell
} from './loadingState.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';
import { createSortableHeaders, type TableSortDir } from './tableSort.ts';
import type { ToastOptions } from './toast.ts';

export interface ErrorsSettingsTabOptions {
  readonly onRefresh?: (query: ErrorLogsQuery) => void;
  readonly onClear?: () => Promise<boolean>;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onRetry?: () => void;
}

export interface ErrorsSettingsTabHandle {
  readonly element: HTMLElement;
  readonly update: (payload: ErrorLogListPayload | null) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly reset: () => void;
  readonly destroy: () => void;
}

const SEARCH_DEBOUNCE_MS = 200;

const BTN_ICON_SIZE = 13;
const SORT_ICON_SIZE = 10;

type ErrorSortKey = 'ts' | 'source' | 'level' | 'scope' | 'message';

const ERROR_SORT_COLUMNS: ReadonlyArray<{ readonly key: ErrorSortKey; readonly label: string }> = [
  { key: 'ts', label: 'Fecha' },
  { key: 'source', label: 'Fuente' },
  { key: 'level', label: 'Nivel' },
  { key: 'scope', label: 'Módulo' },
  { key: 'message', label: 'Mensaje' }
];

const ES_COLLATOR = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

function compareErrorEntries(
  a: ErrorLogEntry,
  b: ErrorLogEntry,
  key: ErrorSortKey,
  dir: TableSortDir
): number {
  const factor = dir === 'asc' ? 1 : -1;
  let cmp: number;
  if (key === 'ts') {
    cmp = a.ts - b.ts;
  } else if (key === 'source') {
    cmp = ES_COLLATOR.compare(a.source, b.source);
  } else if (key === 'level') {
    cmp = ES_COLLATOR.compare(a.level, b.level);
  } else if (key === 'scope') {
    cmp = ES_COLLATOR.compare(a.scope, b.scope);
  } else {
    cmp = ES_COLLATOR.compare(a.message, b.message);
  }
  if (cmp === 0) {
    if (a.ts !== b.ts) return b.ts - a.ts;
    return b.id - a.id;
  }
  return cmp * factor;
}

function copyTextSyncFallback(text: string): boolean {
  const doc = globalThis.document;
  if (!doc?.body) return false;
  const ta = doc.createElement('textarea');
  ta.value = text;
  ta.readOnly = true;
  ta.setAttribute('aria-hidden', 'true');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  ta.style.fontSize = '16px';
  doc.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    return typeof doc.execCommand === 'function' && doc.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

function selectElementText(el: HTMLElement): void {
  const doc = globalThis.document;
  if (!doc || typeof globalThis.getSelection !== 'function') return;
  try {
    const range = doc.createRange();
    range.selectNodeContents(el);
    const sel = globalThis.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch {
    // Ignore selection errors in test DOMs.
  }
}

export function createErrorsSettingsTab(opts: ErrorsSettingsTabOptions): ErrorsSettingsTabHandle {
  const root = hEl('div', 'sb-errors-tab');
  const cleanups: Array<() => void> = [];
  const rowCleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);

  const toolbar = hEl('div', 'sb-errors-toolbar');

  const sourceSelect = globalThis.document.createElement('select');
  sourceSelect.className = 'sb-select sb-errors-filter-select';
  sourceSelect.name = 'sb-errors-source';
  sourceSelect.setAttribute('aria-label', 'Filtrar por fuente');
  for (const [val, label] of [
    ['', 'Todas las fuentes'],
    ['server', 'Servidor'],
    ['client', 'Cliente']
  ] as const) {
    const o = hEl('option', '', label);
    o.value = val;
    sourceSelect.appendChild(o);
  }

  const levelSelect = globalThis.document.createElement('select');
  levelSelect.className = 'sb-select sb-errors-filter-select';
  levelSelect.name = 'sb-errors-level';
  levelSelect.setAttribute('aria-label', 'Filtrar por nivel');
  for (const [val, label] of [
    ['', 'Todos los niveles'],
    ['error', 'Error'],
    ['warn', 'Advertencia']
  ] as const) {
    const o = hEl('option', '', label);
    o.value = val;
    levelSelect.appendChild(o);
  }

  const searchInput = globalThis.document.createElement('input');
  searchInput.type = 'search';
  searchInput.name = 'sb-errors-search';
  searchInput.className = 'sb-input sb-errors-search';
  searchInput.placeholder = 'Buscar módulo, mensaje o stack…';
  searchInput.setAttribute('aria-label', 'Buscar errores');

  const countLabel = hEl('span', 'sb-errors-count', `0 / ${String(ERROR_LOG_LIMIT)}`);

  const refreshBtn = hEl('button', 'sb-btn sb-btn-sm');
  refreshBtn.type = 'button';
  refreshBtn.append(
    createFaIconSvg(FA_UI_ICONS.refresh, { size: BTN_ICON_SIZE }),
    globalThis.document.createTextNode('Refrescar')
  );

  const clearBtn = hEl('button', 'sb-btn sb-btn-sm sb-btn-danger');
  clearBtn.type = 'button';
  clearBtn.append(
    createFaIconSvg(FA_UI_ICONS.trash, { size: BTN_ICON_SIZE }),
    globalThis.document.createTextNode('Limpiar registro')
  );

  toolbar.append(sourceSelect, levelSelect, searchInput, countLabel, refreshBtn, clearBtn);

  const confirmBar = hEl('div', 'sb-errors-confirm');
  confirmBar.setAttribute('role', 'alertdialog');
  confirmBar.setAttribute('aria-label', 'Confirmar limpieza del registro de errores');
  confirmBar.hidden = true;
  const confirmText = hEl(
    'span',
    'sb-errors-confirm-text',
    '¿Eliminar todos los errores guardados en la base de datos?'
  );
  const confirmYesBtn = hEl('button', 'sb-btn sb-btn-sm sb-btn-danger', 'Sí, limpiar');
  confirmYesBtn.type = 'button';
  const confirmNoBtn = hEl('button', 'sb-btn sb-btn-sm', 'Cancelar');
  confirmNoBtn.type = 'button';
  confirmBar.append(confirmText, confirmYesBtn, confirmNoBtn);

  const tableWrap = hEl('div', 'sb-errors-table-wrap');
  const table = hEl('table', 'sb-errors-table');
  const thead = hEl('thead');
  const headRow = hEl('tr');
  const sortState = createSortableHeaders<ErrorSortKey>({
    headRow,
    columns: ERROR_SORT_COLUMNS,
    bind,
    buttonClass: 'sb-errors-sort-btn',
    iconClass: 'sb-errors-sort-ico',
    iconSize: SORT_ICON_SIZE,
    initialKey: 'ts',
    initialDir: 'desc',
    defaultDirFor: (key) => (key === 'ts' ? 'desc' : 'asc'),
    onChange: () => {
      renderTable();
    }
  });
  thead.appendChild(headRow);
  const tbody = hEl('tbody');
  table.append(thead, tbody);
  tableWrap.appendChild(table);

  const detailCard = hEl('section', 'sb-errors-detail');
  detailCard.setAttribute('aria-label', 'Detalle del error seleccionado');
  const detailHead = hEl('div', 'sb-errors-detail-head');
  const detailTitle = hEl(
    'div',
    'sb-errors-detail-title',
    'Seleccioná un error para ver su detalle'
  );
  const copyActions = hEl('div', 'sb-errors-copy-actions');
  const copyMdBtn = hEl('button', 'sb-btn sb-btn-sm');
  copyMdBtn.type = 'button';
  copyMdBtn.disabled = true;
  copyMdBtn.append(
    createFaIconSvg(FA_UI_ICONS.copy, { size: BTN_ICON_SIZE }),
    globalThis.document.createTextNode('Copiar error')
  );
  const copyJsonBtn = hEl('button', 'sb-btn sb-btn-sm');
  copyJsonBtn.type = 'button';
  copyJsonBtn.disabled = true;
  copyJsonBtn.append(
    createFaIconSvg(FA_UI_ICONS.copy, { size: BTN_ICON_SIZE }),
    globalThis.document.createTextNode('Copiar JSON')
  );
  copyActions.append(copyMdBtn, copyJsonBtn);
  detailHead.append(detailTitle, copyActions);

  const detailPre = hEl('pre', 'sb-errors-pre', '');
  detailPre.hidden = true;
  detailCard.append(detailHead, detailPre);

  const loadingRegion = createLoadingRegion({ label: 'Cargando registro de errores…' });
  root.append(
    loadingRegion.announcer,
    loadingRegion.syncSlot,
    toolbar,
    confirmBar,
    tableWrap,
    detailCard
  );

  let payload: ErrorLogListPayload | null = null;
  let selectedId: number | null = null;
  let clearing = false;
  let loadingState: LoadingState = 'idle';
  let searchTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearSearchTimer = (): void => {
    if (searchTimer !== null) {
      globalThis.clearTimeout(searchTimer);
      searchTimer = null;
    }
  };

  const applyLoading = (next: LoadingState): void => {
    loadingState = next;
    const isInitial = syncLoadingShell(loadingRegion, root, next, payload !== null);
    tableWrap.classList.toggle('sb-loading-dim', next === 'refreshing');
    applyBodyInert(tbody, isInitial, searchInput);
    if (isInitial) {
      for (const fn of rowCleanups.splice(0)) fn();
      tbody.textContent = '';
      tbody.appendChild(createSkeletonTableRows(5, 5));
    }
    refreshBtn.disabled = next !== 'idle';
    clearBtn.disabled = clearing || next !== 'idle' || (payload?.total ?? 0) === 0 || !opts.onClear;
  };

  const getQuery = (): ErrorLogsQuery => {
    const rawSource = sourceSelect.value;
    const rawLevel = levelSelect.value;
    const q = searchInput.value.trim();
    return {
      ...(isErrorLogSource(rawSource) ? { source: rawSource } : {}),
      ...(isErrorLogLevel(rawLevel) ? { level: rawLevel } : {}),
      ...(q.length > 0 ? { q } : {})
    };
  };

  const getSelectedEntry = (): ErrorLogEntry | null => {
    if (!payload || selectedId === null) return null;
    return payload.errors.find((e) => e.id === selectedId) ?? null;
  };

  const renderDetail = (): void => {
    const entry = getSelectedEntry();
    copyMdBtn.disabled = !entry;
    copyJsonBtn.disabled = !entry;
    if (!entry) {
      detailTitle.textContent = 'Seleccioná un error para ver su detalle';
      detailPre.hidden = true;
      detailPre.textContent = '';
      return;
    }
    detailTitle.textContent = `#${String(entry.id)} · ${entry.scope} (${entry.source} / ${entry.level})`;
    detailPre.hidden = false;
    detailPre.textContent = formatErrorLogMarkdown(entry);
  };

  const renderTable = (): void => {
    for (const fn of rowCleanups.splice(0)) fn();
    tbody.textContent = '';
    const activeKey = sortState.getKey() ?? 'ts';
    const errors = [...(payload?.errors ?? [])].sort((a, b) =>
      compareErrorEntries(a, b, activeKey, sortState.getDir())
    );
    const counts = payload?.counts ?? { server: 0, client: 0 };
    countLabel.textContent = `${String(payload?.total ?? 0)} / ${String(ERROR_LOG_LIMIT)} · ${String(counts.server)} servidor · ${String(counts.client)} cliente`;
    clearBtn.disabled = clearing || (payload?.total ?? 0) === 0 || !opts.onClear;

    if (errors.length === 0) {
      const tr = hEl('tr');
      const td = hEl('td', 'sb-errors-empty', payload ? 'Sin errores registrados.' : 'Cargando…');
      td.colSpan = 5;
      tr.appendChild(td);
      tbody.appendChild(tr);
      selectedId = null;
      renderDetail();
      return;
    }
    if (selectedId === null || !errors.some((e) => e.id === selectedId)) {
      selectedId = errors[0]?.id ?? null;
    }
    for (const entry of errors) {
      const tr = hEl('tr', 'sb-errors-row');
      tr.dataset.selected = entry.id === selectedId ? 'true' : 'false';
      tr.setAttribute('aria-selected', entry.id === selectedId ? 'true' : 'false');
      tr.tabIndex = 0;

      const tsTd = hEl('td', 'sb-errors-ts', formatErrorTimestamp(entry.ts));
      const srcTd = hEl('td');
      srcTd.appendChild(hEl('span', `sb-errors-badge sb-errors-src-${entry.source}`, entry.source));
      const lvlTd = hEl('td');
      lvlTd.appendChild(hEl('span', `sb-errors-badge sb-errors-lvl-${entry.level}`, entry.level));
      const scopeTd = hEl('td', 'sb-errors-scope', entry.scope);
      const msgTd = hEl('td', 'sb-errors-msg', entry.message);
      tr.append(tsTd, srcTd, lvlTd, scopeTd, msgTd);

      const selectRow = (): void => {
        selectedId = entry.id;
        for (const r of Array.from(
          tbody.querySelectorAll<HTMLTableRowElement>('tr.sb-errors-row')
        )) {
          const isSel = r === tr;
          r.dataset.selected = isSel ? 'true' : 'false';
          r.setAttribute('aria-selected', isSel ? 'true' : 'false');
        }
        renderDetail();
      };
      bind(tr, 'click', selectRow, rowCleanups);
      bind(
        tr,
        'keydown',
        (ev: Event) => {
          if (!(ev instanceof globalThis.KeyboardEvent)) return;
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            selectRow();
          }
        },
        rowCleanups
      );
      tbody.appendChild(tr);
    }
    renderDetail();
  };

  const copyPayload = (text: string, okTitle: string): void => {
    const warnFallback = (): void => {
      selectElementText(detailPre);
      opts.onNotify?.({
        tone: 'warn',
        title: 'No se pudo copiar automáticamente — texto seleccionado'
      });
    };
    const isSecure = Boolean(globalThis.isSecureContext);
    const clip = globalThis.navigator?.clipboard;
    if (isSecure && typeof clip?.writeText === 'function') {
      void clip
        .writeText(text)
        .then(() => {
          opts.onNotify?.({ tone: 'ok', title: okTitle });
        })
        .catch(() => {
          warnFallback();
        });
      return;
    }
    if (copyTextSyncFallback(text)) {
      opts.onNotify?.({ tone: 'ok', title: okTitle });
      return;
    }
    warnFallback();
  };

  bind(sourceSelect, 'change', () => opts.onRefresh?.(getQuery()));
  bind(levelSelect, 'change', () => opts.onRefresh?.(getQuery()));
  bind(searchInput, 'input', () => {
    clearSearchTimer();
    searchTimer = globalThis.setTimeout(() => {
      searchTimer = null;
      opts.onRefresh?.(getQuery());
    }, SEARCH_DEBOUNCE_MS);
  });
  bind(refreshBtn, 'click', () => opts.onRefresh?.(getQuery()));

  bind(clearBtn, 'click', () => {
    if (clearing || !opts.onClear) return;
    confirmBar.hidden = false;
  });
  bind(confirmNoBtn, 'click', () => {
    confirmBar.hidden = true;
  });
  bind(confirmYesBtn, 'click', () => {
    if (clearing || !opts.onClear) return;
    clearing = true;
    confirmBar.hidden = true;
    confirmYesBtn.disabled = true;
    clearBtn.disabled = true;
    void opts.onClear().finally(() => {
      clearing = false;
      confirmYesBtn.disabled = false;
      renderTable();
    });
  });

  bind(copyMdBtn, 'click', () => {
    const entry = getSelectedEntry();
    if (!entry) return;
    copyPayload(formatErrorLogMarkdown(entry), 'Error copiado al portapapeles');
  });
  bind(copyJsonBtn, 'click', () => {
    const entry = getSelectedEntry();
    if (!entry) return;
    copyPayload(JSON.stringify(entry, null, 2), 'JSON copiado al portapapeles');
  });

  renderTable();

  return {
    element: root,
    update: (next) => {
      payload = next;
      if (loadingState !== 'idle') applyLoading('idle');
      renderTable();
    },
    setLoading: (state) => {
      applyLoading(state);
    },
    setError: (message) => {
      applyLoading('idle');
      if (message.length > 0) opts.onNotify?.({ tone: 'error', title: message });
      if (payload === null && message.length > 0 && opts.onRetry) {
        for (const fn of rowCleanups.splice(0)) fn();
        tbody.textContent = '';
        const tr = hEl('tr');
        const td = hEl('td');
        td.colSpan = 5;
        td.appendChild(createRetryCard(message, opts.onRetry));
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
    },
    reset: () => {
      clearSearchTimer();
      payload = null;
      selectedId = null;
      confirmBar.hidden = true;
      applyLoading('idle');
      renderTable();
    },
    destroy: () => {
      clearSearchTimer();
      loadingRegion.destroy();
      for (const fn of rowCleanups.splice(0)) fn();
      for (const fn of cleanups.splice(0)) fn();
      root.remove();
    }
  };
}
