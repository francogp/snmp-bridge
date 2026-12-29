/**
 * Settings sub-tab for per-user Telegram account configuration and bulk device alert editing.
 * Uses pure DOM builders (Trusted Types safe), per-alert mode `<select>` controls, and explicit Save/Discard.
 */
import {
  formatTelegramAlertModeLabel,
  getAllowedTelegramModes,
  getApplicableTelegramAlerts,
  isTelegramAlertSettingMode,
  resolveEffectiveAlertMode,
  resolveEffectiveNodeAlertModes,
  TELEGRAM_GLOBAL_EVENT_REGISTRY,
  TELEGRAM_NODE_ALERT_BY_KEY,
  TELEGRAM_NODE_ALERT_REGISTRY,
  type TelegramAlertMode,
  type TelegramAlertSettingMode,
  type TelegramGlobalEventKey,
  type TelegramNodeAlertDescriptor,
  type TelegramNodeAlertKey
} from '../shared/alertRegistry.ts';
import { resolveDeviceKind } from '../shared/deviceKindResolver.ts';
import {
  DEVICE_KIND_LABELS_ES,
  DEVICE_KINDS,
  type DeviceKind,
  isDeviceKind
} from '../shared/deviceKinds.ts';
import {
  TELEGRAM_LIMITS,
  type BulkTelegramBody,
  type TelegramMePayload,
  type TelegramTestBody,
  type TelegramTestResult,
  type UserTelegramSettingsPatch
} from '../shared/telegram.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { formatNodeStatus } from './detailLabels.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  FA_UI_ICONS,
  type FaIconDef
} from './deviceIcons.ts';
import { createHelpTooltip } from './helpTooltip.ts';
import {
  applyBodyInert,
  createLoadingRegion,
  createRetryCard,
  createSkeletonFormRow,
  createSkeletonTableRows,
  type LoadingState,
  syncLoadingShell
} from './loadingState.ts';
import { buildSearchHaystack, normalizeSearchText } from './nodeSearch.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';
import { createSortableHeaders } from './tableSort.ts';
import type { ToastOptions } from './toast.ts';

export interface TelegramSettingsTabOptions {
  readonly onSaveSettings?: (patch: UserTelegramSettingsPatch) => Promise<TelegramMePayload | null>;
  readonly onTest?: (
    body: TelegramTestBody
  ) => Promise<TelegramTestResult & { readonly error?: string }>;
  readonly onBulkSave?: (body: BulkTelegramBody) => Promise<TelegramMePayload | null>;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onRetry?: () => void;
}

export interface TelegramSettingsTabHandle {
  readonly element: HTMLElement;
  readonly update: (
    payload: TelegramMePayload | null,
    nodes: readonly TopologyNode[],
    links: readonly TopologyLink[]
  ) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly reset: () => void;
  readonly destroy: () => void;
}

const SMALL_ICON = 13;
const GLOBAL_EVENT_EXAMPLES: Readonly<Record<TelegramGlobalEventKey, string>> = {
  new_intruder: 'Un equipo nuevo con MAC desconocida entra por DHCP o ARP.',
  ip_conflict: 'Dos dispositivos reportan la misma IP (ej. 192.168.1.50) en la red.',
  topology_move: 'Un servidor cableado cambia de eth2 a eth4 en el switch o router.',
  security_anomaly: 'Alerta crítica por suplantación de identidad gestionada o MAC spoofing.'
};
const SORT_ICON = 11;
const ES_COLLATOR = new Intl.Collator('es', { sensitivity: 'base' });

type BulkDeltaValue = 'inherit' | TelegramAlertSettingMode;
type BulkSortKey = 'name' | 'kind' | 'status' | 'alerts';
type BulkSortDir = 'asc' | 'desc';

const BULK_SORT_COLUMNS: ReadonlyArray<{ readonly key: BulkSortKey; readonly label: string }> = [
  { key: 'name', label: 'Dispositivo' },
  { key: 'kind', label: 'Tipo' },
  { key: 'status', label: 'Estado' },
  { key: 'alerts', label: 'Alertas activas' }
];

function resolveTelegramAlertIcon(
  desc: TelegramNodeAlertDescriptor,
  mode?: TelegramAlertMode
): FaIconDef {
  if (desc.key === 'disconnect' && mode === 'recovery_only') return FA_DEVICE_ICONS.plug;
  return FA_ALERT_ICONS[desc.icon];
}

interface SelectedAlertCoverage {
  readonly kind: 'none_selected' | 'na' | 'uniform' | 'mixed';
  readonly uniformMode?: TelegramAlertSettingMode;
  readonly applicableCount: number;
  readonly activeCount: number;
}

