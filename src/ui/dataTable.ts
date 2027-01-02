/**
 * Mandatory reusable data-table shell providing search, declarative `<select>`
 * filters, accessible sortable headers (`createSortableHeaders`), live row count
 * badge, empty/no-match states, and listener cleanup.
 */
import { createDomEventBinder, hEl } from './svgDom.ts';
import { createSortableHeaders, type TableSortDir } from './tableSort.ts';

const SORT_ICON_SIZE = 12;

export interface DataTableColumn<TKey extends string> {
  readonly key: TKey;
  readonly label: string;
  readonly defaultDir?: TableSortDir;
}

export interface DataTableFilterOption {
  readonly value: string;
  readonly label: string;
}

export interface DataTableFilter<TRow> {
  readonly id: string;
  readonly ariaLabel: string;
  readonly options: readonly DataTableFilterOption[];
  readonly matches: (row: TRow, selectedValue: string) => boolean;
}

export interface DataTableOptions<TRow, TSortKey extends string> {
  readonly ariaLabel: string;
  readonly searchPlaceholder: string;
  readonly searchAriaLabel: string;
  readonly emptyText: string;
  readonly noMatchText: string;
  readonly columns: ReadonlyArray<DataTableColumn<TSortKey>>;
  readonly trailingColumns?: readonly string[];
  readonly initialSortKey: TSortKey;
  readonly initialSortDir: TableSortDir;
  readonly compare: (a: TRow, b: TRow, key: TSortKey) => number;
  readonly getSearchText: (row: TRow) => string;
  readonly filters?: ReadonlyArray<DataTableFilter<TRow>>;
  readonly toolbarActions?: readonly HTMLElement[];
  readonly renderRow: (row: TRow) => HTMLTableRowElement;
  readonly initialRows?: readonly TRow[];
  readonly tableClass?: string;
  readonly onBeforeRender?: () => void;
  readonly onStateChange?: (state: {
    readonly query: string;
    readonly filters: ReadonlyMap<string, string>;
    readonly isFiltered: boolean;
  }) => void;
}

export interface DataTableHandle<TRow> {
  readonly el: HTMLDivElement;
  readonly setRows: (rows: readonly TRow[]) => void;
  readonly getQuery: () => string;
  readonly getFilterValue: (id: string) => string;
  readonly destroy: () => void;
}

