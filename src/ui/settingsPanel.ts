/**
 * Settings panel view for persistent alert thresholds, per-DeviceKind overrides,
 * and Phase 1 runtime UI/retention options (XSS-safe via textContent).
 */
import { DEVICE_KIND_LABELS_ES, DEVICE_KINDS, type DeviceKind } from '../shared/deviceKinds.ts';
import type { ErrorLogListPayload } from '../shared/errorLog.ts';
import type { LocationRecord } from '../shared/locations.ts';
import { DEFAULT_NODE_NAME_ORDER, type NodeNameSource } from '../shared/nodeDisplayName.ts';
import type { SensorHeartbeatInfo } from '../shared/sensor.ts';
import type {
  BulkTelegramBody,
  TelegramMePayload,
  TelegramTestBody,
  TelegramTestResult,
  UserTelegramSettingsPatch
} from '../shared/telegram.ts';
import type { TelegramSendLogListPayload } from '../shared/telegramSendLog.ts';
import {
  METRIC_APPLICABILITY_BY_KIND,
  RUNTIME_SETTING_BOUNDS,
  type FanThresholds,
  type MetricKey,
  type MetricThresholds,
  type RuntimeSettingKey,
  type RuntimeSettingsPatch,
  type SettingsApiPayload,
  type SettingsUpdatePatch,
  type SettingSource,
  type ThresholdPair,
  type ThresholdsKindPatch
} from '../shared/thresholds.ts';
import type { TopologyMoveLogListPayload } from '../shared/topologyMoveLog.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type {
  CreateUserBody,
  DeleteUserBody,
  UpdateUserBody,
  UsersListPayload
} from '../shared/users.ts';
import { createCredentialsSettingsTab } from './credentialsSettingsTab.ts';
import { formatSettingSource } from './detailLabels.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  FA_UI_ICONS,
  type AlertIconKey
} from './deviceIcons.ts';
import type { ErrorLogsQuery } from './errorsApi.ts';
import { createErrorsSettingsTab } from './errorsSettingsTab.ts';
import { createHelpTooltip } from './helpTooltip.ts';
import {
  applyBodyInert,
  createLoadingRegion,
  createSkeletonFormRow,
  type LoadingState,
  syncLoadingShell
} from './loadingState.ts';
import { createLocationsSettingsTab } from './locationsSettingsTab.ts';
import { hEl } from './svgDom.ts';
import type { TelegramLogsQuery } from './telegramLogsApi.ts';
import { createTelegramLogsSettingsTab } from './telegramLogsSettingsTab.ts';
import { createTelegramSettingsTab } from './telegramSettingsTab.ts';
import type { ToastOptions } from './toast.ts';
import type { TopologyMovesQuery } from './topologyMovesApi.ts';
import { createTopologyMovesSettingsTab } from './topologyMovesSettingsTab.ts';
import { createUsersSettingsTab } from './usersSettingsTab.ts';

export type SettingsSubTab =
  | 'general'
  | 'locations'
  | 'users'
  | 'credentials'
  | 'telegram'
  | 'errors'
  | 'moves'
  | 'telegram_logs';

interface SettingsTabDescriptor {
  readonly key: SettingsSubTab;
  readonly tabBtn: HTMLButtonElement;
  readonly panelEl: HTMLElement;
  readonly isVisible: () => boolean;
  readonly ensureMounted?: () => void;
  readonly onOpen?: () => void;
  readonly setLoading?: (state: LoadingState) => void;
  readonly reset?: () => void;
  readonly destroy?: () => void;
}

export interface SettingsPanelOptions {
  readonly onSave: (patch: SettingsUpdatePatch) => Promise<SettingsApiPayload | null>;
  readonly onDownloadBackup?: () => Promise<void>;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly locationsFetchFn?: typeof fetch;
  readonly locationsBaseUrl?: string;
  readonly getLocations?: () => readonly LocationRecord[];
  readonly getNodes?: () => readonly TopologyNode[];
  readonly onLocationsChanged?: (locations: LocationRecord[]) => void;
  readonly onTopologyChanged?: () => void;
  readonly onLocationsReordered?: (locations: LocationRecord[]) => void;
  readonly onErrorsOpen?: (query: ErrorLogsQuery) => void;
  readonly onErrorsRefresh?: (query: ErrorLogsQuery) => void;
  readonly onErrorsClear?: () => Promise<boolean>;
  readonly onErrorsRetry?: () => void;
  readonly onMovesOpen?: (query: TopologyMovesQuery) => void;
  readonly onMovesRefresh?: (query: TopologyMovesQuery) => void;
  readonly onMovesClear?: () => Promise<boolean>;
  readonly onMovesRetry?: () => void;
  readonly onTelegramLogsOpen?: (query: TelegramLogsQuery) => void;
  readonly onTelegramLogsRefresh?: (query: TelegramLogsQuery) => void;
  readonly onTelegramLogsClear?: () => Promise<boolean>;
  readonly onTelegramLogsRetry?: () => void;
  readonly onUsersOpen?: () => void;
  readonly onUsersCreate?: (body: CreateUserBody) => Promise<UsersListPayload>;
  readonly onUsersUpdate?: (body: UpdateUserBody) => Promise<UsersListPayload>;
  readonly onUsersDelete?: (body: DeleteUserBody) => Promise<UsersListPayload>;
  readonly onUsersRetry?: () => void;
  readonly onTelegramSaveSettings?: (
    patch: UserTelegramSettingsPatch
  ) => Promise<TelegramMePayload | null>;
  readonly onTelegramTest?: (
    body: TelegramTestBody
  ) => Promise<TelegramTestResult & { readonly error?: string }>;
  readonly onTelegramBulkSave?: (body: BulkTelegramBody) => Promise<TelegramMePayload | null>;
  readonly onTelegramOpen?: () => void;
  readonly onTelegramRetry?: () => void;
}

export interface SettingsPanelHandle {
  readonly element: HTMLElement;
  readonly update: (payload: SettingsApiPayload, force?: boolean) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly openSubTab: (tab: SettingsSubTab) => void;
  readonly setRole: (isAdmin: boolean) => void;
  readonly setAuthenticated: (authenticated: boolean) => void;
  readonly updateUsers: (payload: UsersListPayload | null) => void;
  readonly setUsersLoading: (state: LoadingState) => void;
  readonly setUsersError: (message: string) => void;
  readonly resetUsersState: () => void;
  readonly updateTelegram: (
    payload: TelegramMePayload | null,
    nodes: readonly TopologyNode[],
    links: readonly TopologyLink[]
  ) => void;
  readonly setTelegramLoading: (state: LoadingState) => void;
  readonly setTelegramError: (message: string) => void;
  readonly resetTelegramState: () => void;
  readonly updateErrors: (payload: ErrorLogListPayload | null) => void;
  readonly setErrorsLoading: (state: LoadingState) => void;
  readonly setErrorsError: (message: string) => void;
  readonly resetErrorsState: () => void;
  readonly updateMoves: (payload: TopologyMoveLogListPayload | null) => void;
  readonly setMovesLoading: (state: LoadingState) => void;
  readonly setMovesError: (message: string) => void;
  readonly resetMovesState: () => void;
  readonly updateTelegramLogs: (payload: TelegramSendLogListPayload | null) => void;
  readonly setTelegramLogsLoading: (state: LoadingState) => void;
  readonly setTelegramLogsError: (message: string) => void;
  readonly resetTelegramLogsState: () => void;
  readonly refreshLocations: (locations?: readonly LocationRecord[]) => void;
  readonly destroy: () => void;
}

interface MetricRowMeta {
  readonly key: MetricKey;
  readonly label: string;
  readonly unit: string;
  readonly icon: AlertIconKey;
  readonly critIcon?: AlertIconKey;
  readonly iconColor: string;
  readonly hint: string;
  readonly helpSummary: string;
  readonly helpExample: string;
  readonly step?: number;
}

