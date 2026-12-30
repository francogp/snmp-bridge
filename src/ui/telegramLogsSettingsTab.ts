/**
 * `Opciones → Envíos` general Telegram send history tab.
 * Visible to all authenticated users (`admin` sees all users + `Limpiar`;
 * `viewer` sees only their own deliveries in read-only mode).
 */
import { formatErrorTimestamp } from '../shared/errorLog.ts';
import type { TelegramNotificationKind } from '../shared/telegram.ts';
import {
  isTelegramSendKind,
  TELEGRAM_SEND_LOG_MAX_ROWS,
  type TelegramSendLogEntry,
  type TelegramSendLogListPayload
} from '../shared/telegramSendLog.ts';
import type { LoadingState } from './loadingState.ts';
import {
  createLogFilterSelect,
  createLogTabLifecycle,
  createLogTabShell,
  mountStandardLogTabShell
} from './logSettingsTabHelpers.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';
import { createSortableHeaders, type TableSortDir } from './tableSort.ts';
import type { TelegramLogsQuery } from './telegramLogsApi.ts';
import type { ToastOptions } from './toast.ts';

export interface TelegramLogsSettingsTabOptions {
  readonly isAdmin?: boolean;
  readonly onRefresh?: (query: TelegramLogsQuery) => void;
  readonly onClear?: () => Promise<boolean>;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onRetry?: () => void;
}

export interface TelegramLogsSettingsTabHandle {
  readonly element: HTMLElement;
  readonly update: (payload: TelegramSendLogListPayload | null) => void;
  readonly setRole: (isAdmin: boolean) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly reset: () => void;
  readonly destroy: () => void;
}

const SORT_ICON_SIZE = 10;
const ADMIN_COLUMN_COUNT = 5;

type LogSortKey = 'ts' | 'kind' | 'username_lower' | 'node_name' | 'summary';

const LOG_SORT_COLUMNS: ReadonlyArray<{ readonly key: LogSortKey; readonly label: string }> = [
  { key: 'ts', label: 'Fecha' },
  { key: 'kind', label: 'Tipo' },
  { key: 'username_lower', label: 'Usuario' },
  { key: 'node_name', label: 'Equipo' },
  { key: 'summary', label: 'Detalle' }
];

const ES_COLLATOR = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

function compareLogEntries(
  a: TelegramSendLogEntry,
  b: TelegramSendLogEntry,
  key: LogSortKey,
  dir: TableSortDir
): number {
  const factor = dir === 'asc' ? 1 : -1;
  let cmp: number;
  if (key === 'ts') cmp = a.ts - b.ts;
  else if (key === 'kind') cmp = ES_COLLATOR.compare(a.kind, b.kind);
  else if (key === 'username_lower') cmp = ES_COLLATOR.compare(a.username_lower, b.username_lower);
  else if (key === 'node_name') cmp = ES_COLLATOR.compare(a.node_name, b.node_name);
  else cmp = ES_COLLATOR.compare(a.summary, b.summary);
  if (cmp === 0) return a.ts !== b.ts ? b.ts - a.ts : b.id - a.id;
  return cmp * factor;
}

function kindLabel(kind: TelegramNotificationKind): string {
  if (kind === 'alert') return 'Alerta';
  if (kind === 'recovery') return 'Recuperación';
  return 'En línea';
}

function kindBadgeClass(kind: TelegramNotificationKind): string {
  if (kind === 'alert') return 'sb-errors-lvl-error';
  if (kind === 'recovery') return 'sb-errors-lvl-warn';
  return 'sb-errors-src-client';
}

