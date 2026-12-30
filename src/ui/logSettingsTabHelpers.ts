/**
 * Shared UI shell helpers for admin diagnostic log tabs (`errorsSettingsTab.ts` and
 * `topologyMovesSettingsTab.ts`): toolbar, inline clear confirmation bar, loading region,
 * empty/retry table rows, and debounced search binding.
 */
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import {
  applyBodyInert,
  createLoadingRegion,
  createRetryCard,
  createSkeletonTableRows,
  type LoadingState,
  syncLoadingShell
} from './loadingState.ts';
import { type DomEventBindFn, hEl } from './svgDom.ts';
import type { ToastOptions } from './toast.ts';

const SEARCH_DEBOUNCE_MS = 200;
const BTN_ICON_SIZE = 13;

export interface LogTabShellOptions {
  readonly searchName: string;
  readonly searchPlaceholder: string;
  readonly searchAriaLabel: string;
  readonly initialCountText: string;
  readonly clearLabel: string;
  readonly confirmAriaLabel: string;
  readonly confirmText: string;
  readonly loadingLabel: string;
  readonly columnCount: number;
  readonly bind: DomEventBindFn;
  readonly onRefresh: () => void;
  readonly onClear?: (() => Promise<boolean>) | undefined;
  readonly onNotify?: ((opts: ToastOptions) => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onAfterClear?: (() => void) | undefined;
}

export interface LogTabShell {
  readonly root: HTMLDivElement;
  readonly toolbar: HTMLDivElement;
  readonly searchInput: HTMLInputElement;
  readonly countLabel: HTMLSpanElement;
  readonly refreshBtn: HTMLButtonElement;
  readonly clearBtn: HTMLButtonElement;
  readonly confirmBar: HTMLDivElement;
  readonly tableWrap: HTMLDivElement;
  readonly table: HTMLTableElement;
  readonly headRow: HTMLTableRowElement;
  readonly tbody: HTMLTableSectionElement;
  readonly loadingRegion: ReturnType<typeof createLoadingRegion>;
  readonly isClearing: () => boolean;
  readonly applyLoading: (next: LoadingState, hasData: boolean, totalCount: number) => void;
  readonly syncClearDisabled: (totalCount: number) => void;
  readonly showEmptyRow: (text: string) => void;
  readonly showRetryRow: (message: string, hasData: boolean) => void;
  readonly clearSearchTimer: () => void;
  readonly resetConfirm: () => void;
}

export function createLogFilterSelect(
  name: string,
  ariaLabel: string,
  options: ReadonlyArray<readonly [string, string]>
): HTMLSelectElement {
  const select = globalThis.document.createElement('select');
  select.className = 'sb-select sb-errors-filter-select';
  select.name = name;
  select.setAttribute('aria-label', ariaLabel);
  for (const [val, label] of options) {
    const o = hEl('option', '', label);
    o.value = val;
    select.appendChild(o);
  }
  return select;
}

export function createLogTabShell(opts: LogTabShellOptions): LogTabShell {
  const root = hEl('div', 'sb-errors-tab');
  const toolbar = hEl('div', 'sb-errors-toolbar');

  const searchInput = globalThis.document.createElement('input');
  searchInput.type = 'search';
  searchInput.name = opts.searchName;
  searchInput.className = 'sb-input sb-errors-search';
  searchInput.placeholder = opts.searchPlaceholder;
  searchInput.setAttribute('aria-label', opts.searchAriaLabel);

  const countLabel = hEl('span', 'sb-errors-count', opts.initialCountText);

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
    globalThis.document.createTextNode(opts.clearLabel)
  );

  const confirmBar = hEl('div', 'sb-errors-confirm');
  confirmBar.setAttribute('role', 'alertdialog');
  confirmBar.setAttribute('aria-label', opts.confirmAriaLabel);
  confirmBar.hidden = true;
  const confirmTextEl = hEl('span', 'sb-errors-confirm-text', opts.confirmText);
  const confirmYesBtn = hEl('button', 'sb-btn sb-btn-sm sb-btn-danger', 'Sí, limpiar');
  confirmYesBtn.type = 'button';
  const confirmNoBtn = hEl('button', 'sb-btn sb-btn-sm', 'Cancelar');
  confirmNoBtn.type = 'button';
  confirmBar.append(confirmTextEl, confirmYesBtn, confirmNoBtn);

  const tableWrap = hEl('div', 'sb-errors-table-wrap');
  const table = hEl('table', 'sb-errors-table');
  const thead = hEl('thead');
  const headRow = hEl('tr');
  thead.appendChild(headRow);
  const tbody = hEl('tbody');
  table.append(thead, tbody);
  tableWrap.appendChild(table);

  const loadingRegion = createLoadingRegion({ label: opts.loadingLabel });

  let clearing = false;
  let searchTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearSearchTimer = (): void => {
    if (searchTimer !== null) {
      globalThis.clearTimeout(searchTimer);
      searchTimer = null;
    }
  };

  const syncClearDisabled = (totalCount: number): void => {
    clearBtn.disabled = clearing || totalCount === 0 || !opts.onClear;
  };

