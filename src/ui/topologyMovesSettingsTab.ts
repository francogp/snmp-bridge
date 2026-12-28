/**
 * Admin-only `Opciones → Cambios` diagnostic log tab.
 * Reuses `createLogTabShell` and `sb-errors-*` styling from `logSettingsTabHelpers.ts`.
 */
import { formatErrorTimestamp } from '../shared/errorLog.ts';
import {
  isTopologyMoveOutcome,
  TOPOLOGY_MOVE_LOG_MAX_ROWS,
  type TopologyMoveLogEntry,
  type TopologyMoveLogListPayload,
  type TopologyMoveOutcome
} from '../shared/topologyMoveLog.ts';
import type { LoadingState } from './loadingState.ts';
import { createLogFilterSelect, createLogTabShell } from './logSettingsTabHelpers.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';
import { createSortableHeaders, type TableSortDir } from './tableSort.ts';
import type { ToastOptions } from './toast.ts';
import type { TopologyMovesQuery } from './topologyMovesApi.ts';

export interface TopologyMovesSettingsTabOptions {
  readonly onRefresh?: (query: TopologyMovesQuery) => void;
  readonly onClear?: () => Promise<boolean>;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onRetry?: () => void;
}

export interface TopologyMovesSettingsTabHandle {
  readonly element: HTMLElement;
  readonly update: (payload: TopologyMoveLogListPayload | null) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly reset: () => void;
  readonly destroy: () => void;
}

const SORT_ICON_SIZE = 10;
const COLUMN_COUNT = 5;

type MoveSortKey = 'ts' | 'outcome' | 'node_name' | 'from_attachment' | 'to_attachment';

const MOVE_SORT_COLUMNS: ReadonlyArray<{ readonly key: MoveSortKey; readonly label: string }> = [
  { key: 'ts', label: 'Fecha' },
  { key: 'outcome', label: 'Estado' },
  { key: 'node_name', label: 'Equipo' },
  { key: 'from_attachment', label: 'Origen' },
  { key: 'to_attachment', label: 'Destino' }
];

const ES_COLLATOR = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

function compareMoveEntries(
  a: TopologyMoveLogEntry,
  b: TopologyMoveLogEntry,
  key: MoveSortKey,
  dir: TableSortDir
): number {
  const factor = dir === 'asc' ? 1 : -1;
  let cmp: number;
  if (key === 'ts') cmp = a.ts - b.ts;
  else if (key === 'outcome') cmp = ES_COLLATOR.compare(a.outcome, b.outcome);
  else if (key === 'node_name') cmp = ES_COLLATOR.compare(a.node_name, b.node_name);
  else if (key === 'from_attachment') {
    cmp = ES_COLLATOR.compare(a.from_attachment, b.from_attachment);
  } else {
    cmp = ES_COLLATOR.compare(a.to_attachment, b.to_attachment);
  }
  if (cmp === 0) return a.ts !== b.ts ? b.ts - a.ts : b.id - a.id;
  return cmp * factor;
}

function outcomeBadgeClass(outcome: TopologyMoveOutcome): string {
  if (outcome === 'alert' || outcome === 'batch') return 'sb-errors-lvl-error';
  if (outcome === 'frozen') return 'sb-errors-lvl-warn';
  return 'sb-errors-src-client';
}