function resolveSelectedAlertCoverage(
  key: TelegramNodeAlertKey,
  selectedNodes: readonly TopologyNode[],
  subs: TelegramMePayload['subscriptions']
): SelectedAlertCoverage {
  if (selectedNodes.length === 0) {
    return { kind: 'none_selected', applicableCount: 0, activeCount: 0 };
  }
  let applicableCount = 0;
  let activeCount = 0;
  let firstMode: TelegramAlertSettingMode | null = null;
  let allSame = true;
  for (const node of selectedNodes) {
    const existingObj = subs[node.id] ?? {};
    const existingKeys = Object.keys(existingObj) as TelegramNodeAlertKey[];
    const applies = getApplicableTelegramAlerts(node, existingKeys).some((d) => d.key === key);
    if (!applies) continue;
    applicableCount += 1;
    const desc = TELEGRAM_NODE_ALERT_BY_KEY.get(key);
    const mode: TelegramAlertSettingMode = desc
      ? resolveEffectiveAlertMode(existingObj[key], desc)
      : (existingObj[key] ?? 'off');
    if (mode !== 'off') activeCount += 1;
    if (firstMode === null) firstMode = mode;
    else if (firstMode !== mode) allSame = false;
  }
  if (applicableCount === 0) {
    return { kind: 'na', applicableCount: 0, activeCount: 0 };
  }
  if (allSame && firstMode !== null) {
    return { kind: 'uniform', uniformMode: firstMode, applicableCount, activeCount };
  }
  return { kind: 'mixed', applicableCount, activeCount };
}

