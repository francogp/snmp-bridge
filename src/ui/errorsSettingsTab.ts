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
import type { LoadingState } from './loadingState.ts';
import { createLogFilterSelect, createLogTabShell } from './logSettingsTabHelpers.ts';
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

export function copyTextSyncFallback(text: string): boolean {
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
  const cleanups: Array<() => void> = [];
  const rowCleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);

  const sourceSelect = createLogFilterSelect('sb-errors-source', 'Filtrar por fuente', [
    ['', 'Todas las fuentes'],
    ['server', 'Servidor'],
    ['client', 'Cliente']
  ]);
  const levelSelect = createLogFilterSelect('sb-errors-level', 'Filtrar por nivel', [
    ['', 'Todos los niveles'],
    ['error', 'Error'],
    ['warn', 'Advertencia']
  ]);

  let payload: ErrorLogListPayload | null = null;
  let selectedId: number | null = null;
  let loadingState: LoadingState = 'idle';

  const getQuery = (): ErrorLogsQuery => {
    const rawSource = sourceSelect.value;
    const rawLevel = levelSelect.value;
    const q = shell.searchInput.value.trim();
    return {
      ...(isErrorLogSource(rawSource) ? { source: rawSource } : {}),
      ...(isErrorLogLevel(rawLevel) ? { level: rawLevel } : {}),
      ...(q.length > 0 ? { q } : {})
    };
  };

  const shell = createLogTabShell({
    searchName: 'sb-errors-search',
    searchPlaceholder: 'Buscar módulo, mensaje o stack…',
    searchAriaLabel: 'Buscar errores',
    initialCountText: `0 / ${String(ERROR_LOG_LIMIT)}`,
    clearLabel: 'Limpiar registro',
    confirmAriaLabel: 'Confirmar limpieza del registro de errores',
    confirmText: '¿Eliminar todos los errores guardados en la base de datos?',
    loadingLabel: 'Cargando registro de errores…',
    columnCount: 5,
    bind,
    onRefresh: () => opts.onRefresh?.(getQuery()),
    onClear: opts.onClear,
    onNotify: opts.onNotify,
    onRetry: opts.onRetry,
    onAfterClear: () => renderTable()
  });

  shell.toolbar.append(
    sourceSelect,
    levelSelect,
    shell.searchInput,
    shell.countLabel,
    shell.refreshBtn,
    shell.clearBtn
  );

  const sortState = createSortableHeaders<ErrorSortKey>({
    headRow: shell.headRow,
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

  shell.root.append(
    shell.loadingRegion.announcer,
    shell.loadingRegion.syncSlot,
    shell.toolbar,
    shell.confirmBar,
    shell.tableWrap,
    detailCard
  );

  const applyLoading = (next: LoadingState): void => {
    loadingState = next;
    if (next !== 'idle' && payload === null) {
      for (const fn of rowCleanups.splice(0)) fn();
    }
    shell.applyLoading(next, payload !== null, payload?.total ?? 0);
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
    shell.tbody.textContent = '';
    const activeKey = sortState.getKey() ?? 'ts';
    const errors = [...(payload?.errors ?? [])].sort((a, b) =>
      compareErrorEntries(a, b, activeKey, sortState.getDir())
    );
    const counts = payload?.counts ?? { server: 0, client: 0 };
    shell.countLabel.textContent = `${String(payload?.total ?? 0)} / ${String(ERROR_LOG_LIMIT)} · ${String(counts.server)} servidor · ${String(counts.client)} cliente`;
    shell.syncClearDisabled(payload?.total ?? 0);

    if (errors.length === 0) {
      shell.showEmptyRow(payload ? 'Sin errores registrados.' : 'Cargando…');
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
          shell.tbody.querySelectorAll<HTMLTableRowElement>('tr.sb-errors-row')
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
      shell.tbody.appendChild(tr);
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
    element: shell.root,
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
      if (payload === null && message.length > 0 && opts.onRetry) {
        for (const fn of rowCleanups.splice(0)) fn();
      }
      shell.showRetryRow(message, payload !== null);
    },
    reset: () => {
      shell.clearSearchTimer();
      payload = null;
      selectedId = null;
      shell.resetConfirm();
      applyLoading('idle');
      renderTable();
    },
    destroy: () => {
      shell.clearSearchTimer();
      shell.loadingRegion.destroy();
      for (const fn of rowCleanups.splice(0)) fn();
      for (const fn of cleanups.splice(0)) fn();
      shell.root.remove();
    }
  };
}
