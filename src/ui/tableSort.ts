/**
 * Shared accessible sortable table header helper (`aria-sort` + rotating caret icon).
 */
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { type DomEventBindFn, hEl } from './svgDom.ts';

export type TableSortDir = 'asc' | 'desc';

export interface SortableColumn<TKey extends string> {
  readonly key: TKey;
  readonly label: string;
}

export interface SortableHeadersOptions<TKey extends string> {
  readonly headRow: HTMLElement;
  readonly columns: ReadonlyArray<SortableColumn<TKey>>;
  readonly bind: DomEventBindFn;
  readonly buttonClass: string;
  readonly iconClass: string;
  readonly iconSize: number;
  readonly initialKey: TKey | null;
  readonly initialDir: TableSortDir;
  readonly defaultDirFor: (key: TKey) => TableSortDir;
  readonly onChange: (key: TKey, dir: TableSortDir) => void;
}

export interface SortableHeadersHandle<TKey extends string> {
  readonly getKey: () => TKey | null;
  readonly getDir: () => TableSortDir;
}

export function createSortableHeaders<TKey extends string>(
  opts: SortableHeadersOptions<TKey>
): SortableHeadersHandle<TKey> {
  let activeKey: TKey | null = opts.initialKey;
  let activeDir: TableSortDir = opts.initialDir;
  const headers = new Map<TKey, HTMLTableCellElement>();

  const sync = (): void => {
    for (const [key, th] of headers.entries()) {
      const ariaSort =
        activeKey === key ? (activeDir === 'asc' ? 'ascending' : 'descending') : 'none';
      th.setAttribute('aria-sort', ariaSort);
    }
  };

  for (const col of opts.columns) {
    const th = hEl('th');
    const btn = hEl('button', opts.buttonClass);
    btn.type = 'button';
    btn.append(
      hEl('span', '', col.label),
      createFaIconSvg(FA_UI_ICONS.caretDown, { size: opts.iconSize, className: opts.iconClass })
    );
    opts.bind(btn, 'click', () => {
      if (activeKey === col.key) {
        activeDir = activeDir === 'asc' ? 'desc' : 'asc';
      } else {
        activeKey = col.key;
        activeDir = opts.defaultDirFor(col.key);
      }
      sync();
      opts.onChange(activeKey, activeDir);
    });
    th.appendChild(btn);
    headers.set(col.key, th);
    opts.headRow.appendChild(th);
  }
  sync();

  return {
    getKey: () => activeKey,
    getDir: () => activeDir
  };
}