export function createTopologyMovesSettingsTab(
  opts: TopologyMovesSettingsTabOptions = {}
): TopologyMovesSettingsTabHandle {
  const cleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);
  const outcomeSelect = createLogFilterSelect('sb-moves-outcome', 'Filtrar cambios por estado', [
    ['', 'Todos'],
    ['alert', 'Alerta'],
    ['batch', 'Tormenta (batch)'],
    ['grace', 'Gracia'],
    ['frozen', 'Congelado']
  ]);

  let payload: TopologyMoveLogListPayload | null = null;
  let loadingState: LoadingState = 'idle';

  const getQuery = (): TopologyMovesQuery => {
    const raw = outcomeSelect.value;
    const q = shell.searchInput.value.trim();
    return {
      ...(isTopologyMoveOutcome(raw) ? { outcome: raw } : {}),
      ...(q.length > 0 ? { q } : {})
    };
  };

  const shell = createLogTabShell({
    searchName: 'sb-moves-search',
    searchPlaceholder: 'Buscar equipo, MAC o puerto…',
    searchAriaLabel: 'Buscar cambios de puerto',
    initialCountText: `0 / ${String(TOPOLOGY_MOVE_LOG_MAX_ROWS)}`,
    clearLabel: 'Limpiar',
    confirmAriaLabel: 'Confirmar limpieza del historial de cambios de puerto',
    confirmText: '¿Borrar todo el historial de cambios de puerto?',
    loadingLabel: 'Cargando cambios de puerto…',
    columnCount: COLUMN_COUNT,
    bind,
    onRefresh: () => opts.onRefresh?.(getQuery()),
    onClear: opts.onClear,
    onNotify: opts.onNotify,
    onRetry: opts.onRetry,
    onAfterClear: () => renderTable()
  });

  shell.toolbar.append(
    outcomeSelect,
    shell.searchInput,
    shell.countLabel,
    shell.refreshBtn,
    shell.clearBtn
  );

  const sortState = createSortableHeaders<MoveSortKey>({
    headRow: shell.headRow,
    columns: MOVE_SORT_COLUMNS,
    bind,
    buttonClass: 'sb-errors-sort-btn',
    iconClass: 'sb-errors-sort-ico',
    iconSize: SORT_ICON_SIZE,
    initialKey: 'ts',
    initialDir: 'desc',
    defaultDirFor: (key) => (key === 'ts' ? 'desc' : 'asc'),
    onChange: () => renderTable()
  });

  shell.root.append(
    shell.loadingRegion.announcer,
    shell.loadingRegion.syncSlot,
    shell.toolbar,
    shell.confirmBar,
    shell.tableWrap
  );

  const renderTable = (): void => {
    const activeKey = sortState.getKey() ?? 'ts';
    const moves = [...(payload?.moves ?? [])].sort((a, b) =>
      compareMoveEntries(a, b, activeKey, sortState.getDir())
    );
    const counts = payload?.counts ?? { alert: 0, batch: 0, grace: 0, frozen: 0 };
    const maxRows = payload?.max_rows ?? TOPOLOGY_MOVE_LOG_MAX_ROWS;
    shell.countLabel.textContent = `${String(payload?.total ?? 0)} / ${String(maxRows)} · ${String(counts.alert)} alerta · ${String(counts.batch)} batch · ${String(counts.grace)} gracia · ${String(counts.frozen)} cong.`;
    shell.syncClearDisabled(payload?.total ?? 0);

    if (moves.length === 0) {
      shell.showEmptyRow(payload ? 'No hay cambios de puerto registrados.' : 'Cargando…');
      return;
    }

    shell.tbody.textContent = '';
    for (const entry of moves) {
      const tr = hEl('tr', 'sb-errors-row');
      const tsTd = hEl('td', 'sb-errors-ts', formatErrorTimestamp(entry.ts));
      const outcomeTd = hEl('td');
      outcomeTd.appendChild(
        hEl('span', `sb-errors-badge ${outcomeBadgeClass(entry.outcome)}`, entry.outcome)
      );
      const nodeTd = hEl('td', 'sb-errors-scope', entry.node_name);
      nodeTd.title = entry.node_id;
      const fromTd = hEl('td', 'sb-errors-msg', entry.from_attachment);
      fromTd.title = entry.from_attachment;
      const toTd = hEl('td', 'sb-errors-msg', entry.to_attachment);
      toTd.title = entry.to_attachment;
      tr.append(tsTd, outcomeTd, nodeTd, fromTd, toTd);
      shell.tbody.appendChild(tr);
    }
  };

  bind(outcomeSelect, 'change', () => opts.onRefresh?.(getQuery()));
  renderTable();

  return {
    element: shell.root,
    update: (next) => {
      payload = next;
      if (loadingState !== 'idle') {
        loadingState = 'idle';
        shell.applyLoading('idle', true, next?.total ?? 0);
      }
      renderTable();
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
      renderTable();
    },
    destroy: () => {
      shell.clearSearchTimer();
      shell.loadingRegion.destroy();
      for (const fn of cleanups.splice(0)) fn();
      shell.root.remove();
    }
  };
}