const METRIC_ROWS: readonly MetricRowMeta[] = [
  {
    key: 'cpu',
    label: 'CPU',
    unit: '%',
    icon: 'cpu',
    iconColor: '#38bdf8',
    hint: 'Uso de procesador (0–100%)',
    helpSummary:
      'Porcentaje de uso sostenido de CPU. Cuando supera Alerta se marca en amarillo; al superar Crít. se marca en rojo y puede disparar aviso por Telegram si el equipo lo tiene activo.',
    helpExample: '75% alerta, 90% crítico en routers o servidores.'
  },
  {
    key: 'mem',
    label: 'RAM',
    unit: '%',
    icon: 'mem',
    iconColor: '#a78bfa',
    hint: 'Memoria utilizada (0–100%)',
    helpSummary:
      'Porcentaje de memoria RAM ocupada sobre el total reportado por SNMP o exporter. Ayuda a detectar fugas de memoria o saturación antes de que el equipo se congele.',
    helpExample: '80% alerta, 95% crítico en NAS o servidores Linux.'
  },
  {
    key: 'temp',
    label: 'Temperatura',
    unit: '°C',
    icon: 'temp',
    critIcon: 'heat',
    iconColor: '#f59e0b',
    hint: 'Alerta (termómetro) / Crítico (fuego)',
    helpSummary:
      'Temperatura principal del chasis o CPU. Usa ícono de termómetro en estado de alerta y fuego cuando alcanza o supera el valor crítico.',
    helpExample: '65°C alerta, 80°C crítico en hardware de rack.'
  },
  {
    key: 'hdd_temp',
    label: 'Temp. HDD',
    unit: '°C',
    icon: 'hddTemp',
    iconColor: '#fb923c',
    hint: 'Temperatura de discos (-20–120°C)',
    helpSummary:
      'Temperatura máxima reportada entre los discos físicos (SMART/SNMP). Valores sostenidos altos acortan la vida útil del arreglo RAID.',
    helpExample: '45°C alerta, 55°C crítico en bahías de NAS.'
  },
  {
    key: 'disk',
    label: 'Almacenamiento',
    unit: '%',
    icon: 'disk',
    iconColor: '#34d399',
    hint: 'Ocupación del volumen (0–100%)',
    helpSummary:
      'Porcentaje de espacio ocupado en volúmenes y particiones monitoreadas. Previene que bases de datos o logs llenen el disco.',
    helpExample: '80% alerta, 92% crítico en volúmenes de datos.'
  },
  {
    key: 'fan',
    label: 'Ventilador',
    unit: 'RPM',
    icon: 'fan',
    critIcon: 'fanStopped',
    iconColor: '#22d3ee',
    hint: '0 RPM siempre alerta como detenido',
    helpSummary:
      'Define tres límites enteros: Bajo (alerta si gira demasiado lento), Alto (alerta por velocidad excesiva) y Crít. (sobre-revolución). 0 RPM siempre se trata como ventilador detenido.',
    helpExample: 'Bajo 400 RPM, Alto 4500 RPM, Crít. 6000 RPM.'
  },
  {
    key: 'wifi_rssi',
    label: 'Señal Wi-Fi',
    unit: 'dBm',
    icon: 'wifi',
    iconColor: '#60a5fa',
    hint: 'Alerta cuando RSSI ≤ valor (-120 a 0; ej. -80 alerta, -85 crítico)',
    helpSummary:
      'Umbral descendente: cuanto más negativo es el número en dBm, peor es la señal inalámbrica. Por eso Alerta debe ser mayor que Crít.',
    helpExample: '-75 dBm alerta, -85 dBm crítico para clientes 2.4G/5G.'
  },
  {
    key: 'printer_supply',
    label: 'Consumible impresora',
    unit: '%',
    icon: 'printerSupply',
    iconColor: '#f472b6',
    hint: 'Alerta cuando % ≤ valor (ej. 15% alerta, 5% crítico)',
    helpSummary:
      'Umbral descendente para tinta, tóner o tambor reportados por SNMP. Al bajar del valor configurado se marca la barra de la impresora en la tarjeta y en el panel de alertas.',
    helpExample: '15% alerta, 5% crítico (o agotado si el sensor es binario).'
  },
  {
    key: 'optical_rx_dbm',
    label: 'Potencia óptica RX',
    unit: 'dBm',
    icon: 'linkQuality',
    iconColor: '#38bdf8',
    step: 0.1,
    hint: 'Alerta cuando RX < valor (-50 a 10 dBm; ej. -20 alerta, -24 crítico)',
    helpSummary:
      'Umbral descendente para módulos SFP/SFP+. Cuanto más negativo es el nivel óptico RX en dBm, peor es la señal recibida.',
    helpExample: '-20 dBm alerta, -24 dBm crítico en fibra monomodo/multimodo.'
  },
  {
    key: 'sfp_temp_c',
    label: 'Temp. módulo SFP',
    unit: '°C',
    icon: 'temp',
    critIcon: 'heat',
    iconColor: '#f59e0b',
    step: 1,
    hint: 'Temperatura interna del transceptor SFP (-20 a 120 °C)',
    helpSummary:
      'Temperatura reportada por DDM del módulo óptico. Valores elevados indican ventilación insuficiente o fallo inminente del láser.',
    helpExample: '65 °C alerta, 75 °C crítico.'
  },
  {
    key: 'port_err_rate',
    label: 'Errores de puerto',
    unit: 'err/min',
    icon: 'linkQuality',
    iconColor: '#fb7185',
    step: 0.1,
    hint: 'Errores CRC/FCS de entrada o salida por minuto',
    helpSummary:
      'Tasa máxima de errores por minuto en interfaces de router o puertos de switch. Valores sostenidos indican cable dañado, falso contacto o ruido eléctrico.',
    helpExample: '1 err/min alerta, 10 err/min crítico.'
  },
  {
    key: 'port_flaps_1h',
    label: 'Flaps de puerto (1h)',
    unit: 'flaps',
    icon: 'linkQuality',
    iconColor: '#f97316',
    step: 1,
    hint: 'Caídas y recuperaciones consecutivas en la última hora',
    helpSummary:
      'Cantidad de transiciones de estado up/down registradas en una ventana móvil de 1 hora por puerto físico.',
    helpExample: '3 flaps alerta, 10 flaps crítico.'
  }
];

const METRIC_META_BY_KEY = new Map<MetricKey, MetricRowMeta>(METRIC_ROWS.map((m) => [m.key, m]));

interface RuntimeRowMeta {
  readonly key: RuntimeSettingKey;
  readonly label: string;
  readonly hint: string;
  readonly helpSummary: string;
  readonly helpExample: string;
  readonly kind: 'text' | 'number';
  readonly min?: number;
  readonly max?: number;
}

const RUNTIME_ROWS: readonly RuntimeRowMeta[] = [
  {
    key: 'site_name',
    label: 'Nombre del sitio',
    hint: 'Título mostrado en el encabezado y pestaña (1–64 caracteres)',
    helpSummary:
      'Identifica este despliegue en el título del navegador, en el encabezado y en los mensajes de Telegram (por ejemplo, "Prueba de Telegram — Homelab"). Su valor inicial proviene de SITE_NAME en el archivo .env.',
    helpExample: 'Homelab, CEVT Central o Sucursal Norte.',
    kind: 'text'
  },
  {
    key: 'topology_ui_refresh_seconds',
    label: 'Refresco de la interfaz (s)',
    hint: 'Intervalo de actualización automática del navegador (5–300 segundos)',
    helpSummary:
      'Cada cuántos segundos el navegador vuelve a pedir el estado de la topología al servidor. Valores más bajos muestran cambios más rápido pero generan más consultas.',
    helpExample: '15 segundos para monitoreo habitual; 60 en pantallas pasivas.',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.topology_ui_refresh_seconds.min,
    max: RUNTIME_SETTING_BOUNDS.topology_ui_refresh_seconds.max
  },
  {
    key: 'offline_retention_hours',
    label: 'Retención de desconectados (h)',
    hint: 'Horas antes de purgar nodos no guardados (0 = desactivar)',
    helpSummary:
      'Tiempo que un dispositivo temporal (no guardado manualmente) permanece visible después de desconectarse antes de eliminarse del mapa. Poné 0 para conservarlos siempre.',
    helpExample: '24 horas para limpiar celulares de visita; 0 para auditoría.',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.offline_retention_hours.min,
    max: RUNTIME_SETTING_BOUNDS.offline_retention_hours.max
  },
  {
    key: 'retention_days',
    label: 'Retención histórica (días)',
    hint: 'Días de métricas conservados en SQLite (1–365)',
    helpSummary:
      'Cantidad de días que se guardan las series históricas (CPU, RAM, temperatura, tráfico e impresoras) en la base SQLite antes de ser podadas por la limpieza diaria.',
    helpExample: '30 días para uso normal; 90 días si necesitás comparar trimestres.',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.retention_days.min,
    max: RUNTIME_SETTING_BOUNDS.retention_days.max
  },
  {
    key: 'db_cleanup_hour',
    label: 'Hora de limpieza diaria (UTC)',
    hint: 'Hora de ejecución de limpieza automática (0–23)',
    helpSummary:
      'Hora en formato 24 h UTC en la que el servidor ejecuta la poda de métricas antiguas y mantenimiento rutinario de SQLite.',
    helpExample: '6 UTC (03:00 ART en Argentina).',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.db_cleanup_hour.min,
    max: RUNTIME_SETTING_BOUNDS.db_cleanup_hour.max
  }
];

const ICON_SIZE = 14;
const TITLE_ICON_SIZE = 16;

function pairEqual(a: ThresholdPair, b: ThresholdPair): boolean {
  return a.warn === b.warn && a.crit === b.crit;
}

function fanEqual(a: FanThresholds, b: FanThresholds): boolean {
  return a.low_warn === b.low_warn && a.high_warn === b.high_warn && a.high_crit === b.high_crit;
}

function metricValueEqual<K extends MetricKey>(
  key: K,
  a: MetricThresholds[K],
  b: MetricThresholds[K]
): boolean {
  if (key === 'fan') return fanEqual(a as FanThresholds, b as FanThresholds);
  return pairEqual(a as ThresholdPair, b as ThresholdPair);
}

function sourceBadgeLabel(source: SettingSource): string {
  return formatSettingSource(source);
}

function makeNumberInput(
  value: number,
  ariaLabel: string,
  name: string,
  cls = 'sb-settings-input',
  step?: number
): HTMLInputElement {
  const input = globalThis.document.createElement('input');
  input.type = 'number';
  input.name = name;
  input.step = step !== undefined ? String(step) : 'any';
  input.className = cls;
  input.value = String(value);
  input.setAttribute('aria-label', ariaLabel);
  return input;
}

function makeIconCell(meta: MetricRowMeta): HTMLElement {
  const wrap = hEl('span', 'sb-settings-metric-icon');
  wrap.appendChild(
    createFaIconSvg(FA_ALERT_ICONS[meta.icon], { size: ICON_SIZE, fill: meta.iconColor })
  );
  if (meta.critIcon) {
    wrap.appendChild(
      createFaIconSvg(FA_ALERT_ICONS[meta.critIcon], {
        size: ICON_SIZE,
        fill: meta.key === 'temp' ? '#ef4444' : '#f87171'
      })
    );
  }
  return wrap;
}