  const applyLoading = (next: LoadingState, hasData: boolean, totalCount: number): void => {
    const isInitial = syncLoadingShell(loadingRegion, root, next, hasData);
    tableWrap.classList.toggle('sb-loading-dim', next === 'refreshing');
    applyBodyInert(tbody, isInitial, searchInput);
    if (isInitial) {
      tbody.textContent = '';
      tbody.appendChild(createSkeletonTableRows(opts.columnCount, opts.columnCount));
    }
    refreshBtn.disabled = next !== 'idle';
    clearBtn.disabled = clearing || next !== 'idle' || totalCount === 0 || !opts.onClear;
  };

  const showEmptyRow = (text: string): void => {
    tbody.textContent = '';
    const tr = hEl('tr');
    const td = hEl('td', 'sb-errors-empty', text);
    td.colSpan = opts.columnCount;
    tr.appendChild(td);
    tbody.appendChild(tr);
  };

  const showRetryRow = (message: string, hasData: boolean): void => {
    if (message.length > 0) opts.onNotify?.({ tone: 'error', title: message });
    if (!hasData && message.length > 0 && opts.onRetry) {
      tbody.textContent = '';
      const tr = hEl('tr');
      const td = hEl('td');
      td.colSpan = opts.columnCount;
      td.appendChild(createRetryCard(message, opts.onRetry));
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
  };

  opts.bind(searchInput, 'input', () => {
    clearSearchTimer();
    searchTimer = globalThis.setTimeout(() => {
      searchTimer = null;
      opts.onRefresh();
    }, SEARCH_DEBOUNCE_MS);
  });
  opts.bind(refreshBtn, 'click', opts.onRefresh);
  opts.bind(clearBtn, 'click', () => {
    if (clearing || !opts.onClear) return;
    confirmBar.hidden = false;
  });
  opts.bind(confirmNoBtn, 'click', () => {
    confirmBar.hidden = true;
  });
  opts.bind(confirmYesBtn, 'click', () => {
    if (clearing || !opts.onClear) return;
    clearing = true;
    confirmBar.hidden = true;
    confirmYesBtn.disabled = true;
    clearBtn.disabled = true;
    void opts.onClear().finally(() => {
      clearing = false;
      confirmYesBtn.disabled = false;
      opts.onAfterClear?.();
    });
  });

  return {
    root,
    toolbar,
    searchInput,
    countLabel,
    refreshBtn,
    clearBtn,
    confirmBar,
    tableWrap,
    table,
    headRow,
    tbody,
    loadingRegion,
    isClearing: () => clearing,
    applyLoading,
    syncClearDisabled,
    showEmptyRow,
    showRetryRow,
    clearSearchTimer,
    resetConfirm: () => {
      confirmBar.hidden = true;
    }
  };
}

export function mountStandardLogTabShell(shell: LogTabShell, filterSelect: HTMLElement): void {
  shell.toolbar.append(
    filterSelect,
    shell.searchInput,
    shell.countLabel,
    shell.refreshBtn,
    shell.clearBtn
  );
  shell.root.append(
    shell.loadingRegion.announcer,
    shell.loadingRegion.syncSlot,
    shell.toolbar,
    shell.confirmBar,
    shell.tableWrap
  );
}

export interface LogTabLifecycleMethods<TPayload extends { readonly total: number }> {
  readonly element: HTMLElement;
  readonly update: (next: TPayload | null) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly reset: () => void;
  readonly destroy: () => void;
}

export interface LogTabLifecycleHooks<TPayload extends { readonly total: number }> {
  readonly onUpdate: (next: TPayload | null) => void;
  readonly onRender: () => void;
  readonly onReset?: () => void;
}

export function createLogTabLifecycle<TPayload extends { readonly total: number }>(
  shell: LogTabShell,
  cleanups: Array<() => void>,
  hooks: LogTabLifecycleHooks<TPayload>
): LogTabLifecycleMethods<TPayload> {
  let payload: TPayload | null = null;
  let loadingState: LoadingState = 'idle';
  return {
    element: shell.root,
    update: (next) => {
      payload = next;
      hooks.onUpdate(next);
      if (loadingState !== 'idle') {
        loadingState = 'idle';
        shell.applyLoading('idle', true, next?.total ?? 0);
      }
      hooks.onRender();
    },
    setLoading: (state) => {
      loadingState = state;
      shell.applyLoading(state, payload !== null, payload?.total ?? 0);
    },
    setError: (message) => {
      loadingState = 'idle';
      shell.applyLoading('idle', payload !== null, payload?.total ?? 0);
      shell.showRetryRow(message, payload !== null);
    },
    reset: () => {
      shell.clearSearchTimer();
      payload = null;
      loadingState = 'idle';
      shell.resetConfirm();
      shell.applyLoading('idle', false, 0);
      hooks.onReset?.();
      hooks.onRender();
    },
    destroy: () => {
      shell.clearSearchTimer();
      shell.loadingRegion.destroy();
      for (const fn of cleanups.splice(0)) fn();
      shell.root.remove();
    }
  };
}