export function createTelegramSettingsTab(
  opts: TelegramSettingsTabOptions
): TelegramSettingsTabHandle {
  const root = hEl('div', 'sb-tg-settings');
  const cleanups: Array<() => void> = [];
  const deltaCleanups: Array<() => void> = [];
  const rowCleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);
  let payload: TelegramMePayload | null = null;
  let allNodes: readonly TopologyNode[] = [];
  let incomingLinks = new Map<string, TopologyLink>();

  // Account card state
  let accountDirty = false;
  let accountSaving = false;

  // Bulk editor state
  const selectedIds = new Set<string>();
  const deltaByKey = new Map<TelegramNodeAlertKey, BulkDeltaValue>();
  let sortKey: BulkSortKey | null = null;
  let sortDir: BulkSortDir = 'asc';
  let bulkSaving = false;
  let filterText = '';
  let filterKind: DeviceKind | '' = '';
  let filterStatus: TopologyNode['status'] | '' = '';
  let onlyWithAlerts = false;

  // --- Card 1: Bot status & Account settings ---
  const accountCard = hEl('section', 'sb-settings-card sb-tg-card');
  const accountHead = hEl('div', 'sb-tg-card-head');
  const headIcon = createFaIconSvg(FA_UI_ICONS.paperPlane, { size: 15 });
  const headTitleRow = hEl('div', 'sb-label-with-tip');
  headTitleRow.append(
    hEl('h3', 'sb-settings-card-title', 'Cuenta y bot de Telegram'),
    createHelpTooltip({
      id: 'sb-help-tg-account',
      label: 'Cuenta y bot de Telegram',
      summary:
        'Define a qué chat llegan tus alertas personales. El nombre del sitio que aparece en el mensaje (por ejemplo, "Prueba de Telegram — Homelab") se configura en General y umbrales → Nombre del sitio (valor inicial: SITE_NAME en .env).',
      example: 'Cambiá "Homelab" por "CEVT Central" en General y umbrales.'
    })
  );
  accountHead.append(headIcon, headTitleRow);
  const botStatusEl = hEl('div', 'sb-tg-bot-status', 'Cargando estado del bot…');

  const formGrid = hEl('div', 'sb-tg-form-grid');
  const loadingRegion = createLoadingRegion({ label: 'Sincronizando configuración de Telegram…' });
  const accountSkeleton = hEl('div', 'sb-skeleton-wrap');
  accountSkeleton.setAttribute('aria-hidden', 'true');
  accountSkeleton.hidden = true;
  accountSkeleton.append(createSkeletonFormRow(3), createSkeletonFormRow(2));
  const retrySlot = hEl('div', 'sb-tg-retry-slot');
  retrySlot.hidden = true;

  const enabledRow = hEl('div', 'sb-label-with-tip');
  const enabledLbl = hEl('label', 'sb-tg-switch-row');
  enabledLbl.htmlFor = 'sb-tg-enabled';
  const enabledChk = hEl('input');
  enabledChk.type = 'checkbox';
  enabledChk.id = 'sb-tg-enabled';
  enabledChk.name = 'tg_enabled';
  enabledLbl.append(enabledChk, hEl('span', '', 'Activar alertas en mi cuenta de Telegram'));
  enabledRow.append(
    enabledLbl,
    createHelpTooltip({
      id: 'sb-help-tg-enabled',
      label: 'Activar alertas en mi cuenta',
      summary:
        'Interruptor maestro para tu usuario. Si está desactivado, no se te enviará ninguna alerta ni evento global aunque tengas dispositivos marcados.',
      example: 'Desactivalo temporalmente durante mantenimientos.'
    })
  );

  const chatWrap = hEl('div', 'sb-tg-field');
  const chatLabelRow = hEl('div', 'sb-label-with-tip');
  const chatLbl = hEl('label', 'sb-tg-field-lbl', 'Chat ID personal');
  chatLbl.htmlFor = 'sb-tg-chat-id';
  chatLabelRow.append(
    chatLbl,
    createHelpTooltip({
      id: 'sb-help-tg-chat-id',
      label: 'Chat ID personal',
      summary:
        'Destino de tus notificaciones: ID numérico de tu chat privado, ID de un canal/supergrupo (empieza con -100) o @canal público. Para usuarios viewer lo define un administrador en Usuarios.',
      example: '5549332783 (privado) o -1005785295871 (canal)'
    })
  );
  const chatIn = hEl('input', 'sb-input');
  chatIn.type = 'text';
  chatIn.id = 'sb-tg-chat-id';
  chatIn.name = 'tg_chat_id';
  chatIn.placeholder = '123456789 o -100... o @canal';
  chatWrap.append(chatLabelRow, chatIn);

  const threadWrap = hEl('div', 'sb-tg-field');
  const threadLabelRow = hEl('div', 'sb-label-with-tip');
  const threadLbl = hEl('label', 'sb-tg-field-lbl', 'Thread ID (tema)');
  threadLbl.htmlFor = 'sb-tg-thread-id';
  threadLabelRow.append(
    threadLbl,
    createHelpTooltip({
      id: 'sb-help-tg-thread-id',
      label: 'Thread ID (tema)',
      summary:
        'Opcional. Solo sirve si enviás alertas a un supergrupo de Telegram con Temas (Topics) activados, para publicar en un hilo específico. Dejalo vacío para chats privados o canales normales.',
      example: '42 (ID del tema "Alertas Red" dentro de un supergrupo).'
    })
  );
  const threadIn = hEl('input', 'sb-input');
  threadIn.type = 'number';
  threadIn.id = 'sb-tg-thread-id';
  threadIn.name = 'tg_thread_id';
  threadIn.placeholder = 'Opcional (temas en grupos)';
  threadIn.min = String(TELEGRAM_LIMITS.threadIdMin);
  threadIn.max = String(TELEGRAM_LIMITS.threadIdMax);
  threadWrap.append(threadLabelRow, threadIn);

  const cooldownWrap = hEl('div', 'sb-tg-field');
  const cooldownLabelRow = hEl('div', 'sb-label-with-tip');
  const cooldownLbl = hEl('label', 'sb-tg-field-lbl', 'Cooldown (segundos)');
  cooldownLbl.htmlFor = 'sb-tg-cooldown';
  cooldownLabelRow.append(
    cooldownLbl,
    createHelpTooltip({
      id: 'sb-help-tg-cooldown',
      label: 'Cooldown (segundos)',
      summary:
        'Tiempo mínimo de silencio antes de volver a enviar la misma alerta del mismo equipo si sigue activa. Evita spam cuando un valor oscila o permanece en crítico.',
      example: '300 (5 minutos) o 900 (15 minutos).'
    })
  );
  const cooldownIn = hEl('input', 'sb-input');
  cooldownIn.type = 'number';
  cooldownIn.id = 'sb-tg-cooldown';
  cooldownIn.name = 'tg_cooldown_sec';
  cooldownIn.max = String(TELEGRAM_LIMITS.cooldownMax);
  cooldownWrap.append(cooldownLabelRow, cooldownIn);

  const globalBox = hEl('div', 'sb-tg-global-events');
  const globalChecks = new Map<string, HTMLInputElement>();
  for (const g of TELEGRAM_GLOBAL_EVENT_REGISTRY) {
    const row = hEl('div', 'sb-label-with-tip');
    const lbl = hEl('label', 'sb-tg-switch-row');
    const id = `sb-tg-global-${g.key}`;
    lbl.htmlFor = id;
    const chk = hEl('input');
    chk.type = 'checkbox';
    chk.id = id;
    chk.name = `tg_global_${g.key}`;
    globalChecks.set(g.key, chk);
    const txt = hEl('span', 'sb-tg-global-lbl');
    txt.append(hEl('strong', '', g.label), hEl('small', 'sb-tg-muted', g.description));
    lbl.append(chk, txt);
    row.append(
      lbl,
      createHelpTooltip({
        id: `sb-help-tg-global-${g.key}`,
        label: g.label,
        summary: g.description,
        example: GLOBAL_EVENT_EXAMPLES[g.key]
      })
    );
    globalBox.appendChild(row);
  }

  formGrid.append(enabledRow, chatWrap, threadWrap, cooldownWrap, globalBox);

  const viewerHintBox = hEl(
    'div',
    'sb-tg-notice',
    'Pedile tu ID a @userinfobot y pasáselo al administrador para habilitar tus alertas.'
  );
  viewerHintBox.hidden = true;

  const accountActions = hEl('div', 'sb-tg-actions');
  const testBtn = hEl('button', 'sb-btn sb-btn-sm', 'Enviar prueba');
  testBtn.type = 'button';
  const saveAccountBtn = hEl('button', 'sb-btn sb-btn-primary sb-btn-sm', 'Guardar cuenta');
  saveAccountBtn.type = 'button';
  accountActions.append(testBtn, saveAccountBtn);

  accountCard.append(
    accountHead,
    botStatusEl,
    accountSkeleton,
    formGrid,
    viewerHintBox,
    accountActions
  );

  // --- Card 2: Bulk device editor ---
  const bulkCard = hEl('section', 'sb-settings-card sb-tg-card');
  const bulkTitleRow = hEl('div', 'sb-label-with-tip');
  bulkTitleRow.append(
    hEl('h3', 'sb-settings-card-title', 'Alertas masivas por dispositivo'),
    createHelpTooltip({
      id: 'sb-help-tg-bulk',
      label: 'Alertas masivas por dispositivo',
      summary:
        'Filtrá equipos, marcá uno o varios con el checkbox y elegí el modo de cada alerta con su selector (Sin cambio, Solo alerta, Alerta y recuperación, o Apagar; en Conexión también Al desconectarse, Al desconectarse y reconectarse y Solo al conectarse).',
      example:
        'Filtrá por tipo "Impresora", seleccioná todas y ajustá "Consumibles impresora" o "Atasco / error impresora".'
    })
  );
  bulkCard.appendChild(bulkTitleRow);

  const filterBar = hEl('div', 'sb-tg-filters');
  const searchIn = hEl('input', 'sb-input sb-tg-search');
  searchIn.type = 'search';
  searchIn.id = 'sb-tg-filter-search';
  searchIn.name = 'tg_filter_search';
  searchIn.placeholder = 'Filtrar por nombre, IP, MAC…';
  searchIn.setAttribute('aria-label', 'Filtrar dispositivos');

  const kindSel = hEl('select', 'sb-select');
  kindSel.id = 'sb-tg-filter-kind';
  kindSel.name = 'tg_filter_kind';
  kindSel.setAttribute('aria-label', 'Filtrar por tipo de equipo');
  const allKindOpt = hEl('option', '', 'Todos los tipos');
  allKindOpt.value = '';
  kindSel.appendChild(allKindOpt);
  for (const k of DEVICE_KINDS) {
    if (k === 'hub') continue;
    const opt = hEl('option', '', DEVICE_KIND_LABELS_ES[k]);
    opt.value = k;
    kindSel.appendChild(opt);
  }

  const statusSel = hEl('select', 'sb-select');
  statusSel.id = 'sb-tg-filter-status';
  statusSel.name = 'tg_filter_status';
  statusSel.setAttribute('aria-label', 'Filtrar por estado');
  for (const [val, lbl] of [
    ['', 'Todos los estados'],
    ['up', 'En línea'],
    ['down', 'Desconectado'],
    ['stale', 'Sin respuesta'],
    ['arp', 'Caché ARP']
  ] as const) {
    const opt = hEl('option', '', lbl);
    opt.value = val;
    statusSel.appendChild(opt);
  }

  const onlyActiveRow = hEl('div', 'sb-label-with-tip');
  const onlyActiveLbl = hEl('label', 'sb-tg-switch-row');
  onlyActiveLbl.htmlFor = 'sb-tg-filter-active';
  const onlyActiveChk = hEl('input');
  onlyActiveChk.type = 'checkbox';
  onlyActiveChk.id = 'sb-tg-filter-active';
  onlyActiveChk.name = 'tg_filter_active';
  onlyActiveLbl.append(onlyActiveChk, hEl('span', '', 'Solo con alertas activas'));
  onlyActiveRow.append(
    onlyActiveLbl,
    createHelpTooltip({
      id: 'sb-help-tg-only-active',
      label: 'Solo con alertas activas',
      summary:
        'Muestra únicamente los dispositivos que ya tienen al menos una alerta de Telegram habilitada para tu cuenta.',
      example: 'Útil para auditar rápido qué equipos te están notificando.'
    })
  );

  filterBar.append(searchIn, kindSel, statusSel, onlyActiveRow);

  const bulkDeltaBar = hEl('div', 'sb-tg-delta-bar');
  const bulkDeltaHead = hEl('div', 'sb-tg-delta-head');
  const bulkCountEl = hEl('span', 'sb-tg-bulk-count', '0 seleccionados');
  const bulkHintEl = hEl(
    'span',
    'sb-tg-muted',
    'Seleccioná uno o más equipos en la tabla para ver y editar sus alertas.'
  );
  bulkDeltaHead.append(bulkCountEl, bulkHintEl);
  const bulkToggles = hEl('div', 'sb-tg-delta-grid');
  const bulkSkeleton = hEl('div', 'sb-skeleton-wrap');
  bulkSkeleton.setAttribute('aria-hidden', 'true');
  bulkSkeleton.hidden = true;
  const bulkSkelTable = hEl('table', 'sb-skeleton-table');
  const bulkSkelBody = hEl('tbody');
  bulkSkelBody.appendChild(createSkeletonTableRows(4, 4));
  bulkSkelTable.appendChild(bulkSkelBody);
  bulkSkeleton.appendChild(bulkSkelTable);

  const bulkActions = hEl('div', 'sb-tg-actions');
  const bulkDiscardBtn = hEl('button', 'sb-btn sb-btn-sm', 'Descartar');
  bulkDiscardBtn.type = 'button';
  const bulkSaveBtn = hEl('button', 'sb-btn sb-btn-primary sb-btn-sm', 'Guardar selección');
  bulkSaveBtn.type = 'button';
  bulkActions.append(bulkDiscardBtn, bulkSaveBtn);

  const tableWrap = hEl('div', 'sb-tg-table-wrap');
  const table = hEl('table', 'sb-tg-table');
  const thead = hEl('thead');
  const headRow = hEl('tr');
  const masterTh = hEl('th');
  const masterChk = hEl('input');
  masterChk.type = 'checkbox';
  masterChk.id = 'sb-tg-bulk-master';
  masterChk.name = 'tg_bulk_master';
  masterChk.setAttribute('aria-label', 'Seleccionar todos los dispositivos visibles');
  masterTh.appendChild(masterChk);
  headRow.appendChild(masterTh);
  createSortableHeaders<BulkSortKey>({
    headRow,
    columns: BULK_SORT_COLUMNS,
    bind,
    buttonClass: 'sb-tg-sort-btn',
    iconClass: 'sb-tg-sort-ico',
    iconSize: SORT_ICON,
    initialKey: sortKey,
    initialDir: sortDir,
    defaultDirFor: (key) => (key === 'alerts' ? 'desc' : 'asc'),
    onChange: (key, dir) => {
      sortKey = key;
      sortDir = dir;
      renderTable();
    }
  });
  thead.appendChild(headRow);
  const tbody = hEl('tbody');
  table.append(thead, tbody);
  tableWrap.appendChild(table);

  bulkDeltaBar.append(bulkDeltaHead, bulkToggles);
  bulkCard.append(filterBar, bulkDeltaBar, bulkSkeleton, tableWrap, bulkActions);

  root.append(loadingRegion.announcer, loadingRegion.syncSlot, retrySlot, accountCard, bulkCard);

  let loadingState: LoadingState = 'idle';
  const applyLoading = (next: LoadingState): void => {
    loadingState = next;
    const isInitial = syncLoadingShell(loadingRegion, root, next, payload !== null);
    accountSkeleton.hidden = !isInitial;
    bulkSkeleton.hidden = !isInitial;
    formGrid.hidden = isInitial;
    accountActions.hidden = isInitial;
    tableWrap.hidden = isInitial;
    bulkActions.hidden = isInitial;
    applyBodyInert(formGrid, isInitial, searchIn);
    applyBodyInert(tableWrap, isInitial, searchIn);
    accountCard.classList.toggle('sb-loading-dim', next === 'refreshing');
    bulkCard.classList.toggle('sb-loading-dim', next === 'refreshing');
    if (next !== 'idle') {
      retrySlot.hidden = true;
      retrySlot.textContent = '';
    }
    if (next === 'refreshing') {
      saveAccountBtn.disabled = true;
      testBtn.disabled = true;
      bulkSaveBtn.disabled = true;
      bulkDiscardBtn.disabled = true;
    } else if (next === 'idle' && payload !== null) {
      renderAccount();
      renderBulkDeltaBar();
    }
  };

  const filteredDevices = (): TopologyNode[] => {
    const q = normalizeSearchText(filterText.trim());
    const list = allNodes.filter((n) => {
      if (n.type === 'hub') return false;
      if (filterKind && resolveDeviceKind(n) !== filterKind) return false;
      if (filterStatus && (n.status ?? 'up') !== filterStatus) return false;
      if (
        onlyWithAlerts &&
        resolveEffectiveNodeAlertModes(n, payload?.subscriptions[n.id]).size === 0
      ) {
        return false;
      }
      if (q && !buildSearchHaystack(n, incomingLinks.get(n.id)).includes(q)) return false;
      return true;
    });
    if (!sortKey) return list;
    const subs = payload?.subscriptions ?? {};
    const factor = sortDir === 'asc' ? 1 : -1;
    const activeKey = sortKey;
    return list.sort((a, b) => {
      let cmp: number;
      if (activeKey === 'name') {
        cmp = ES_COLLATOR.compare(a.name, b.name);
      } else if (activeKey === 'kind') {
        cmp = ES_COLLATOR.compare(
          DEVICE_KIND_LABELS_ES[resolveDeviceKind(a)],
          DEVICE_KIND_LABELS_ES[resolveDeviceKind(b)]
        );
      } else if (activeKey === 'status') {
        cmp = ES_COLLATOR.compare(
          formatNodeStatus(a.status ?? 'up'),
          formatNodeStatus(b.status ?? 'up')
        );
      } else {
        cmp =
          resolveEffectiveNodeAlertModes(a, subs[a.id]).size -
          resolveEffectiveNodeAlertModes(b, subs[b.id]).size;
      }
      if (cmp === 0) return ES_COLLATOR.compare(a.name, b.name);
      return cmp * factor;
    });
  };

  const renderAccount = (): void => {
    if (!payload) {
      botStatusEl.textContent = 'Cargando configuración de Telegram…';
      saveAccountBtn.disabled = true;
      testBtn.disabled = true;
      return;
    }
    const { bot, settings } = payload;
    const canEditDest = payload.can_edit_chat_id;
    const botParts = [
      bot.enabled ? (bot.configured ? 'Bot activo' : 'Falta token') : 'Bot desactivado (.env)'
    ];
    if (bot.bot_username) botParts.push(`@${bot.bot_username}`);
    if (bot.protect_content) botParts.push('Contenido protegido');
    botParts.push(`Hold-down: ${String(bot.hold_down_sec)}s`);
    if (bot.last_error) botParts.push(`Último error: ${bot.last_error}`);
    botStatusEl.textContent = botParts.join(' · ');

    if (!accountDirty) {
      enabledChk.checked = settings.enabled;
      chatIn.value = settings.chat_id ?? '';
      threadIn.value = settings.thread_id !== null ? String(settings.thread_id) : '';
      cooldownIn.value = String(settings.cooldown_sec);
      cooldownIn.min = String(payload.min_cooldown_sec);
      const intrChk = globalChecks.get('new_intruder');
      if (intrChk) intrChk.checked = settings.notify_new_intruder;
      const ipChk = globalChecks.get('ip_conflict');
      if (ipChk) ipChk.checked = settings.notify_ip_conflict;
      const moveChk = globalChecks.get('topology_move');
      if (moveChk) moveChk.checked = settings.notify_topology_move;
      const secChk = globalChecks.get('security_anomaly');
      if (secChk) secChk.checked = settings.notify_security_anomaly;
    }

    chatWrap.hidden = false;
    threadWrap.hidden = !canEditDest;
    chatIn.readOnly = !canEditDest;
    chatIn.disabled = false;
    chatIn.placeholder = canEditDest ? '123456789 o -100... o @canal' : 'Sin Chat ID autorizado';
    threadIn.disabled = !canEditDest;
    enabledChk.disabled = false;
    cooldownIn.disabled = false;
    for (const chk of globalChecks.values()) chk.disabled = false;
    saveAccountBtn.disabled = accountSaving || !accountDirty;
    testBtn.disabled = accountSaving || !bot.configured || (!canEditDest && !settings.chat_id);
    viewerHintBox.hidden = canEditDest || Boolean(settings.chat_id);
  };

  const buildBulkAlertItem = (
    desc: TelegramNodeAlertDescriptor,
    cov: SelectedAlertCoverage,
    state: BulkDeltaValue,
    selCount: number
  ): HTMLElement => {
    const item = hEl('div', 'sb-tg-bulk-item');
    const head = hEl('div', 'sb-tg-bulk-item-head');
    const labelEl = hEl('label', 'sb-tg-bulk-item-label');
    const selId = `sb-tg-bulk-sel-${desc.key}`;
    labelEl.htmlFor = selId;
    labelEl.title = desc.label;
    labelEl.append(
      createFaIconSvg(resolveTelegramAlertIcon(desc), { size: SMALL_ICON }),
      hEl('span', '', desc.label)
    );
    let covShort = 'Off';
    let covTitle = '';
    let covMod = ' sb-tg-cov-empty';
    if (cov.kind === 'uniform' && cov.uniformMode !== undefined) {
      covTitle = `Actual: ${formatTelegramAlertModeLabel(desc.key, cov.uniformMode)}`;
      if (cov.uniformMode === 'off') {
        covShort = 'Off';
        covMod = '';
      } else {
        covShort = 'On';
        covMod = ' sb-tg-cov-on';
      }
    } else if (cov.kind === 'mixed') {
      covShort = 'Mix';
      covTitle = `Mixto (${String(cov.activeCount)}/${String(cov.applicableCount)})`;
      covMod = ' sb-tg-cov-mixed';
    } else if (cov.kind === 'na') {
      covShort = 'N/A';
      covTitle = 'No aplica';
      covMod = ' sb-tg-cov-na';
    }
    const covBadge = hEl('span', `sb-tg-bulk-coverage${covMod}`, covShort);
    if (covTitle) {
      covBadge.title = covTitle;
      covBadge.setAttribute('aria-label', covTitle);
    }
    head.append(labelEl, covBadge);

    const sel = hEl('select', 'sb-select sb-tg-bulk-select');
    sel.id = selId;
    sel.name = `tg_bulk_${desc.key}`;
    sel.dataset.alertKey = desc.key;
    sel.setAttribute('aria-label', `${desc.label} para selección`);
    const inheritOpt = hEl('option', '', 'Sin cambio');
    inheritOpt.value = 'inherit';
    sel.appendChild(inheritOpt);
    for (const mode of getAllowedTelegramModes(desc.key)) {
      if (mode === 'off') continue;
      const opt = hEl('option', '', formatTelegramAlertModeLabel(desc.key, mode));
      opt.value = mode;
      sel.appendChild(opt);
    }
    const offOpt = hEl('option', '', 'Apagar');
    offOpt.value = 'off';
    sel.appendChild(offOpt);
    sel.value = state;
    sel.disabled = selCount === 0 || cov.kind === 'na' || bulkSaving;
    bind(
      sel,
      'change',
      () => {
        const val = sel.value;
        if (val === 'inherit') deltaByKey.delete(desc.key);
        else if (isTelegramAlertSettingMode(val)) deltaByKey.set(desc.key, val);
        updateBulkActionButtons(selCount);
      },
      deltaCleanups
    );
    item.append(head, sel);
    return item;
  };

  const updateBulkActionButtons = (selCount = selectedIds.size): void => {
    const hasChanges = deltaByKey.size > 0;
    bulkSaveBtn.disabled = bulkSaving || selCount === 0 || !hasChanges;
    bulkDiscardBtn.disabled = bulkSaving || (selCount === 0 && !hasChanges);
  };

  const renderBulkDeltaBar = (): void => {
    for (const fn of deltaCleanups.splice(0)) fn();
    const selectedNodes = allNodes.filter((n) => selectedIds.has(n.id));
    const selCount = selectedNodes.length;
    bulkCountEl.textContent = `${String(selCount)} seleccionado${selCount === 1 ? '' : 's'}`;
    bulkHintEl.textContent =
      selCount === 0
        ? 'Seleccioná uno o más equipos en la tabla para ver y editar sus alertas.'
        : 'Elegí el modo para cada alerta en los equipos seleccionados y luego guardá.';
    bulkToggles.textContent = '';
    const subs = payload?.subscriptions ?? {};

    for (const desc of TELEGRAM_NODE_ALERT_REGISTRY) {
      const cov = resolveSelectedAlertCoverage(desc.key, selectedNodes, subs);
      if (cov.kind === 'na' || cov.kind === 'none_selected') deltaByKey.delete(desc.key);
      const state: BulkDeltaValue =
        cov.kind === 'na' || cov.kind === 'none_selected'
          ? 'inherit'
          : (deltaByKey.get(desc.key) ?? 'inherit');
      bulkToggles.appendChild(buildBulkAlertItem(desc, cov, state, selCount));
    }

    updateBulkActionButtons(selCount);
  };

  const renderTable = (): void => {
    for (const fn of rowCleanups.splice(0)) fn();
    const rows = filteredDevices();
    tbody.textContent = '';
    let visibleSelected = 0;
    for (const node of rows) {
      const tr = hEl('tr');
      const tdChk = hEl('td');
      const chk = hEl('input');
      chk.type = 'checkbox';
      const safeId = node.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      chk.id = `sb-tg-row-${safeId}`;
      chk.name = `tg_node_${safeId}`;
      chk.checked = selectedIds.has(node.id);
      if (chk.checked) visibleSelected += 1;
      chk.setAttribute('aria-label', `Seleccionar ${node.name}`);
      bind(
        chk,
        'change',
        () => {
          if (chk.checked) selectedIds.add(node.id);
          else selectedIds.delete(node.id);
          renderBulkDeltaBar();
          syncMasterCheckbox();
        },
        rowCleanups
      );
      tdChk.appendChild(chk);

      const kind = resolveDeviceKind(node);
      const effectiveMap = resolveEffectiveNodeAlertModes(node, payload?.subscriptions[node.id]);
      const activeEntries = [...effectiveMap.entries()];
      const activeKeys = activeEntries.map(([k]) => k);
      const applicableCount = getApplicableTelegramAlerts(node, activeKeys).length;
      const alertsTd = hEl('td');
      const alertsWrap = hEl('div', 'sb-tg-row-alerts');
      alertsWrap.appendChild(
        hEl('span', 'sb-tg-row-count', `${String(activeEntries.length)}/${String(applicableCount)}`)
      );
      if (activeEntries.length === 0) {
        alertsWrap.appendChild(hEl('span', 'sb-tg-muted', 'Sin alertas'));
      } else {
        for (const [k, mode] of activeEntries) {
          const desc = TELEGRAM_NODE_ALERT_BY_KEY.get(k);
          if (!desc) continue;
          const modeLabel = formatTelegramAlertModeLabel(k, mode);
          const tip = createHelpTooltip({
            label: `${desc.label} — ${modeLabel}`,
            summary: `Configurado en ${node.name}.`,
            triggerContent: createFaIconSvg(resolveTelegramAlertIcon(desc, mode), { size: 12 }),
            triggerClassName: 'sb-tg-row-pill'
          });
          alertsWrap.appendChild(tip);
        }
      }
      alertsTd.appendChild(alertsWrap);
      tr.append(
        tdChk,
        hEl('td', 'sb-tg-dev-name', node.name),
        hEl('td', '', DEVICE_KIND_LABELS_ES[kind]),
        hEl('td', '', formatNodeStatus(node.status ?? 'up')),
        alertsTd
      );
      tbody.appendChild(tr);
    }
    masterChk.checked = rows.length > 0 && visibleSelected === rows.length;
    masterChk.indeterminate = visibleSelected > 0 && visibleSelected < rows.length;
    renderBulkDeltaBar();
  };

  const syncMasterCheckbox = (): void => {
    const rows = filteredDevices();
    const sel = rows.filter((n) => selectedIds.has(n.id)).length;
    masterChk.checked = rows.length > 0 && sel === rows.length;
    masterChk.indeterminate = sel > 0 && sel < rows.length;
  };

  const markAccountDirty = (): void => {
    accountDirty = true;
    saveAccountBtn.disabled = accountSaving;
  };

  for (const el of [enabledChk, ...globalChecks.values()]) {
    bind(el, 'change', markAccountDirty);
  }
  for (const el of [chatIn, threadIn, cooldownIn]) {
    bind(el, 'input', markAccountDirty);
  }

  bind(saveAccountBtn, 'click', () => {
    if (!opts.onSaveSettings || !payload || accountSaving) return;
    accountSaving = true;
    applyLoading('refreshing');
    saveAccountBtn.disabled = true;
    const canEditDest = payload.can_edit_chat_id;
    const rawThread = threadIn.value.trim();
    const rawCd = cooldownIn.value.trim();
    const basePatch: UserTelegramSettingsPatch = {
      enabled: enabledChk.checked,
      cooldown_sec: rawCd ? Number.parseInt(rawCd, 10) : null,
      notify_new_intruder: globalChecks.get('new_intruder')?.checked ?? false,
      notify_ip_conflict: globalChecks.get('ip_conflict')?.checked ?? false,
      notify_topology_move: globalChecks.get('topology_move')?.checked ?? false,
      notify_security_anomaly: globalChecks.get('security_anomaly')?.checked ?? false
    };
    const patch: UserTelegramSettingsPatch = canEditDest
      ? {
          ...basePatch,
          chat_id: chatIn.value.trim() || null,
          thread_id: rawThread ? Number.parseInt(rawThread, 10) : null
        }
      : basePatch;
    void opts
      .onSaveSettings(patch)
      .then((next) => {
        accountSaving = false;
        if (next) {
          payload = next;
          accountDirty = false;
        }
        applyLoading('idle');
        renderAccount();
      })
      .catch(() => {
        accountSaving = false;
        applyLoading('idle');
        renderAccount();
      });
  });

  bind(testBtn, 'click', () => {
    if (!opts.onTest || !payload || accountSaving) return;
    applyLoading('refreshing');
    testBtn.disabled = true;
    const canEditDest = payload.can_edit_chat_id;
    const body: TelegramTestBody = !canEditDest
      ? {}
      : {
          chat_id: chatIn.value.trim() || null,
          thread_id: threadIn.value.trim() ? Number.parseInt(threadIn.value.trim(), 10) : null
        };
    void opts
      .onTest(body)
      .then(() => {
        applyLoading('idle');
      })
      .catch(() => {
        applyLoading('idle');
      });
  });

  bind(searchIn, 'input', () => {
    filterText = searchIn.value;
    renderTable();
  });
  bind(kindSel, 'change', () => {
    filterKind = isDeviceKind(kindSel.value) ? kindSel.value : '';
    renderTable();
  });
  bind(statusSel, 'change', () => {
    const v = statusSel.value;
    filterStatus = v === 'up' || v === 'down' || v === 'stale' || v === 'arp' ? v : '';
    renderTable();
  });
  bind(onlyActiveChk, 'change', () => {
    onlyWithAlerts = onlyActiveChk.checked;
    renderTable();
  });
  bind(masterChk, 'change', () => {
    const rows = filteredDevices();
    if (masterChk.checked) {
      for (const n of rows) selectedIds.add(n.id);
    } else {
      for (const n of rows) selectedIds.delete(n.id);
    }
    renderTable();
  });
  bind(bulkDiscardBtn, 'click', () => {
    deltaByKey.clear();
    renderBulkDeltaBar();
  });
  bind(bulkSaveBtn, 'click', () => {
    if (!opts.onBulkSave || bulkSaving || selectedIds.size === 0) return;
    const set: Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>> = {};
    for (const [k, v] of deltaByKey) {
      if (v !== 'inherit') set[k] = v;
    }
    if (Object.keys(set).length === 0) return;
    bulkSaving = true;
    renderBulkDeltaBar();
    void opts
      .onBulkSave({ node_ids: [...selectedIds], set })
      .then((next) => {
        bulkSaving = false;
        if (next) {
          payload = next;
          deltaByKey.clear();
          renderTable();
        } else {
          renderBulkDeltaBar();
        }
      })
      .catch(() => {
        bulkSaving = false;
        renderBulkDeltaBar();
      });
  });

  renderAccount();
  renderTable();

  let lastPayload: TelegramMePayload | null = payload;
  let lastNodes: readonly TopologyNode[] = allNodes;
  let lastLinks: readonly TopologyLink[] = [];

  return {
    element: root,
    update: (nextPayload, nodes, links) => {
      const unchanged = nextPayload === lastPayload && nodes === lastNodes && links === lastLinks;
      payload = nextPayload;
      allNodes = nodes;
      if (loadingState !== 'idle') {
        applyLoading('idle');
      } else {
        retrySlot.hidden = true;
        retrySlot.textContent = '';
      }
      if (unchanged) return;
      lastPayload = nextPayload;
      lastNodes = nodes;
      lastLinks = links;
      incomingLinks = new Map();
      for (const l of links) incomingLinks.set(l.target, l);
      renderAccount();
      renderTable();
    },
    setLoading: (state) => {
      applyLoading(state);
    },
    setError: (message) => {
      applyLoading('idle');
      if (payload === null && message.length > 0 && opts.onRetry) {
        retrySlot.textContent = '';
        retrySlot.appendChild(createRetryCard(message, opts.onRetry));
        retrySlot.hidden = false;
      }
      if (message.length > 0) {
        opts.onNotify?.({ tone: 'error', title: message });
      }
    },
    reset: () => {
      payload = null;
      lastPayload = null;
      lastNodes = [];
      lastLinks = [];
      accountDirty = false;
      accountSaving = false;
      bulkSaving = false;
      selectedIds.clear();
      deltaByKey.clear();
      viewerHintBox.hidden = true;
      retrySlot.hidden = true;
      retrySlot.textContent = '';
      applyLoading('idle');
      renderAccount();
      renderTable();
    },
    destroy: () => {
      loadingRegion.destroy();
      for (const fn of rowCleanups.splice(0)) fn();
      for (const fn of deltaCleanups.splice(0)) fn();
      for (const fn of cleanups.splice(0)) fn();
      root.textContent = '';
    }
  };
}