function cloneThresholds(src: SettingsApiPayload['thresholds']): {
  global: Record<MetricKey, MetricThresholds[MetricKey]>;
  byKind: Map<DeviceKind, Map<MetricKey, MetricThresholds[MetricKey]>>;
} {
  const global: Record<MetricKey, MetricThresholds[MetricKey]> = { ...src.global };
  const byKind = new Map<DeviceKind, Map<MetricKey, MetricThresholds[MetricKey]>>();
  for (const kind of DEVICE_KINDS) {
    const entry = src.by_kind[kind];
    if (!entry) continue;
    const map = new Map<MetricKey, MetricThresholds[MetricKey]>();
    for (const [k, v] of Object.entries(entry)) {
      if (v !== undefined) map.set(k as MetricKey, v);
    }
    if (map.size > 0) byKind.set(kind, map);
  }
  return { global, byKind };
}

function parseFinite(input: HTMLInputElement): number | null {
  const trimmed = input.value.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function createSettingsPanel(options: SettingsPanelOptions): SettingsPanelHandle {
  const root = hEl('section', 'sb-settings-view');
  root.id = 'sb-settings-view';
  root.setAttribute('aria-label', 'Configuración del programa');

  const inner = hEl('div', 'sb-settings-inner');

  const header = hEl('div', 'sb-settings-head');
  const titleRow = hEl('div', 'sb-settings-title-row');
  titleRow.append(
    createFaIconSvg(FA_UI_ICONS.gear, { size: TITLE_ICON_SIZE }),
    hEl('h2', 'sb-settings-title', 'Configuración')
  );
  const subtitle = hEl(
    'p',
    'sb-settings-subtitle',
    'Ajustá umbrales de alertas globales, excepciones por clasificación del equipo y parámetros seguros de interfaz y retención.'
  );
  header.append(titleRow, subtitle);

  // Section 1: Global thresholds
  const secGlobal = hEl('section', 'sb-settings-card');
  secGlobal.appendChild(hEl('h3', 'sb-settings-card-title', 'Umbrales globales e íconos'));
  secGlobal.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Cada alerta usa un ícono único para evitar confusiones. Estos valores se aplican cuando no existe una excepción para la clasificación del equipo.'
    )
  );
  const globalTableWrap = hEl('div', 'sb-settings-table-wrap');
  const globalTableBody = hEl('div', 'sb-settings-table');
  globalTableWrap.appendChild(globalTableBody);
  secGlobal.appendChild(globalTableWrap);

  // Section 2: Per-DeviceKind overrides
  const secKind = hEl('section', 'sb-settings-card');
  const kindHeader = hEl('div', 'sb-settings-kind-head');
  const kindTitleWrap = hEl('div', 'sb-settings-kind-title-wrap');
  const kindTitleRow = hEl('div', 'sb-label-with-tip');
  kindTitleRow.append(
    hEl('h3', 'sb-settings-card-title', 'Excepciones por clasificación del equipo'),
    createHelpTooltip({
      id: 'sb-help-settings-kind-overrides',
      label: 'Excepciones por clasificación del equipo',
      summary:
        'Permite sobrescribir los umbrales globales únicamente para una categoría de equipo (por ejemplo, temperaturas más estrictas para NAS o señal más exigente para cámaras Wi-Fi).',
      example: 'En Impresora, bajar Consumible impresora a 20% alerta / 10% crítico.'
    })
  );
  kindTitleWrap.append(
    kindTitleRow,
    hEl(
      'p',
      'sb-settings-card-desc',
      'Solo se muestran las métricas aplicables a cada clasificación. Activá Personalizar para definir excepciones o Heredar para volver al valor global.'
    )
  );
  const kindSelectWrap = hEl('div', 'sb-settings-kind-select-wrap');
  const kindSelectIcon = hEl('span', 'sb-settings-kind-icon');
  const kindSelect = globalThis.document.createElement('select');
  kindSelect.id = 'sb-settings-kind-select';
  kindSelect.className = 'sb-settings-select';
  kindSelect.setAttribute('aria-label', 'Clasificación del equipo');
  kindSelectWrap.append(kindSelectIcon, kindSelect);
  kindHeader.append(kindTitleWrap, kindSelectWrap);
  const kindTableWrap = hEl('div', 'sb-settings-table-wrap');
  const kindTableBody = hEl('div', 'sb-settings-table');
  kindTableWrap.appendChild(kindTableBody);
  secKind.append(kindHeader, kindTableWrap);

  // Section 3: Runtime settings migrated from .env
  const secRuntime = hEl('section', 'sb-settings-card');
  secRuntime.appendChild(hEl('h3', 'sb-settings-card-title', 'Ajustes generales y retención'));
  secRuntime.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Los cambios se aplican en caliente sin reiniciar el contenedor. Podés revertir cualquier valor a .env en cualquier momento.'
    )
  );
  const runtimeBody = hEl('div', 'sb-settings-runtime-list');
  const runtimeNote = hEl(
    'p',
    'sb-settings-env-note',
    'Las credenciales, hosts y tokens de dispositivos/sensores se gestionan cifrados desde la pestaña Credenciales. En .env solo permanecen VAULT_MASTER_KEY, acceso bootstrap, puertos, exportadores y cadencias.'
  );
  secRuntime.append(runtimeBody, runtimeNote);

  const NAME_SOURCE_CHIP_LABELS: Readonly<Record<NodeNameSource, string>> = {
    custom: 'Personalizado (Local)',
    router: 'Router (DHCP / ARP)',
    host: 'Equipo (hostname)'
  };
  const NAME_ORDER_PRESETS: ReadonlyArray<{
    readonly label: string;
    readonly order: readonly NodeNameSource[];
  }> = [
    { label: 'Local → Router → Equipo', order: ['custom', 'router', 'host'] },
    { label: 'Local → Equipo → Router', order: ['custom', 'host', 'router'] },
    { label: 'Router → Equipo → Local', order: ['router', 'host', 'custom'] }
  ];
  const secNameOrder = hEl('section', 'sb-settings-card');
  secNameOrder.appendChild(hEl('h3', 'sb-settings-card-title', 'Prioridad de nombres en el mapa'));
  secNameOrder.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Define el orden global cuando un nodo está en modo Automático. Se comparte entre todos los usuarios.'
    )
  );
  const nameOrderList = hEl('div', 'sb-name-order-list');
  const nameOrderPresetsWrap = hEl('div', 'sb-name-order-presets');
  secNameOrder.append(nameOrderList, nameOrderPresetsWrap);

  // Action bar
  const actionsBar = hEl('div', 'sb-settings-actions');
  const dirtyLabel = hEl('span', 'sb-settings-dirty-label', 'Cargando configuración…');
  const btnsWrap = hEl('div', 'sb-settings-actions-btns');
  const discardBtn = hEl('button', 'sb-btn', 'Descartar cambios');
  discardBtn.id = 'sb-settings-discard';
  discardBtn.type = 'button';
  discardBtn.disabled = true;
  const saveBtn = hEl('button', 'sb-btn sb-btn-primary', 'Guardar cambios');
  saveBtn.id = 'sb-settings-save';
  saveBtn.type = 'button';
  saveBtn.disabled = true;
  btnsWrap.append(discardBtn, saveBtn);
  actionsBar.append(dirtyLabel, btnsWrap);

  // Section 4: Manual database backup download
  const secBackup = hEl('section', 'sb-settings-card sb-settings-backup-card');
  const backupHeader = hEl('div', 'sb-settings-backup-row');
  const backupMeta = hEl('div', 'sb-settings-backup-meta');
  const backupIconWrap = hEl('span', 'sb-settings-backup-icon');
  backupIconWrap.setAttribute('aria-hidden', 'true');
  backupIconWrap.appendChild(createFaIconSvg(FA_DEVICE_ICONS.nas, { size: TITLE_ICON_SIZE }));
  const backupTitleWrap = hEl('div', 'sb-settings-kind-title-wrap');
  backupTitleWrap.append(
    hEl('h3', 'sb-settings-card-title', 'Respaldo de base de datos'),
    hEl(
      'p',
      'sb-settings-card-desc',
      'Generá una copia consistente en caliente de la base de datos SQLite y descargala en formato .db.'
    )
  );
  backupMeta.append(backupIconWrap, backupTitleWrap);
  const backupBtn = hEl('button', 'sb-btn sb-btn-primary sb-settings-backup-btn');
  backupBtn.id = 'sb-settings-db-backup-btn';
  backupBtn.type = 'button';
  const backupBtnLabel = hEl('span', '', 'Descargar respaldo (.db)');
  backupBtn.append(createFaIconSvg(FA_UI_ICONS.download, { size: ICON_SIZE }), backupBtnLabel);
  backupHeader.append(backupMeta, backupBtn);
  secBackup.appendChild(backupHeader);
  let backupDownloading = false;

  const subtabsBar = hEl('div', 'sb-settings-subtabs');
  subtabsBar.setAttribute('role', 'tablist');
  subtabsBar.setAttribute('aria-label', 'Secciones de configuración');

  const generalTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'General y umbrales');
  generalTabBtn.type = 'button';
  generalTabBtn.id = 'sb-settings-subtab-general';
  generalTabBtn.setAttribute('role', 'tab');
  generalTabBtn.setAttribute('aria-controls', 'sb-settings-general-panel');
  generalTabBtn.setAttribute('aria-selected', 'true');

  const usersTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Usuarios');
  usersTabBtn.type = 'button';
  usersTabBtn.id = 'sb-settings-subtab-users';
  usersTabBtn.setAttribute('role', 'tab');
  usersTabBtn.setAttribute('aria-controls', 'sb-settings-users-panel');
  usersTabBtn.setAttribute('aria-selected', 'false');

  const telegramTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Telegram');
  telegramTabBtn.type = 'button';
  telegramTabBtn.id = 'sb-settings-subtab-telegram';
  telegramTabBtn.setAttribute('role', 'tab');
  telegramTabBtn.setAttribute('aria-controls', 'sb-settings-telegram-panel');
  telegramTabBtn.setAttribute('aria-selected', 'false');

  const errorsTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Errores');
  errorsTabBtn.type = 'button';
  errorsTabBtn.id = 'sb-settings-subtab-errors';
  errorsTabBtn.setAttribute('role', 'tab');
  errorsTabBtn.setAttribute('aria-controls', 'sb-settings-errors-panel');
  errorsTabBtn.setAttribute('aria-selected', 'false');
  const locationsTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Ubicaciones');
  locationsTabBtn.type = 'button';
  locationsTabBtn.id = 'sb-settings-subtab-locations';
  locationsTabBtn.setAttribute('role', 'tab');
  locationsTabBtn.setAttribute('aria-controls', 'sb-settings-locations-panel');
  locationsTabBtn.setAttribute('aria-selected', 'false');
  const movesTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Cambios');
  movesTabBtn.type = 'button';
  movesTabBtn.id = 'sb-settings-subtab-moves';
  movesTabBtn.setAttribute('role', 'tab');
  movesTabBtn.setAttribute('aria-controls', 'sb-settings-moves-panel');
  movesTabBtn.setAttribute('aria-selected', 'false');
  const telegramLogsTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Envíos');
  telegramLogsTabBtn.type = 'button';
  telegramLogsTabBtn.id = 'sb-settings-subtab-telegram-logs';
  telegramLogsTabBtn.setAttribute('role', 'tab');
  telegramLogsTabBtn.setAttribute('aria-controls', 'sb-settings-telegram-logs-panel');
  telegramLogsTabBtn.setAttribute('aria-selected', 'false');
  const credentialsTabBtn = hEl('button', 'sb-btn sb-btn-sm sb-settings-subtab', 'Credenciales');
  credentialsTabBtn.type = 'button';
  credentialsTabBtn.id = 'sb-settings-subtab-credentials';
  credentialsTabBtn.setAttribute('role', 'tab');
  credentialsTabBtn.setAttribute('aria-controls', 'sb-settings-credentials-panel');
  credentialsTabBtn.setAttribute('aria-selected', 'false');
  subtabsBar.append(
    generalTabBtn,
    locationsTabBtn,
    usersTabBtn,
    credentialsTabBtn,
    telegramTabBtn,
    errorsTabBtn,
    movesTabBtn,
    telegramLogsTabBtn
  );

  const credentialsWrap = hEl('div', 'sb-settings-users-wrap');
  credentialsWrap.id = 'sb-settings-credentials-panel';
  credentialsWrap.setAttribute('role', 'tabpanel');
  credentialsWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-credentials');
  credentialsWrap.hidden = true;
  let credentialsTab: ReturnType<typeof createCredentialsSettingsTab> | null = null;
  const ensureCredentialsTab = (): ReturnType<typeof createCredentialsSettingsTab> => {
    if (!credentialsTab) {
      credentialsTab = createCredentialsSettingsTab({
        baseUrl: options.locationsBaseUrl ?? '',
        fetchFn: options.locationsFetchFn,
        getNodes: options.getNodes,
        onTopologyChanged: options.onTopologyChanged,
        onNotify: options.onNotify,
        onSessionExpired: () => {
          globalThis.location.reload();
        }
      });
      credentialsWrap.appendChild(credentialsTab.el);
    }
    return credentialsTab;
  };

  const generalWrap = hEl('div', 'sb-settings-general-wrap');
  generalWrap.id = 'sb-settings-general-panel';
  generalWrap.setAttribute('role', 'tabpanel');
  generalWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-general');
  const generalLoadingRegion = createLoadingRegion({ label: 'Cargando configuración general…' });
  const generalSkeleton = hEl('div', 'sb-skeleton-wrap');
  generalSkeleton.setAttribute('aria-hidden', 'true');
  generalSkeleton.hidden = true;
  generalSkeleton.append(
    createSkeletonFormRow(2),
    createSkeletonFormRow(2),
    createSkeletonFormRow(2)
  );
  const secSensors = hEl('section', 'sb-settings-card');
  const sensorsHeader = hEl('div', 'sb-settings-backup-row');
  const sensorsTitleWrap = hEl('div', 'sb-settings-kind-title-wrap');
  sensorsTitleWrap.append(
    hEl('h3', 'sb-settings-card-title', 'Sensores pasivos'),
    hEl(
      'p',
      'sb-settings-card-desc',
      'Estado en tiempo real de los sidecars Layer 2 que reportan ARP, DHCP y descubrimiento a este servidor.'
    )
  );
  const sensorsRefreshBtn = hEl('button', 'sb-btn sb-btn-sm', 'Actualizar');
  sensorsRefreshBtn.type = 'button';
  sensorsHeader.append(sensorsTitleWrap, sensorsRefreshBtn);

  const sensorsEmptyEl = hEl('p', 'sb-settings-card-desc', 'Sin sensores pasivos reportando.');
  const sensorsListWrap = hEl('div', 'sb-settings-runtime-list');
  sensorsListWrap.hidden = true;
  secSensors.append(sensorsHeader, sensorsEmptyEl, sensorsListWrap);

  const loadPassiveSensors = (): void => {
    const fetchFn = options.locationsFetchFn ?? fetch;
    const baseUrl = (options.locationsBaseUrl ?? '').replace(/\/+$/, '');
    void fetchFn(`${baseUrl}/topology/sensors`, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { readonly sensors?: readonly SensorHeartbeatInfo[] };
        const sensors = Array.isArray(data.sensors) ? data.sensors : [];
        if (sensors.length === 0) {
          sensorsEmptyEl.hidden = false;
          sensorsListWrap.hidden = true;
          sensorsListWrap.replaceChildren();
          return;
        }
        sensorsEmptyEl.hidden = true;
        sensorsListWrap.hidden = false;
        sensorsListWrap.replaceChildren(
          ...sensors.map((s) => {
            const row = hEl('div', 'sb-settings-runtime-row');
            const meta = hEl('div', 'sb-settings-kind-title-wrap');
            const titleLine = hEl('div', 'sb-settings-row-label');
            const nameEl = hEl('strong', undefined, s.sensor_id);
            const badge = hEl(
              'span',
              s.stale ? 'sb-badge sb-badge-override' : 'sb-badge sb-badge-db',
              s.stale ? 'Inactivo' : 'Activo'
            );
            titleLine.append(nameEl, ' ', badge);
            const ifaces = s.ifaces
              .map((ifaceInfo: SensorHeartbeatInfo['ifaces'][number]) =>
                ifaceInfo.subnet ? `${ifaceInfo.iface} (${ifaceInfo.subnet})` : ifaceInfo.iface
              )
              .join(', ');
            const desc = hEl('span', 'sb-settings-card-desc', ifaces || 'Sin interfaces');
            meta.append(titleLine, desc);
            const countBadge = hEl(
              'span',
              'sb-badge sb-badge-default',
              `${String(s.events_accepted_total)} eventos`
            );
            row.append(meta, countBadge);
            return row;
          })
        );
      })
      .catch((err: unknown) => {
        console.warn('[settings] failed to fetch passive sensors:', err);
      });
  };
  sensorsRefreshBtn.addEventListener('click', loadPassiveSensors);

  const generalBody = hEl('div', 'sb-settings-general-body');
  generalBody.append(
    secGlobal,
    secKind,
    secNameOrder,
    secRuntime,
    actionsBar,
    secBackup,
    secSensors
  );
  generalWrap.append(
    generalLoadingRegion.announcer,
    generalLoadingRegion.syncSlot,
    generalSkeleton,
    generalBody
  );

  let generalLoadingState: LoadingState = 'idle';
  const applyGeneralLoading = (state: LoadingState): void => {
    generalLoadingState = state;
    const isInitial = syncLoadingShell(
      generalLoadingRegion,
      generalWrap,
      state,
      serverPayload !== null
    );
    generalSkeleton.hidden = !isInitial;
    generalBody.hidden = isInitial;
    applyBodyInert(generalBody, isInitial, generalTabBtn);
    generalBody.classList.toggle('sb-loading-dim', state === 'refreshing');
    if (state === 'refreshing') {
      saveBtn.disabled = true;
      discardBtn.disabled = true;
      backupBtn.disabled = true;
    } else if (state === 'idle') {
      backupBtn.disabled = backupDownloading || !options.onDownloadBackup;
      syncActionBar();
    }
  };

  const usersWrap = hEl('div', 'sb-settings-users-wrap');
  usersWrap.id = 'sb-settings-users-panel';
  usersWrap.setAttribute('role', 'tabpanel');
  usersWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-users');
  usersWrap.hidden = true;
  let usersTab: ReturnType<typeof createUsersSettingsTab> | null = null;
  const ensureUsersTab = (): ReturnType<typeof createUsersSettingsTab> => {
    if (!usersTab) {
      usersTab = createUsersSettingsTab({
        onCreate: options.onUsersCreate,
        onUpdate: options.onUsersUpdate,
        onDelete: options.onUsersDelete,
        onNotify: options.onNotify,
        onRetry: options.onUsersRetry ?? options.onUsersOpen
      });
      usersWrap.appendChild(usersTab.element);
    }
    return usersTab;
  };

  const telegramWrap = hEl('div', 'sb-settings-telegram-wrap');
  telegramWrap.id = 'sb-settings-telegram-panel';
  telegramWrap.setAttribute('role', 'tabpanel');
  telegramWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-telegram');
  telegramWrap.hidden = true;
  let telegramTab: ReturnType<typeof createTelegramSettingsTab> | null = null;
  const ensureTelegramTab = (): ReturnType<typeof createTelegramSettingsTab> => {
    if (!telegramTab) {
      telegramTab = createTelegramSettingsTab({
        onSaveSettings: options.onTelegramSaveSettings,
        onTest: options.onTelegramTest,
        onBulkSave: options.onTelegramBulkSave,
        onNotify: options.onNotify,
        onRetry: options.onTelegramRetry ?? options.onTelegramOpen
      });
      telegramWrap.appendChild(telegramTab.element);
    }
    return telegramTab;
  };

  const errorsWrap = hEl('div', 'sb-settings-errors-wrap');
  errorsWrap.id = 'sb-settings-errors-panel';
  errorsWrap.setAttribute('role', 'tabpanel');
  errorsWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-errors');
  errorsWrap.hidden = true;
  let errorsTab: ReturnType<typeof createErrorsSettingsTab> | null = null;
  const ensureErrorsTab = (): ReturnType<typeof createErrorsSettingsTab> => {
    if (!errorsTab) {
      errorsTab = createErrorsSettingsTab({
        onRefresh: options.onErrorsRefresh,
        onClear: options.onErrorsClear,
        onNotify: options.onNotify,
        onRetry: options.onErrorsRetry ?? (() => options.onErrorsOpen?.({}))
      });
      errorsWrap.appendChild(errorsTab.element);
    }
    return errorsTab;
  };

  const movesWrap = hEl('div', 'sb-settings-errors-wrap');
  movesWrap.id = 'sb-settings-moves-panel';
  movesWrap.setAttribute('role', 'tabpanel');
  movesWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-moves');
  movesWrap.hidden = true;
  let movesTab: ReturnType<typeof createTopologyMovesSettingsTab> | null = null;
  const ensureMovesTab = (): ReturnType<typeof createTopologyMovesSettingsTab> => {
    if (!movesTab) {
      movesTab = createTopologyMovesSettingsTab({
        onRefresh: options.onMovesRefresh,
        onClear: options.onMovesClear,
        onNotify: options.onNotify,
        onRetry: options.onMovesRetry ?? (() => options.onMovesOpen?.({}))
      });
      movesWrap.appendChild(movesTab.element);
    }
    return movesTab;
  };

  const telegramLogsWrap = hEl('div', 'sb-settings-errors-wrap');
  telegramLogsWrap.id = 'sb-settings-telegram-logs-panel';
  telegramLogsWrap.setAttribute('role', 'tabpanel');
  telegramLogsWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-telegram-logs');
  telegramLogsWrap.hidden = true;
  let telegramLogsTab: ReturnType<typeof createTelegramLogsSettingsTab> | null = null;
  const ensureTelegramLogsTab = (): ReturnType<typeof createTelegramLogsSettingsTab> => {
    if (!telegramLogsTab) {
      telegramLogsTab = createTelegramLogsSettingsTab({
        isAdmin: isAdminRole,
        onRefresh: options.onTelegramLogsRefresh,
        onClear: options.onTelegramLogsClear,
        onNotify: options.onNotify,
        onRetry: options.onTelegramLogsRetry ?? (() => options.onTelegramLogsOpen?.({}))
      });
      telegramLogsWrap.appendChild(telegramLogsTab.element);
    }
    return telegramLogsTab;
  };

  const locationsWrap = hEl('div', 'sb-settings-locations-wrap');
  locationsWrap.id = 'sb-settings-locations-panel';
  locationsWrap.setAttribute('role', 'tabpanel');
  locationsWrap.setAttribute('aria-labelledby', 'sb-settings-subtab-locations');
  locationsWrap.hidden = true;
  let locationsTab: ReturnType<typeof createLocationsSettingsTab> | null = null;
  const ensureLocationsTab = (): ReturnType<typeof createLocationsSettingsTab> => {
    if (!locationsTab) {
      locationsTab = createLocationsSettingsTab({
        fetchFn: options.locationsFetchFn,
        baseUrl: options.locationsBaseUrl,
        getLocations: options.getLocations,
        getNodes: options.getNodes,
        onLocationsChanged: options.onLocationsChanged,
        onLocationsReordered: options.onLocationsReordered,
        onNotify: (message, kind) =>
          options.onNotify?.({ tone: kind === 'err' ? 'error' : 'ok', title: message })
      });
      locationsWrap.appendChild(locationsTab.element);
    }
    return locationsTab;
  };

  let isAdminRole = true;
  let isAuthenticated = true;
  let activeSubTab: SettingsSubTab = 'general';

  const tabDescriptors: readonly SettingsTabDescriptor[] = [
    {
      key: 'general',
      tabBtn: generalTabBtn,
      panelEl: generalWrap,
      isVisible: () => !isAuthenticated || isAdminRole,
      onOpen: () => {
        loadPassiveSensors();
      },
      setLoading: applyGeneralLoading,
      reset: () => applyGeneralLoading('idle'),
      destroy: () => generalLoadingRegion.destroy()
    },
    {
      key: 'locations',
      tabBtn: locationsTabBtn,
      panelEl: locationsWrap,
      isVisible: () => isAuthenticated && isAdminRole,
      ensureMounted: () => {
        ensureLocationsTab();
      },
      onOpen: () => {
        void ensureLocationsTab().load();
      },
      destroy: () => locationsTab?.destroy()
    },
    {
      key: 'users',
      tabBtn: usersTabBtn,
      panelEl: usersWrap,
      isVisible: () => isAuthenticated && isAdminRole,
      ensureMounted: () => {
        ensureUsersTab();
      },
      onOpen: () => options.onUsersOpen?.(),
      setLoading: (state) => ensureUsersTab().setLoading(state),
      reset: () => usersTab?.reset(),
      destroy: () => usersTab?.destroy()
    },
    {
      key: 'credentials',
      tabBtn: credentialsTabBtn,
      panelEl: credentialsWrap,
      isVisible: () => isAuthenticated && isAdminRole,
      ensureMounted: () => {
        ensureCredentialsTab();
      },
      onOpen: () => {
        void ensureCredentialsTab().load();
      },
      destroy: () => credentialsTab?.destroy()
    },
    {
      key: 'telegram',
      tabBtn: telegramTabBtn,
      panelEl: telegramWrap,
      isVisible: () => isAuthenticated,
      ensureMounted: () => {
        ensureTelegramTab();
      },
      onOpen: () => options.onTelegramOpen?.(),
      setLoading: (state) => ensureTelegramTab().setLoading(state),
      reset: () => telegramTab?.reset(),
      destroy: () => telegramTab?.destroy()
    },
    {
      key: 'errors',
      tabBtn: errorsTabBtn,
      panelEl: errorsWrap,
      isVisible: () => isAuthenticated && isAdminRole,
      ensureMounted: () => {
        ensureErrorsTab();
      },
      onOpen: () => options.onErrorsOpen?.({}),
      setLoading: (state) => ensureErrorsTab().setLoading(state),
      reset: () => errorsTab?.reset(),
      destroy: () => errorsTab?.destroy()
    },
    {
      key: 'moves',
      tabBtn: movesTabBtn,
      panelEl: movesWrap,
      isVisible: () => isAuthenticated && isAdminRole,
      ensureMounted: () => {
        ensureMovesTab();
      },
      onOpen: () => options.onMovesOpen?.({}),
      setLoading: (state) => ensureMovesTab().setLoading(state),
      reset: () => movesTab?.reset(),
      destroy: () => movesTab?.destroy()
    },
    {
      key: 'telegram_logs',
      tabBtn: telegramLogsTabBtn,
      panelEl: telegramLogsWrap,
      isVisible: () => isAuthenticated,
      ensureMounted: () => {
        ensureTelegramLogsTab();
      },
      onOpen: () => options.onTelegramLogsOpen?.({}),
      setLoading: (state) => ensureTelegramLogsTab().setLoading(state),
      reset: () => telegramLogsTab?.reset(),
      destroy: () => telegramLogsTab?.destroy()
    }
  ];

  const applyTabVisibility = (): void => {
    for (const desc of tabDescriptors) {
      desc.tabBtn.hidden = !desc.isVisible();
    }
    secBackup.hidden = !(isAuthenticated && isAdminRole);
  };
  const resolveAllowedSubTab = (tab: SettingsSubTab): SettingsSubTab => {
    const requested = tabDescriptors.find((d) => d.key === tab);
    if (requested?.isVisible()) return requested.key;
    return tabDescriptors.find((d) => d.isVisible())?.key ?? 'general';
  };
  const applySubTab = (tab: SettingsSubTab, notifyOpen = true): void => {
    applyTabVisibility();
    const next = resolveAllowedSubTab(tab);
    activeSubTab = next;
    for (const desc of tabDescriptors) {
      const selected = desc.key === next;
      desc.panelEl.hidden = !selected;
      desc.tabBtn.classList.toggle('sb-active', selected);
      desc.tabBtn.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        desc.ensureMounted?.();
        if (notifyOpen) desc.onOpen?.();
        if (typeof desc.tabBtn.scrollIntoView === 'function') {
          desc.tabBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
        }
      }
    }
  };
  for (const desc of tabDescriptors) {
    desc.tabBtn.addEventListener('click', () => applySubTab(desc.key));
  }
  subtabsBar.addEventListener('keydown', (ev: KeyboardEvent) => {
    const visible = tabDescriptors.filter((d) => !d.tabBtn.hidden);
    if (visible.length === 0) return;
    const curIdx = visible.findIndex((d) => d.key === activeSubTab);
    let nextIdx = -1;
    if (ev.key === 'ArrowRight') nextIdx = (curIdx + 1) % visible.length;
    else if (ev.key === 'ArrowLeft') nextIdx = (curIdx - 1 + visible.length) % visible.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = visible.length - 1;
    if (nextIdx < 0) return;
    ev.preventDefault();
    const target = visible[nextIdx];
    if (!target) return;
    applySubTab(target.key);
    target.tabBtn.focus();
  });

  inner.append(header, subtabsBar, ...tabDescriptors.map((d) => d.panelEl));
  root.appendChild(inner);

  let serverPayload: SettingsApiPayload | null = null;
  let draftGlobal: Record<MetricKey, MetricThresholds[MetricKey]> | null = null;
  let draftByKind = new Map<DeviceKind, Map<MetricKey, MetricThresholds[MetricKey]>>();
  let draftRuntime: Record<RuntimeSettingKey, string | number> | null = null;
  let draftNameOrder: NodeNameSource[] = [...DEFAULT_NODE_NAME_ORDER];
  let clearedRuntime = new Set<RuntimeSettingKey>();
  let selectedKind: DeviceKind = 'server';
  let dirty = false;
  let saving = false;
  let validationError = '';
  const cleanups: Array<() => void> = [];

  const diffGlobalThresholds = (
    baseGlobal: MetricThresholds,
    curGlobal: Readonly<Record<MetricKey, MetricThresholds[MetricKey]>>
  ): Partial<Record<MetricKey, MetricThresholds[MetricKey]>> => {
    const out: Partial<Record<MetricKey, MetricThresholds[MetricKey]>> = {};
    for (const row of METRIC_ROWS) {
      const k = row.key;
      if (!metricValueEqual(k, curGlobal[k], baseGlobal[k])) out[k] = curGlobal[k];
    }
    return out;
  };

  const diffKindThresholds = (
    serverByKind: Partial<Record<DeviceKind, Partial<MetricThresholds>>>
  ): Partial<Record<DeviceKind, ThresholdsKindPatch | null>> => {
    const out: Partial<Record<DeviceKind, ThresholdsKindPatch | null>> = {};
    const allKinds = new Set<DeviceKind>([
      ...(Object.keys(serverByKind) as DeviceKind[]),
      ...draftByKind.keys()
    ]);
    for (const kind of allKinds) {
      const serverMap = serverByKind[kind];
      const draftMap = draftByKind.get(kind);
      const kindDiff: Partial<Record<MetricKey, MetricThresholds[MetricKey] | null>> = {};
      for (const row of METRIC_ROWS) {
        const k = row.key;
        const sVal = serverMap?.[k];
        const dVal = draftMap?.get(k);
        if (dVal === undefined && sVal !== undefined) kindDiff[k] = null;
        else if (dVal !== undefined && (sVal === undefined || !metricValueEqual(k, dVal, sVal))) {
          kindDiff[k] = dVal;
        }
      }
      if (Object.keys(kindDiff).length > 0) out[kind] = kindDiff as ThresholdsKindPatch;
    }
    return out;
  };

  const diffRuntimeSettings = (
    payload: SettingsApiPayload,
    curRuntime: Readonly<Record<RuntimeSettingKey, string | number>>
  ): Partial<Record<RuntimeSettingKey, string | number | null>> => {
    const out: Partial<Record<RuntimeSettingKey, string | number | null>> = {};
    for (const row of RUNTIME_ROWS) {
      const k = row.key;
      if (clearedRuntime.has(k)) {
        if (payload.runtime_sources[k] === 'db') out[k] = null;
        continue;
      }
      if (curRuntime[k] !== payload.runtime[k]) out[k] = curRuntime[k];
    }
    return out;
  };

  const sameNameOrder = (a: readonly NodeNameSource[], b: readonly NodeNameSource[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);

  const buildPatch = (): SettingsUpdatePatch => {
    if (!serverPayload || !draftGlobal || !draftRuntime) return {};
    const globalPatch = diffGlobalThresholds(serverPayload.thresholds.global, draftGlobal);
    const byKindPatch = diffKindThresholds(serverPayload.thresholds.by_kind);
    const runtimePatch = diffRuntimeSettings(serverPayload, draftRuntime);
    const baseOrder = serverPayload.name_order;
    const nameOrderChanged = !sameNameOrder(draftNameOrder, baseOrder);
    const thresholdsOut =
      Object.keys(globalPatch).length > 0 || Object.keys(byKindPatch).length > 0
        ? {
            ...(Object.keys(globalPatch).length > 0
              ? { global: globalPatch as Partial<MetricThresholds> }
              : {}),
            ...(Object.keys(byKindPatch).length > 0 ? { by_kind: byKindPatch } : {})
          }
        : undefined;
    return {
      ...(thresholdsOut ? { thresholds: thresholdsOut } : {}),
      ...(Object.keys(runtimePatch).length > 0
        ? { runtime: runtimePatch as RuntimeSettingsPatch }
        : {}),
      ...(nameOrderChanged ? { name_order: [...draftNameOrder] } : {})
    };
  };

  const countPatchChanges = (patch: SettingsUpdatePatch): number => {
    let count = 0;
    if (patch.thresholds?.global) count += Object.keys(patch.thresholds.global).length;
    if (patch.thresholds?.by_kind) {
      for (const kv of Object.values(patch.thresholds.by_kind)) {
        if (kv === null) count += 1;
        else if (kv) count += Object.keys(kv).length;
      }
    }
    if (patch.runtime) count += Object.keys(patch.runtime).length;
    if (patch.name_order) count += 1;
    return count;
  };

  const syncActionBar = (): void => {
    const hasData = serverPayload !== null;
    const patch = hasData ? buildPatch() : {};
    const changeCount = countPatchChanges(patch);
    dirty = changeCount > 0;
    saveBtn.disabled = !hasData || saving || !dirty || validationError.length > 0;
    discardBtn.disabled = !hasData || saving || !dirty;
    if (!hasData) {
      dirtyLabel.textContent = validationError ? 'Sin datos de configuración' : 'Cargando…';
    } else if (saving) {
      dirtyLabel.textContent = 'Guardando cambios…';
    } else if (validationError) {
      dirtyLabel.textContent = validationError;
    } else if (dirty) {
      dirtyLabel.textContent = `${String(changeCount)} cambio(s) sin guardar`;
    } else {
      dirtyLabel.textContent = 'Todo sincronizado';
    }
  };

  const setValidation = (msg: string): void => {
    const prev = validationError;
    validationError = msg;
    if (msg.length > 0 && msg !== prev) {
      options.onNotify?.({ tone: 'error', title: msg });
    }
    syncActionBar();
  };

  const populateKindSelect = (): void => {
    kindSelect.textContent = '';
    for (const kind of DEVICE_KINDS) {
      const ovCount = draftByKind.get(kind)?.size ?? 0;
      const opt = globalThis.document.createElement('option');
      opt.value = kind;
      opt.textContent =
        ovCount > 0
          ? `${DEVICE_KIND_LABELS_ES[kind]} (${String(ovCount)})`
          : DEVICE_KIND_LABELS_ES[kind];
      kindSelect.appendChild(opt);
    }
    kindSelect.value = selectedKind;
    kindSelectIcon.textContent = '';
    kindSelectIcon.appendChild(createFaIconSvg(FA_DEVICE_ICONS[selectedKind], { size: ICON_SIZE }));
  };

  const buildThresholdInputs = (
    meta: MetricRowMeta,
    currentVal: MetricThresholds[MetricKey],
    disabled: boolean,
    labelPrefix: string,
    namePrefix: string,
    onChange: (nextVal: MetricThresholds[MetricKey]) => void
  ): HTMLElement => {
    const cell = hEl('div', 'sb-settings-inputs');
    if (meta.key === 'fan') {
      const fan = currentVal as FanThresholds;
      const lowIn = makeNumberInput(
        fan.low_warn,
        `${labelPrefix} ${meta.label} bajo`,
        `${namePrefix}-${meta.key}-low`
      );
      const hiWIn = makeNumberInput(
        fan.high_warn,
        `${labelPrefix} ${meta.label} alto warn`,
        `${namePrefix}-${meta.key}-high-warn`
      );
      const hiCIn = makeNumberInput(
        fan.high_crit,
        `${labelPrefix} ${meta.label} crítico`,
        `${namePrefix}-${meta.key}-high-crit`
      );
      lowIn.disabled = disabled;
      hiWIn.disabled = disabled;
      hiCIn.disabled = disabled;
      const emit = (): void => {
        const low = parseFinite(lowIn);
        const hiW = parseFinite(hiWIn);
        const hiC = parseFinite(hiCIn);
        if (low === null || hiW === null || hiC === null) {
          setValidation(`${labelPrefix} ${meta.label}: completá los 3 valores numéricos.`);
          return;
        }
        if (!(Number.isInteger(low) && Number.isInteger(hiW) && Number.isInteger(hiC))) {
          setValidation(`${labelPrefix} ${meta.label}: los RPM deben ser enteros.`);
          return;
        }
        if (!(low >= 1 && low < hiW && hiW < hiC && hiC <= 30000)) {
          setValidation(`${labelPrefix} ${meta.label}: debe cumplir 0 < bajo < alto < crítico.`);
          return;
        }
        setValidation('');
        onChange({ low_warn: low, high_warn: hiW, high_crit: hiC });
      };
      lowIn.addEventListener('input', emit);
      hiWIn.addEventListener('input', emit);
      hiCIn.addEventListener('input', emit);
      const wrapField = (lbl: string, input: HTMLInputElement): HTMLElement => {
        const f = hEl('label', 'sb-settings-field');
        f.append(hEl('span', 'sb-settings-field-lbl', lbl), input);
        return f;
      };
      cell.append(
        wrapField('Bajo', lowIn),
        wrapField('Alto', hiWIn),
        wrapField('Crít.', hiCIn),
        hEl('span', 'sb-settings-unit', meta.unit)
      );
      return cell;
    }

    const pair = currentVal as ThresholdPair;
    const warnIn = makeNumberInput(
      pair.warn,
      `${labelPrefix} ${meta.label} alerta`,
      `${namePrefix}-${meta.key}-warn`,
      'sb-settings-input',
      meta.step
    );
    const critIn = makeNumberInput(
      pair.crit,
      `${labelPrefix} ${meta.label} crítico`,
      `${namePrefix}-${meta.key}-crit`,
      'sb-settings-input',
      meta.step
    );
    warnIn.disabled = disabled;
    critIn.disabled = disabled;
    const isDescending =
      meta.key === 'printer_supply' || meta.key === 'wifi_rssi' || meta.key === 'optical_rx_dbm';
    const isPct = meta.unit === '%';
    const isDbm = meta.key === 'wifi_rssi' || meta.key === 'optical_rx_dbm';
    const emit = (): void => {
      const w = parseFinite(warnIn);
      const c = parseFinite(critIn);
      if (w === null || c === null) {
        setValidation(`${labelPrefix} ${meta.label}: ingresá números válidos.`);
        return;
      }
      if (isPct && (w < 0 || w > 100 || c < 0 || c > 100)) {
        setValidation(`${labelPrefix} ${meta.label}: los valores deben estar entre 0 y 100%.`);
        return;
      }
      if (isDbm && (w < -120 || w > 0 || c < -120 || c > 0)) {
        setValidation(`${labelPrefix} ${meta.label}: los valores deben estar entre -120 y 0 dBm.`);
        return;
      }
      if (isDescending) {
        if (w <= c) {
          setValidation(`${labelPrefix} ${meta.label}: alerta debe ser mayor que crítico.`);
          return;
        }
      } else if (w >= c) {
        setValidation(`${labelPrefix} ${meta.label}: alerta debe ser menor que crítico.`);
        return;
      }
      setValidation('');
      onChange({ warn: w, crit: c });
    };
    warnIn.addEventListener('input', emit);
    critIn.addEventListener('input', emit);
    const fW = hEl('label', 'sb-settings-field');
    fW.append(hEl('span', 'sb-settings-field-lbl', 'Alerta'), warnIn);
    const fC = hEl('label', 'sb-settings-field');
    fC.append(hEl('span', 'sb-settings-field-lbl', 'Crít.'), critIn);
    cell.append(fW, fC, hEl('span', 'sb-settings-unit', meta.unit));
    return cell;
  };

  const appendMetricTitle = (title: HTMLElement, meta: MetricRowMeta, idPrefix: string): void => {
    title.append(
      makeIconCell(meta),
      hEl('span', '', meta.label),
      createHelpTooltip({
        id: `${idPrefix}-${meta.key}`,
        label: meta.label,
        summary: meta.helpSummary,
        example: meta.helpExample
      })
    );
  };

  const renderGlobalTable = (): void => {
    globalTableBody.textContent = '';
    if (!draftGlobal) return;
    for (const meta of METRIC_ROWS) {
      const row = hEl('div', 'sb-settings-row');
      const info = hEl('div', 'sb-settings-row-info');
      const title = hEl('div', 'sb-settings-row-title');
      appendMetricTitle(title, meta, 'sb-help-global');
      info.append(title, hEl('div', 'sb-settings-row-hint', meta.hint));
      const inputs = buildThresholdInputs(
        meta,
        draftGlobal[meta.key],
        false,
        'Global',
        'sb-settings-global',
        (nextVal) => {
          if (!draftGlobal) return;
          draftGlobal[meta.key] = nextVal;
          syncActionBar();
          renderKindTable();
        }
      );
      row.append(info, inputs);
      globalTableBody.appendChild(row);
    }
  };

  const renderKindTable = (): void => {
    kindTableBody.textContent = '';
    if (!serverPayload || !draftGlobal) return;
    const applicable = METRIC_APPLICABILITY_BY_KIND[selectedKind];
    if (applicable.length === 0) {
      kindTableBody.appendChild(
        hEl(
          'div',
          'sb-settings-empty',
          `La clasificación "${DEVICE_KIND_LABELS_ES[selectedKind]}" no reporta métricas configurables.`
        )
      );
      return;
    }
    const draftKindMap = draftByKind.get(selectedKind);
    const presetKindMap = serverPayload.defaults.thresholds.by_kind[selectedKind];

    for (const key of applicable) {
      const meta = METRIC_META_BY_KEY.get(key);
      if (!meta) continue;
      const hasOverride = draftKindMap?.has(key) ?? false;
      const effectiveVal = hasOverride
        ? (draftKindMap?.get(key) as MetricThresholds[MetricKey])
        : draftGlobal[key];
      const presetVal = presetKindMap?.[key];
      const isPreset =
        hasOverride && presetVal !== undefined && metricValueEqual(key, effectiveVal, presetVal);

      const row = hEl('div', `sb-settings-row${hasOverride ? ' sb-is-override' : ''}`);
      const info = hEl('div', 'sb-settings-row-info');
      const title = hEl('div', 'sb-settings-row-title');
      appendMetricTitle(title, meta, `sb-help-kind-${selectedKind}`);
      const badgeCls = isPreset
        ? 'sb-settings-badge sb-badge-preset'
        : hasOverride
          ? 'sb-settings-badge sb-badge-override'
          : 'sb-settings-badge sb-badge-inherited';
      const badgeText = isPreset ? 'Preajuste' : hasOverride ? 'Personalizado' : 'Heredado';
      title.appendChild(hEl('span', badgeCls, badgeText));
      info.append(title, hEl('div', 'sb-settings-row-hint', meta.hint));

      const inputs = buildThresholdInputs(
        meta,
        effectiveVal,
        !hasOverride,
        DEVICE_KIND_LABELS_ES[selectedKind],
        `sb-settings-kind-${selectedKind}`,
        (nextVal) => {
          let map = draftByKind.get(selectedKind);
          if (!map) {
            map = new Map<MetricKey, MetricThresholds[MetricKey]>();
            draftByKind.set(selectedKind, map);
          }
          map.set(key, nextVal);
          syncActionBar();
        }
      );

      const toggleBtn = hEl(
        'button',
        `sb-btn sb-settings-row-btn${hasOverride ? ' sb-active' : ''}`,
        hasOverride ? 'Heredar' : 'Personalizar'
      );
      toggleBtn.type = 'button';
      toggleBtn.addEventListener('click', () => {
        setValidation('');
        if (hasOverride) {
          const map = draftByKind.get(selectedKind);
          map?.delete(key);
          if (map && map.size === 0) draftByKind.delete(selectedKind);
        } else {
          let map = draftByKind.get(selectedKind);
          if (!map) {
            map = new Map<MetricKey, MetricThresholds[MetricKey]>();
            draftByKind.set(selectedKind, map);
          }
          map.set(key, draftGlobal?.[key] ?? effectiveVal);
        }
        populateKindSelect();
        renderKindTable();
        syncActionBar();
      });

      row.append(info, inputs, toggleBtn);
      kindTableBody.appendChild(row);
    }
  };

  const renderRuntimeList = (): void => {
    runtimeBody.textContent = '';
    if (!serverPayload || !draftRuntime) return;
    for (const meta of RUNTIME_ROWS) {
      const k = meta.key;
      const src = clearedRuntime.has(k) ? 'env' : serverPayload.runtime_sources[k];
      const row = hEl('div', 'sb-settings-runtime-row');
      const info = hEl('div', 'sb-settings-row-info');
      const title = hEl('div', 'sb-settings-row-title');
      title.append(
        hEl('span', '', meta.label),
        hEl('span', `sb-settings-badge sb-badge-${src}`, sourceBadgeLabel(src)),
        createHelpTooltip({
          id: `sb-help-rt-${k}`,
          label: meta.label,
          summary: meta.helpSummary,
          example: meta.helpExample
        })
      );
      info.append(title, hEl('div', 'sb-settings-row-hint', meta.hint));

      const controls = hEl('div', 'sb-settings-runtime-controls');
      const input = globalThis.document.createElement('input');
      input.id = `sb-settings-rt-${k}`;
      input.className = 'sb-settings-input sb-settings-input-rt';
      input.setAttribute('aria-label', meta.label);
      if (meta.kind === 'text') {
        input.type = 'text';
        input.maxLength = RUNTIME_SETTING_BOUNDS.site_name_max_len;
        input.value = String(draftRuntime[k]);
        input.addEventListener('input', () => {
          if (!draftRuntime) return;
          clearedRuntime.delete(k);
          const trimmed = input.value.trim();
          if (trimmed.length < RUNTIME_SETTING_BOUNDS.site_name_min_len) {
            setValidation('El nombre del sitio no puede estar vacío.');
            return;
          }
          setValidation('');
          draftRuntime[k] = trimmed;
          syncActionBar();
        });
      } else {
        input.type = 'number';
        input.step = '1';
        if (meta.min !== undefined) input.min = String(meta.min);
        if (meta.max !== undefined) input.max = String(meta.max);
        input.value = String(draftRuntime[k]);
        input.addEventListener('input', () => {
          if (!draftRuntime) return;
          clearedRuntime.delete(k);
          const val = parseFinite(input);
          if (
            val === null ||
            !Number.isInteger(val) ||
            (meta.min !== undefined && val < meta.min) ||
            (meta.max !== undefined && val > meta.max)
          ) {
            setValidation(
              `${meta.label}: entero entre ${String(meta.min ?? 0)} y ${String(meta.max ?? 999)}.`
            );
            return;
          }
          setValidation('');
          draftRuntime[k] = val;
          syncActionBar();
        });
      }
      controls.appendChild(input);

      if (serverPayload.runtime_sources[k] === 'db' && !clearedRuntime.has(k)) {
        const revertBtn = hEl('button', 'sb-btn sb-settings-row-btn', 'Volver a .env');
        revertBtn.type = 'button';
        revertBtn.addEventListener('click', () => {
          clearedRuntime.add(k);
          setValidation('');
          renderRuntimeList();
          syncActionBar();
        });
        controls.appendChild(revertBtn);
      }

      row.append(info, controls);
      runtimeBody.appendChild(row);
    }
  };

  const renderNameOrderCard = (): void => {
    nameOrderList.textContent = '';
    nameOrderPresetsWrap.textContent = '';
    const lastIdx = draftNameOrder.length - 1;
    for (let i = 0; i < draftNameOrder.length; i += 1) {
      const key = draftNameOrder[i];
      if (!key) continue;
      const chip = hEl('div', 'sb-name-order-chip');
      const badge = hEl('span', 'sb-name-order-rank', String(i + 1));
      const label = hEl('span', 'sb-name-order-label', NAME_SOURCE_CHIP_LABELS[key]);
      const leftBtn = hEl('button', 'sb-btn sb-btn-icon sb-name-order-move', '←');
      leftBtn.type = 'button';
      leftBtn.disabled = i === 0;
      leftBtn.setAttribute('aria-label', `Subir prioridad de ${NAME_SOURCE_CHIP_LABELS[key]}`);
      leftBtn.addEventListener('click', () => {
        if (i <= 0) return;
        const next = [...draftNameOrder];
        const prev = next[i - 1];
        const cur = next[i];
        if (!prev || !cur) return;
        next[i - 1] = cur;
        next[i] = prev;
        draftNameOrder = next;
        renderNameOrderCard();
        syncActionBar();
      });
      const rightBtn = hEl('button', 'sb-btn sb-btn-icon sb-name-order-move', '→');
      rightBtn.type = 'button';
      rightBtn.disabled = i === lastIdx;
      rightBtn.setAttribute('aria-label', `Bajar prioridad de ${NAME_SOURCE_CHIP_LABELS[key]}`);
      rightBtn.addEventListener('click', () => {
        if (i >= lastIdx) return;
        const next = [...draftNameOrder];
        const nextItem = next[i + 1];
        const cur = next[i];
        if (!nextItem || !cur) return;
        next[i + 1] = cur;
        next[i] = nextItem;
        draftNameOrder = next;
        renderNameOrderCard();
        syncActionBar();
      });
      chip.append(badge, label, leftBtn, rightBtn);
      nameOrderList.appendChild(chip);
    }
    for (const preset of NAME_ORDER_PRESETS) {
      const btn = hEl('button', 'sb-btn sb-name-order-preset', preset.label);
      btn.type = 'button';
      if (sameNameOrder(draftNameOrder, preset.order)) btn.classList.add('is-active');
      btn.addEventListener('click', () => {
        draftNameOrder = [...preset.order];
        renderNameOrderCard();
        syncActionBar();
      });
      nameOrderPresetsWrap.appendChild(btn);
    }
    const resetBtn = hEl('button', 'sb-btn sb-name-order-reset', 'Restaurar defecto');
    resetBtn.type = 'button';
    resetBtn.disabled = sameNameOrder(draftNameOrder, DEFAULT_NODE_NAME_ORDER);
    resetBtn.addEventListener('click', () => {
      draftNameOrder = [...DEFAULT_NODE_NAME_ORDER];
      renderNameOrderCard();
      syncActionBar();
    });
    nameOrderPresetsWrap.appendChild(resetBtn);
  };

  const loadFromPayload = (payload: SettingsApiPayload): void => {
    serverPayload = payload;
    const cloned = cloneThresholds(payload.thresholds);
    draftGlobal = cloned.global;
    draftByKind = cloned.byKind;
    draftRuntime = { ...payload.runtime };
    draftNameOrder = [...payload.name_order];
    clearedRuntime = new Set<RuntimeSettingKey>();
    setValidation('');
    populateKindSelect();
    renderGlobalTable();
    renderKindTable();
    renderNameOrderCard();
    renderRuntimeList();
    syncActionBar();
  };

  const onKindChange = (): void => {
    selectedKind = kindSelect.value as DeviceKind;
    kindSelectIcon.textContent = '';
    kindSelectIcon.appendChild(createFaIconSvg(FA_DEVICE_ICONS[selectedKind], { size: ICON_SIZE }));
    renderKindTable();
  };
  kindSelect.addEventListener('change', onKindChange);
  cleanups.push(() => kindSelect.removeEventListener('change', onKindChange));

  const onDiscard = (): void => {
    if (!serverPayload) return;
    loadFromPayload(serverPayload);
  };
  discardBtn.addEventListener('click', onDiscard);
  cleanups.push(() => discardBtn.removeEventListener('click', onDiscard));

  const onSaveClick = (): void => {
    if (!serverPayload || saving || validationError.length > 0) return;
    const patch = buildPatch();
    if (countPatchChanges(patch) === 0) return;
    saving = true;
    syncActionBar();
    void options
      .onSave(patch)
      .then((updated) => {
        if (!updated) {
          options.onNotify?.({ tone: 'error', title: 'No se pudo guardar la configuración' });
          return;
        }
        loadFromPayload(updated);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Error al guardar la configuración.';
        options.onNotify?.({ tone: 'error', title: msg });
      })
      .finally(() => {
        saving = false;
        syncActionBar();
      });
  };
  saveBtn.addEventListener('click', onSaveClick);
  cleanups.push(() => saveBtn.removeEventListener('click', onSaveClick));

  const onBackupClick = (): void => {
    if (!options.onDownloadBackup || backupDownloading || generalLoadingState === 'refreshing') {
      return;
    }
    backupDownloading = true;
    backupBtn.disabled = true;
    backupBtnLabel.textContent = 'Generando respaldo…';
    void options.onDownloadBackup().finally(() => {
      backupDownloading = false;
      backupBtn.disabled = !options.onDownloadBackup || generalLoadingState === 'refreshing';
      backupBtnLabel.textContent = 'Descargar respaldo (.db)';
    });
  };
  backupBtn.disabled = !options.onDownloadBackup;
  backupBtn.addEventListener('click', onBackupClick);
  cleanups.push(() => backupBtn.removeEventListener('click', onBackupClick));
  cleanups.push(() => sensorsRefreshBtn.removeEventListener('click', loadPassiveSensors));

  return {
    element: root,
    update: (payload, force = false) => {
      if ((dirty || validationError.length > 0) && !force && serverPayload !== null) return;
      applyGeneralLoading('idle');
      loadFromPayload(payload);
      loadPassiveSensors();
    },
    setLoading: (state) => {
      applyGeneralLoading(state);
    },
    setError: (message) => {
      applyGeneralLoading('idle');
      if (message.length > 0) options.onNotify?.({ tone: 'error', title: message });
      syncActionBar();
    },
    openSubTab: (tab) => {
      applySubTab(tab);
    },
    setRole: (isAdmin) => {
      isAdminRole = isAdmin;
      telegramLogsTab?.setRole(isAdmin);
      applySubTab(activeSubTab, false);
    },
    setAuthenticated: (authenticated) => {
      isAuthenticated = authenticated;
      applySubTab(activeSubTab, false);
    },
    updateUsers: (payload) => {
      ensureUsersTab().update(payload);
    },
    setUsersLoading: (state) => {
      ensureUsersTab().setLoading(state);
    },
    setUsersError: (message) => {
      ensureUsersTab().setError(message);
    },
    resetUsersState: () => {
      usersTab?.reset();
    },
    updateTelegram: (payload, nodes, links) => {
      ensureTelegramTab().update(payload, nodes, links);
    },
    setTelegramLoading: (state) => {
      ensureTelegramTab().setLoading(state);
    },
    setTelegramError: (message) => {
      ensureTelegramTab().setError(message);
    },
    resetTelegramState: () => {
      telegramTab?.reset();
    },
    updateErrors: (payload) => {
      ensureErrorsTab().update(payload);
    },
    setErrorsLoading: (state) => {
      ensureErrorsTab().setLoading(state);
    },
    setErrorsError: (message) => {
      ensureErrorsTab().setError(message);
    },
    resetErrorsState: () => {
      errorsTab?.reset();
    },
    updateMoves: (payload) => {
      ensureMovesTab().update(payload);
    },
    setMovesLoading: (state) => {
      ensureMovesTab().setLoading(state);
    },
    setMovesError: (message) => {
      ensureMovesTab().setError(message);
    },
    resetMovesState: () => {
      movesTab?.reset();
    },
    updateTelegramLogs: (payload) => {
      ensureTelegramLogsTab().update(payload);
    },
    setTelegramLogsLoading: (state) => {
      ensureTelegramLogsTab().setLoading(state);
    },
    setTelegramLogsError: (message) => {
      ensureTelegramLogsTab().setError(message);
    },
    resetTelegramLogsState: () => {
      telegramLogsTab?.reset();
    },
    refreshLocations: (locs) => {
      locationsTab?.refresh(locs);
    },
    destroy: () => {
      for (const fn of cleanups) fn();
      for (const desc of tabDescriptors) desc.destroy?.();
      root.remove();
    }
  };
}
