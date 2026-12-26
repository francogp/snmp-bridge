/**
 * Settings panel view for persistent alert thresholds, per-DeviceKind overrides,
 * and Phase 1 runtime UI/retention options (XSS-safe via textContent).
 */
import { DEVICE_KIND_LABELS_ES, DEVICE_KINDS, type DeviceKind } from '../shared/deviceKinds.ts';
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
import { formatSettingSource } from './detailLabels.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  FA_UI_ICONS,
  type AlertIconKey
} from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export interface SettingsPanelOptions {
  readonly onSave: (patch: SettingsUpdatePatch) => Promise<SettingsApiPayload | null>;
}

export interface SettingsPanelHandle {
  readonly element: HTMLElement;
  readonly update: (payload: SettingsApiPayload, force?: boolean) => void;
  readonly setError: (message: string) => void;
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
}

const METRIC_ROWS: readonly MetricRowMeta[] = [
  {
    key: 'cpu',
    label: 'CPU',
    unit: '%',
    icon: 'cpu',
    iconColor: '#38bdf8',
    hint: 'Uso de procesador (0–100%)'
  },
  {
    key: 'mem',
    label: 'RAM',
    unit: '%',
    icon: 'mem',
    iconColor: '#a78bfa',
    hint: 'Memoria utilizada (0–100%)'
  },
  {
    key: 'temp',
    label: 'Temperatura',
    unit: '°C',
    icon: 'temp',
    critIcon: 'heat',
    iconColor: '#f59e0b',
    hint: 'Alerta (termómetro) / Crítico (fuego)'
  },
  {
    key: 'hdd_temp',
    label: 'Temp. HDD',
    unit: '°C',
    icon: 'hddTemp',
    iconColor: '#fb923c',
    hint: 'Temperatura de discos (-20–120°C)'
  },
  {
    key: 'disk',
    label: 'Almacenamiento',
    unit: '%',
    icon: 'disk',
    iconColor: '#34d399',
    hint: 'Ocupación del volumen (0–100%)'
  },
  {
    key: 'fan',
    label: 'Ventilador',
    unit: 'RPM',
    icon: 'fan',
    critIcon: 'fanStopped',
    iconColor: '#22d3ee',
    hint: '0 RPM siempre alerta como detenido'
  },
  {
    key: 'wifi_weak_rssi',
    label: 'Señal Wi-Fi débil',
    unit: 'dBm',
    icon: 'wifi',
    iconColor: '#60a5fa',
    hint: 'Alerta cuando RSSI ≤ valor (-120 a 0)'
  },
  {
    key: 'printer_supply',
    label: 'Consumible impresora',
    unit: '%',
    icon: 'printerSupply',
    iconColor: '#f472b6',
    hint: 'Alerta cuando % ≤ valor (ej. 15% alerta, 5% crítico)'
  }
];

const METRIC_META_BY_KEY = new Map<MetricKey, MetricRowMeta>(METRIC_ROWS.map((m) => [m.key, m]));

interface RuntimeRowMeta {
  readonly key: RuntimeSettingKey;
  readonly label: string;
  readonly hint: string;
  readonly kind: 'text' | 'number';
  readonly min?: number;
  readonly max?: number;
}

const RUNTIME_ROWS: readonly RuntimeRowMeta[] = [
  {
    key: 'site_name',
    label: 'Nombre del sitio',
    hint: 'Título mostrado en el encabezado y pestaña (1–64 caracteres)',
    kind: 'text'
  },
  {
    key: 'topology_ui_refresh_seconds',
    label: 'Refresco de la interfaz (s)',
    hint: 'Intervalo de actualización automática del navegador (5–300 segundos)',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.topology_ui_refresh_seconds.min,
    max: RUNTIME_SETTING_BOUNDS.topology_ui_refresh_seconds.max
  },
  {
    key: 'offline_retention_hours',
    label: 'Retención de desconectados (h)',
    hint: 'Horas antes de purgar nodos no guardados (0 = desactivar)',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.offline_retention_hours.min,
    max: RUNTIME_SETTING_BOUNDS.offline_retention_hours.max
  },
  {
    key: 'retention_days',
    label: 'Retención histórica (días)',
    hint: 'Días de métricas conservados en SQLite (1–365)',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.retention_days.min,
    max: RUNTIME_SETTING_BOUNDS.retention_days.max
  },
  {
    key: 'db_cleanup_hour',
    label: 'Hora de limpieza diaria (UTC)',
    hint: 'Hora de ejecución de limpieza automática (0–23)',
    kind: 'number',
    min: RUNTIME_SETTING_BOUNDS.db_cleanup_hour.min,
    max: RUNTIME_SETTING_BOUNDS.db_cleanup_hour.max
  }
];