export function createTelegramLogsSettingsTab(
  opts: TelegramLogsSettingsTabOptions = {}
): TelegramLogsSettingsTabHandle {
  const cleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);
  const kindSelect = createLogFilterSelect('sb-tglogs-kind', 'Filtrar envíos por tipo', [
    ['', 'Todos'],
    ['alert', 'Alerta'],
    ['recovery', 'Recuperación'],
    ['online', 'En línea']
  ]);

  let isAdmin = opts.isAdmin ?? false;
  let payload: TelegramSendLogListPayload | null = null;

  const getQuery = (): TelegramLogsQuery => {
    const raw = kindSelect.value;
    const q = shell.searchInput.value.trim();
    return {
      ...(isTelegramSendKind(raw) ? { kind: raw } : {}),
      ...(q.length > 0 ? { q } : {})
    };
  };

  const shell = createLogTabShell({
    searchName: 'sb-tglogs-search',
    searchPlaceholder: 'Buscar equipo, clave o detalle…',
    searchAriaLabel: 'Buscar envíos de Telegram',
    initialCountText: `0 / ${String(TELEGRAM_SEND_LOG_MAX_ROWS)}`,
    clearLabel: 'Limpiar',
    confirmAriaLabel: 'Confirmar limpieza del historial de envíos de Telegram',
    confirmText: '¿Borrar todo el historial de envíos de Telegram?',
    loadingLabel: 'Cargando envíos de Telegram…',
    columnCount: ADMIN_COLUMN_COUNT,
    bind,
    onRefresh: () => opts.onRefresh?.(getQuery()),
    onClear: opts.onClear,
    onNotify: opts.onNotify,
    onRetry: opts.onRetry,
    onAfterClear: () => renderTable()
  });
  shell.clearBtn.hidden = !isAdmin;

  const sortState = createSortableHeaders<LogSortKey>({
    headRow: shell.headRow,
    columns: LOG_SORT_COLUMNS,
    bind,
    buttonClass: 'sb-errors-sort-btn',
    iconClass: 'sb-errors-sort-ico',
    iconSize: SORT_ICON_SIZE,
    initialKey: 'ts',
    initialDir: 'desc',
    defaultDirFor: (key) => (key === 'ts' ? 'desc' : 'asc'),
    onChange: () => renderTable()
  });

  const syncUserColHeader = (): void => {
    const userTh = shell.headRow.cells[2];
    if (userTh) userTh.hidden = !isAdmin;
  };
  syncUserColHeader();
  mountStandardLogTabShell(shell, kindSelect);

  const renderTable = (): void => {
    const activeKey = sortState.getKey() ?? 'ts';
    const logs = [...(payload?.logs ?? [])].sort((a, b) =>
      compareLogEntries(a, b, activeKey, sortState.getDir())
    );
    const counts = payload?.counts ?? { alert: 0, recovery: 0, online: 0 };
    const maxRows = payload?.max_rows ?? TELEGRAM_SEND_LOG_MAX_ROWS;
    shell.countLabel.textContent = `${String(payload?.total ?? 0)} / ${String(maxRows)} · ${String(counts.alert)} alerta · ${String(counts.recovery)} recup. · ${String(counts.online)} online`;
    shell.syncClearDisabled(payload?.total ?? 0);

    if (logs.length === 0) {
      shell.showEmptyRow(payload ? 'No hay envíos de Telegram registrados.' : 'Cargando…');
      return;
    }

    shell.tbody.textContent = '';
    for (const entry of logs) {
      const tr = hEl('tr', 'sb-errors-row');
      const tsTd = hEl('td', 'sb-errors-ts', formatErrorTimestamp(entry.ts));
      const kindTd = hEl('td');
      kindTd.appendChild(
        hEl('span', `sb-errors-badge ${kindBadgeClass(entry.kind)}`, kindLabel(entry.kind))
      );
      const userTd = hEl('td', 'sb-errors-scope', entry.username_lower);
      userTd.hidden = !isAdmin;
      const nodeTd = hEl('td', 'sb-errors-scope', entry.node_name);
      nodeTd.title = entry.node_id;
      const summaryTd = hEl('td', 'sb-errors-msg', entry.summary);
      summaryTd.title = entry.alert_key;
      tr.append(tsTd, kindTd, userTd, nodeTd, summaryTd);
      shell.tbody.appendChild(tr);
    }
  };

  bind(kindSelect, 'change', () => opts.onRefresh?.(getQuery()));
  renderTable();

  const lifecycle = createLogTabLifecycle<TelegramSendLogListPayload>(shell, cleanups, {
    onUpdate: (next) => {
      payload = next;
      if (next !== null) isAdmin = next.is_admin;
      shell.clearBtn.hidden = !isAdmin;
      syncUserColHeader();
    },
    onRender: () => renderTable(),
    onReset: () => {
      payload = null;
      kindSelect.value = '';
      shell.searchInput.value = '';
    }
  });

  return {
    ...lifecycle,
    setRole: (nextIsAdmin) => {
      isAdmin = nextIsAdmin;
      shell.clearBtn.hidden = !isAdmin;
      syncUserColHeader();
      renderTable();
    }
  };
}
