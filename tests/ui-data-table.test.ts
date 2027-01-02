// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import { createDataTable } from '../src/ui/dataTable.ts';

interface SampleRow {
  readonly id: string;
  readonly name: string;
  readonly group: 'alpha' | 'beta';
  readonly count: number;
}

type SampleSortKey = 'name' | 'group' | 'count';

const SAMPLE_ROWS: readonly SampleRow[] = [
  { id: '1', name: 'Switch Core', group: 'alpha', count: 5 },
  { id: '2', name: 'Router Edge', group: 'beta', count: 2 },
  { id: '3', name: 'NAS Backup', group: 'alpha', count: 9 }
];

function makeTable(initialRows: readonly SampleRow[] = SAMPLE_ROWS) {
  return createDataTable<SampleRow, SampleSortKey>({
    ariaLabel: 'Sample data table',
    searchPlaceholder: 'Buscar…',
    searchAriaLabel: 'Buscar elementos',
    emptyText: 'Sin elementos.',
    noMatchText: 'Sin coincidencias.',
    columns: [
      { key: 'name', label: 'Nombre' },
      { key: 'group', label: 'Grupo' },
      { key: 'count', label: 'Cantidad', defaultDir: 'desc' }
    ],
    trailingColumns: ['Acciones'],
    initialSortKey: 'name',
    initialSortDir: 'asc',
    compare: (a, b, key) => {
      if (key === 'count') return a.count - b.count;
      return a[key].localeCompare(b[key], 'es');
    },
    getSearchText: (row) => `${row.name} ${row.group}`,
    filters: [
      {
        id: 'group',
        ariaLabel: 'Filtrar por grupo',
        options: [
          { value: '', label: 'Todos los grupos' },
          { value: 'alpha', label: 'Alpha' },
          { value: 'beta', label: 'Beta' }
        ],
        matches: (row, value) => row.group === value
      }
    ],
    renderRow: (row) => {
      const tr = document.createElement('tr');
      for (const val of [row.name, row.group, String(row.count), 'Ver']) {
        const td = document.createElement('td');
        td.textContent = val;
        tr.appendChild(td);
      }
      return tr;
    },
    initialRows
  });
}

describe('ui/dataTable (mandatory search, filter & sort)', () => {
  it('renders search input, filter selects, sortable headers, count badge, and initial sort', () => {
    const dt = makeTable();
    document.body.appendChild(dt.el);

    const search = dt.el.querySelector('input[type="search"]');
    expect(search).not.toBeNull();
    const select = dt.el.querySelector('select');
    expect(select).not.toBeNull();
    expect(dt.el.querySelector('.sb-dt-count')?.textContent).toBe('3');

    const ths = Array.from(dt.el.querySelectorAll('thead th'));
    expect(ths).toHaveLength(4);
    expect(ths[0]?.getAttribute('aria-sort')).toBe('ascending');
    expect(ths[1]?.getAttribute('aria-sort')).toBe('none');
    expect(ths[2]?.getAttribute('aria-sort')).toBe('none');
    expect(ths[3]?.textContent).toBe('Acciones');

    const names = Array.from(dt.el.querySelectorAll('tbody tr')).map(
      (tr) => tr.children[0]?.textContent
    );
    expect(names).toEqual(['NAS Backup', 'Router Edge', 'Switch Core']);

    dt.destroy();
    dt.el.remove();
  });

  it('composes search input with select filter and shows filtered count and no-match row', () => {
    const dt = makeTable();
    document.body.appendChild(dt.el);

    const search = dt.el.querySelector('input[type="search"]') as HTMLInputElement;
    const select = dt.el.querySelector('select') as HTMLSelectElement;

    select.value = 'alpha';
    select.dispatchEvent(new Event('change'));
    expect(dt.el.querySelector('.sb-dt-count')?.textContent).toBe('2 / 3');
    expect(
      Array.from(dt.el.querySelectorAll('tbody tr')).map((tr) => tr.children[0]?.textContent)
    ).toEqual(['NAS Backup', 'Switch Core']);

    search.value = 'switch';
    search.dispatchEvent(new Event('input'));
    expect(dt.el.querySelector('.sb-dt-count')?.textContent).toBe('1 / 3');
    expect(
      Array.from(dt.el.querySelectorAll('tbody tr')).map((tr) => tr.children[0]?.textContent)
    ).toEqual(['Switch Core']);

    search.value = 'no-existe';
    search.dispatchEvent(new Event('input'));
    expect(dt.el.querySelector('.sb-dt-count')?.textContent).toBe('0 / 3');
    expect(dt.el.querySelector('tbody td')?.textContent).toBe('Sin coincidencias.');

    dt.destroy();
    dt.el.remove();
  });

  it('toggles sort direction on header click and preserves state across setRows()', () => {
    const dt = makeTable();
    document.body.appendChild(dt.el);

    const countBtn = dt.el.querySelectorAll('thead th button')[2] as HTMLButtonElement;
    countBtn.click(); // defaultDir = desc
    expect(dt.el.querySelectorAll('thead th')[2]?.getAttribute('aria-sort')).toBe('descending');
    expect(
      Array.from(dt.el.querySelectorAll('tbody tr')).map((tr) => tr.children[0]?.textContent)
    ).toEqual(['NAS Backup', 'Switch Core', 'Router Edge']);

    countBtn.click(); // toggle -> asc
    expect(dt.el.querySelectorAll('thead th')[2]?.getAttribute('aria-sort')).toBe('ascending');
    expect(
      Array.from(dt.el.querySelectorAll('tbody tr')).map((tr) => tr.children[0]?.textContent)
    ).toEqual(['Router Edge', 'Switch Core', 'NAS Backup']);

    // setRows preserves active sort and search
    const search = dt.el.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'core';
    search.dispatchEvent(new Event('input'));
    dt.setRows([...SAMPLE_ROWS, { id: '4', name: 'Core Two', group: 'alpha', count: 1 }]);
    expect(dt.el.querySelector('.sb-dt-count')?.textContent).toBe('2 / 4');
    expect(
      Array.from(dt.el.querySelectorAll('tbody tr')).map((tr) => tr.children[0]?.textContent)
    ).toEqual(['Core Two', 'Switch Core']);

    dt.destroy();
    dt.el.remove();
  });

  it('renders emptyText when rows array is empty and stops reacting after destroy()', () => {
    const dt = makeTable([]);
    document.body.appendChild(dt.el);
    expect(dt.el.querySelector('tbody td')?.textContent).toBe('Sin elementos.');
    expect(dt.el.querySelector('.sb-dt-count')?.textContent).toBe('0');

    dt.setRows(SAMPLE_ROWS);
    expect(dt.el.querySelectorAll('tbody tr')).toHaveLength(3);

    dt.destroy();
    const search = dt.el.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'switch';
    search.dispatchEvent(new Event('input'));
    expect(dt.el.querySelectorAll('tbody tr')).toHaveLength(3);
    dt.el.remove();
  });
});