const ICON_SIZE = 14;
const TITLE_ICON_SIZE = 16;
const SMALL_ICON_SIZE = 12;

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
  if (key === 'wifi_weak_rssi') return a === b;
  return pairEqual(a as ThresholdPair, b as ThresholdPair);
}

function sourceBadgeLabel(source: SettingSource): string {
  return formatSettingSource(source);
}

function makeNumberInput(
  value: number,
  ariaLabel: string,
  name: string,
  cls = 'sb-settings-input'
): HTMLInputElement {
  const input = globalThis.document.createElement('input');
  input.type = 'number';
  input.name = name;
  input.step = 'any';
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

  const errorBanner = hEl('div', 'sb-settings-banner sb-settings-banner-error sb-hidden');
  errorBanner.setAttribute('role', 'alert');
  errorBanner.setAttribute('aria-live', 'polite');

  const statusBanner = hEl('div', 'sb-settings-banner sb-settings-banner-ok sb-hidden');
  statusBanner.setAttribute('role', 'status');
  statusBanner.setAttribute('aria-live', 'polite');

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
  kindTitleWrap.append(
    hEl('h3', 'sb-settings-card-title', 'Excepciones por clasificación del equipo'),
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
    'Por seguridad, credenciales, API keys, puertos, SNMP_PORT_OVERRIDES, exportadores y cadencias de sondeo permanecen exclusivamente en el archivo .env.'
  );
  secRuntime.append(runtimeBody, runtimeNote);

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

  inner.append(header, errorBanner, statusBanner, secGlobal, secKind, secRuntime, actionsBar);
  root.appendChild(inner);

  let serverPayload: SettingsApiPayload | null = null;
  let draftGlobal: Record<MetricKey, MetricThresholds[MetricKey]> | null = null;
  let draftByKind = new Map<DeviceKind, Map<MetricKey, MetricThresholds[MetricKey]>>();
  let draftRuntime: Record<RuntimeSettingKey, string | number> | null = null;
  let clearedRuntime = new Set<RuntimeSettingKey>();
  let selectedKind: DeviceKind = 'server';
  let dirty = false;
  let saving = false;
  let validationError = '';
  const cleanups: Array<() => void> = [];

  const setBanner = (el: HTMLElement, msg: string): void => {
    el.textContent = msg;
    el.classList.toggle('sb-hidden', msg.length === 0);
  };

  const buildPatch = (): SettingsUpdatePatch => {
    if (!serverPayload || !draftGlobal || !draftRuntime) return {};
    const globalPatch: Partial<Record<MetricKey, MetricThresholds[MetricKey]>> = {};
    for (const row of METRIC_ROWS) {
      const k = row.key;
      const cur = draftGlobal[k];
      const base = serverPayload.thresholds.global[k];
      if (!metricValueEqual(k, cur, base)) {
        globalPatch[k] = cur;
      }
    }

    const byKindPatch: Partial<Record<DeviceKind, ThresholdsKindPatch | null>> = {};
    const allKinds = new Set<DeviceKind>([
      ...(Object.keys(serverPayload.thresholds.by_kind) as DeviceKind[]),
      ...draftByKind.keys()
    ]);
    for (const kind of allKinds) {
      const serverMap = serverPayload.thresholds.by_kind[kind];
      const draftMap = draftByKind.get(kind);
      const kindDiff: Partial<Record<MetricKey, MetricThresholds[MetricKey] | null>> = {};
      for (const row of METRIC_ROWS) {
        const k = row.key;
        const sVal = serverMap?.[k];
        const dVal = draftMap?.get(k);
        if (dVal === undefined && sVal !== undefined) {
          kindDiff[k] = null;
        } else if (dVal !== undefined && sVal === undefined) {
          kindDiff[k] = dVal;
        } else if (dVal !== undefined && sVal !== undefined && !metricValueEqual(k, dVal, sVal)) {
          kindDiff[k] = dVal;
        }
      }
      if (Object.keys(kindDiff).length > 0) {
        byKindPatch[kind] = kindDiff as ThresholdsKindPatch;
      }
    }

    const runtimePatch: Partial<Record<RuntimeSettingKey, string | number | null>> = {};
    for (const row of RUNTIME_ROWS) {
      const k = row.key;
      if (clearedRuntime.has(k)) {
        if (serverPayload.runtime_sources[k] === 'db') {
          runtimePatch[k] = null;
        }
        continue;
      }
      if (draftRuntime[k] !== serverPayload.runtime[k]) {
        runtimePatch[k] = draftRuntime[k];
      }
    }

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
        : {})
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
    validationError = msg;
    setBanner(errorBanner, msg);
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

    if (meta.key === 'wifi_weak_rssi') {
      const rssi = currentVal as number;
      const rssiIn = makeNumberInput(
        rssi,
        `${labelPrefix} ${meta.label}`,
        `${namePrefix}-${meta.key}-rssi`
      );
      rssiIn.disabled = disabled;
      rssiIn.addEventListener('input', () => {
        const val = parseFinite(rssiIn);
        if (val === null || val < -120 || val > 0) {
          setValidation(`${labelPrefix} ${meta.label}: valor entre -120 y 0 dBm.`);
          return;
        }
        setValidation('');
        onChange(val);
      });
      const f = hEl('label', 'sb-settings-field');
      f.append(hEl('span', 'sb-settings-field-lbl', '≤'), rssiIn);
      cell.append(f, hEl('span', 'sb-settings-unit', meta.unit));
      return cell;
    }

    const pair = currentVal as ThresholdPair;
    const warnIn = makeNumberInput(
      pair.warn,
      `${labelPrefix} ${meta.label} alerta`,
      `${namePrefix}-${meta.key}-warn`
    );
    const critIn = makeNumberInput(
      pair.crit,
      `${labelPrefix} ${meta.label} crítico`,
      `${namePrefix}-${meta.key}-crit`
    );
    warnIn.disabled = disabled;
    critIn.disabled = disabled;
    const isDescending = meta.key === 'printer_supply';
    const isPct = meta.unit === '%';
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

  const renderGlobalTable = (): void => {
    globalTableBody.textContent = '';
    if (!draftGlobal) return;
    for (const meta of METRIC_ROWS) {
      const row = hEl('div', 'sb-settings-row');
      const info = hEl('div', 'sb-settings-row-info');
      const title = hEl('div', 'sb-settings-row-title');
      title.append(makeIconCell(meta), hEl('span', '', meta.label));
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
      title.append(makeIconCell(meta), hEl('span', '', meta.label));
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
        hEl('span', `sb-settings-badge sb-badge-${src}`, sourceBadgeLabel(src))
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

  const loadFromPayload = (payload: SettingsApiPayload): void => {
    serverPayload = payload;
    const cloned = cloneThresholds(payload.thresholds);
    draftGlobal = cloned.global;
    draftByKind = cloned.byKind;
    draftRuntime = { ...payload.runtime };
    clearedRuntime = new Set<RuntimeSettingKey>();
    setValidation('');
    populateKindSelect();
    renderGlobalTable();
    renderKindTable();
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
    setBanner(statusBanner, '');
    loadFromPayload(serverPayload);
  };
  discardBtn.addEventListener('click', onDiscard);
  cleanups.push(() => discardBtn.removeEventListener('click', onDiscard));

  const onSaveClick = (): void => {
    if (!serverPayload || saving || validationError.length > 0) return;
    const patch = buildPatch();
    if (countPatchChanges(patch) === 0) return;
    saving = true;
    setBanner(statusBanner, '');
    setBanner(errorBanner, '');
    syncActionBar();
    void options
      .onSave(patch)
      .then((updated) => {
        if (!updated) {
          setBanner(errorBanner, 'No se pudo guardar la configuración.');
          return;
        }
        loadFromPayload(updated);
        setBanner(statusBanner, 'Configuración guardada y aplicada.');
        statusBanner.prepend(
          createFaIconSvg(FA_ALERT_ICONS.shield, { size: SMALL_ICON_SIZE, fill: '#4ade80' })
        );
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Error al guardar la configuración.';
        setBanner(errorBanner, msg);
      })
      .finally(() => {
        saving = false;
        syncActionBar();
      });
  };
  saveBtn.addEventListener('click', onSaveClick);
  cleanups.push(() => saveBtn.removeEventListener('click', onSaveClick));

  return {
    element: root,
    update: (payload, force = false) => {
      if (dirty && !force && serverPayload !== null) return;
      loadFromPayload(payload);
    },
    setError: (message) => {
      setBanner(errorBanner, message);
      syncActionBar();
    },
    destroy: () => {
      for (const fn of cleanups) fn();
      root.remove();
    }
  };
}