export function createDataTable<TRow, TSortKey extends string>(
  opts: DataTableOptions<TRow, TSortKey>
): DataTableHandle<TRow> {
  const cleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);

  const root = hEl('div', 'sb-dt');
  const toolbar = hEl('div', 'sb-dt-toolbar');

  const searchInput = globalThis.document.createElement('input');
  searchInput.type = 'search';
  searchInput.name = 'sb-dt-search';
  searchInput.className = 'sb-input sb-dt-search';
  searchInput.placeholder = opts.searchPlaceholder;
  searchInput.setAttribute('aria-label', opts.searchAriaLabel);
  toolbar.appendChild(searchInput);

  const filterSelects = new Map<string, HTMLSelectElement>();
  const filterValues = new Map<string, string>();
  for (const filter of opts.filters ?? []) {
    const select = globalThis.document.createElement('select');
    select.name = `sb-dt-filter-${filter.id}`;
    select.className = 'sb-select sb-dt-filter';
    select.setAttribute('aria-label', filter.ariaLabel);
    for (const option of filter.options) {
      const optEl = hEl('option', '', option.label);
      optEl.value = option.value;
      select.appendChild(optEl);
    }
    filterSelects.set(filter.id, select);
    filterValues.set(filter.id, '');
    toolbar.appendChild(select);
  }

  const countBadge = hEl('span', 'sb-dt-count', '0');
  toolbar.appendChild(countBadge);

  if (opts.toolbarActions && opts.toolbarActions.length > 0) {
    const actionsWrap = hEl('div', 'sb-dt-actions');
    for (const node of opts.toolbarActions) {
      actionsWrap.appendChild(node);
    }
    toolbar.appendChild(actionsWrap);
  }

  const tableWrap = hEl('div', 'sb-vault-table-wrap sb-dt-table-wrap');
  const table = hEl('table', opts.tableClass ?? 'sb-vault-table sb-dt-table');
  table.setAttribute('aria-label', opts.ariaLabel);
  const thead = hEl('thead');
  const headRow = hEl('tr');
  const tbody = hEl('tbody');
  table.append(thead, tbody);
  tableWrap.appendChild(table);
  root.append(toolbar, tableWrap);

  const defaultDirByKey = new Map<TSortKey, TableSortDir>();
  for (const col of opts.columns) {
    defaultDirByKey.set(col.key, col.defaultDir ?? 'asc');
  }

  const trailingColumns = opts.trailingColumns ?? [];
  const totalColSpan = opts.columns.length + trailingColumns.length;

  let allRows: readonly TRow[] = opts.initialRows ?? [];
  let sortKey: TSortKey = opts.initialSortKey;
  let sortDir: TableSortDir = opts.initialSortDir;
  let destroyed = false;

  const renderRows = (): void => {
    if (destroyed) return;
    const rawQ = searchInput.value.trim().toLowerCase();
    let hasActiveFilter = rawQ.length > 0;
    for (const val of filterValues.values()) {
      if (val.length > 0) hasActiveFilter = true;
    }

    const filtered = allRows.filter((row) => {
      if (rawQ.length > 0 && !opts.getSearchText(row).toLowerCase().includes(rawQ)) {
        return false;
      }
      for (const filter of opts.filters ?? []) {
        const selected = filterValues.get(filter.id) ?? '';
        if (selected.length > 0 && !filter.matches(row, selected)) {
          return false;
        }
      }
      return true;
    });

    const sorted = [...filtered].sort((a, b) => {
      const cmp = opts.compare(a, b, sortKey);
      return sortDir === 'asc' ? cmp : -cmp;
    });

    countBadge.textContent = hasActiveFilter
      ? `${String(sorted.length)} / ${String(allRows.length)}`
      : String(allRows.length);

    opts.onBeforeRender?.();
    tbody.textContent = '';
    if (sorted.length === 0) {
      const tr = hEl('tr');
      const td = hEl(
        'td',
        'sb-vault-empty',
        allRows.length === 0 ? opts.emptyText : opts.noMatchText
      );
      td.colSpan = totalColSpan;
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const row of sorted) {
        tbody.appendChild(opts.renderRow(row));
      }
    }

    opts.onStateChange?.({
      query: searchInput.value,
      filters: filterValues,
      isFiltered: hasActiveFilter
    });
  };

  createSortableHeaders<TSortKey>({
    headRow,
    columns: opts.columns.map((c) => ({ key: c.key, label: c.label })),
    bind,
    buttonClass: 'sb-dt-sort-btn',
    iconClass: 'sb-dt-sort-ico',
    iconSize: SORT_ICON_SIZE,
    initialKey: sortKey,
    initialDir: sortDir,
    defaultDirFor: (key) => defaultDirByKey.get(key) ?? 'asc',
    onChange: (nextKey, nextDir) => {
      sortKey = nextKey;
      sortDir = nextDir;
      renderRows();
    }
  });

  for (const label of trailingColumns) {
    headRow.appendChild(hEl('th', '', label));
  }
  thead.appendChild(headRow);

  bind(searchInput, 'input', () => {
    renderRows();
  });

  for (const [id, select] of filterSelects.entries()) {
    bind(select, 'change', () => {
      filterValues.set(id, select.value);
      renderRows();
    });
  }

  renderRows();

  return {
    el: root,
    setRows: (rows) => {
      allRows = rows;
      renderRows();
    },
    getQuery: () => searchInput.value,
    getFilterValue: (id) => filterValues.get(id) ?? '',
    destroy: () => {
      destroyed = true;
      for (const fn of cleanups.splice(0)) fn();
    }
  };
}
