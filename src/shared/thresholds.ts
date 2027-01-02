/**
 * Pure shared alert threshold contracts, defaults, per-DeviceKind resolution,
 * and fail-loud validation for runtime settings overrides.
 * Intentionally free of any UI or server imports.
 */
import { type DeviceKind, isDeviceKind } from './deviceKinds.ts';
import { isValidNodeNameOrder, type NodeNameSource } from './nodeDisplayName.ts';

export interface ThresholdPair {
  readonly warn: number;
  readonly crit: number;
}

export interface FanThresholds {
  readonly low_warn: number;
  readonly high_warn: number;
  readonly high_crit: number;
}

export interface MetricThresholds {
  readonly cpu: ThresholdPair;
  readonly mem: ThresholdPair;
  readonly temp: ThresholdPair;
  readonly hdd_temp: ThresholdPair;
  readonly disk: ThresholdPair;
  readonly fan: FanThresholds;
  readonly wifi_rssi: ThresholdPair;
  readonly printer_supply: ThresholdPair;
  readonly optical_rx_dbm: ThresholdPair;
  readonly sfp_temp_c: ThresholdPair;
  readonly port_err_rate: ThresholdPair;
  readonly port_flaps_1h: ThresholdPair;
}

export type MetricKey = keyof MetricThresholds;

export interface ThresholdsConfig {
  readonly global: MetricThresholds;
  readonly by_kind: Partial<Record<DeviceKind, Partial<MetricThresholds>>>;
}

export interface RuntimeSettingsValues {
  readonly site_name: string;
  readonly topology_ui_refresh_seconds: number;
  readonly offline_retention_hours: number;
  readonly retention_days: number;
  readonly db_cleanup_hour: number;
}

export type RuntimeSettingKey = keyof RuntimeSettingsValues;

export interface RuntimeSettingsOverrides {
  readonly site_name?: string;
  readonly topology_ui_refresh_seconds?: number;
  readonly offline_retention_hours?: number;
  readonly retention_days?: number;
  readonly db_cleanup_hour?: number;
}

export type RuntimeSettingsPatch = {
  readonly [K in RuntimeSettingKey]?: RuntimeSettingsValues[K] | null;
};

export type ThresholdsKindPatch = {
  readonly [K in MetricKey]?: MetricThresholds[K] | null;
};

export interface SettingsUpdatePatch {
  readonly thresholds?: {
    readonly global?: Partial<MetricThresholds>;
    readonly by_kind?: Partial<Record<DeviceKind, ThresholdsKindPatch | null>>;
  };
  readonly runtime?: RuntimeSettingsPatch;
  readonly name_order?: readonly NodeNameSource[];
}

export type SettingSource = 'default' | 'env' | 'db';

export interface SettingsApiPayload {
  readonly thresholds: ThresholdsConfig;
  readonly name_order: readonly NodeNameSource[];
  readonly defaults: {
    readonly thresholds: ThresholdsConfig;
    readonly runtime: RuntimeSettingsValues;
    readonly name_order: readonly NodeNameSource[];
  };
  readonly runtime: RuntimeSettingsValues;
  readonly runtime_sources: Record<RuntimeSettingKey, SettingSource>;
}

export const DEFAULT_THRESHOLDS: ThresholdsConfig = {
  global: {
    cpu: { warn: 75, crit: 90 },
    mem: { warn: 85, crit: 95 },
    temp: { warn: 70, crit: 85 },
    hdd_temp: { warn: 48, crit: 55 },
    disk: { warn: 80, crit: 90 },
    fan: { low_warn: 800, high_warn: 6000, high_crit: 7200 },
    wifi_rssi: { warn: -80, crit: -85 },
    printer_supply: { warn: 15, crit: 5 },
    optical_rx_dbm: { warn: -20, crit: -24 },
    sfp_temp_c: { warn: 65, crit: 75 },
    port_err_rate: { warn: 1, crit: 10 },
    port_flaps_1h: { warn: 3, crit: 10 }
  },
  by_kind: {
    server: { temp: { warn: 78, crit: 90 } },
    nas: { temp: { warn: 65, crit: 78 } }
  }
};

export const RUNTIME_SETTING_BOUNDS = {
  site_name_min_len: 1,
  site_name_max_len: 64,
  topology_ui_refresh_seconds: { min: 5, max: 300 },
  offline_retention_hours: { min: 0, max: 8760 },
  retention_days: { min: 1, max: 365 },
  db_cleanup_hour: { min: 0, max: 23 }
} as const;

const METRIC_BOUNDS = {
  cpu: { min: 0, max: 100 },
  mem: { min: 0, max: 100 },
  temp: { min: -20, max: 150 },
  hdd_temp: { min: -20, max: 120 },
  disk: { min: 0, max: 100 },
  fan: { min: 1, max: 30000 },
  wifi_rssi: { min: -120, max: 0 },
  printer_supply: { min: 0, max: 100 },
  optical_rx_dbm: { min: -50, max: 10 },
  sfp_temp_c: { min: -20, max: 120 },
  port_err_rate: { min: 0, max: 10_000 },
  port_flaps_1h: { min: 1, max: 1_000 }
} as const;

const ALL_METRICS: readonly MetricKey[] = [
  'cpu',
  'mem',
  'temp',
  'hdd_temp',
  'disk',
  'fan',
  'wifi_rssi',
  'printer_supply',
  'optical_rx_dbm',
  'sfp_temp_c',
  'port_err_rate',
  'port_flaps_1h'
];

const RUNTIME_KEYS: readonly RuntimeSettingKey[] = [
  'site_name',
  'topology_ui_refresh_seconds',
  'offline_retention_hours',
  'retention_days',
  'db_cleanup_hour'
];
const METRIC_KEY_SET: ReadonlySet<string> = new Set<MetricKey>(ALL_METRICS);
const RUNTIME_KEY_SET: ReadonlySet<string> = new Set<RuntimeSettingKey>(RUNTIME_KEYS);

const SERVER_NO_WIFI: readonly MetricKey[] = ['cpu', 'mem', 'temp', 'hdd_temp', 'disk', 'fan'];
const CLIENT_WIFI_METRICS: readonly MetricKey[] = ['cpu', 'mem', 'temp', 'disk', 'wifi_rssi'];
const IOT_WIFI_METRICS: readonly MetricKey[] = ['wifi_rssi'];

const LINK_QUALITY_METRICS: readonly MetricKey[] = [
  'optical_rx_dbm',
  'sfp_temp_c',
  'port_err_rate',
  'port_flaps_1h'
];

export const METRIC_APPLICABILITY_BY_KIND: Readonly<Record<DeviceKind, readonly MetricKey[]>> = {
  router: ['cpu', 'mem', 'temp', 'disk', 'fan', ...LINK_QUALITY_METRICS],
  switch: ['cpu', 'mem', 'temp', 'fan', ...LINK_QUALITY_METRICS],
  server: SERVER_NO_WIFI,
  nas: SERVER_NO_WIFI,
  vm: ['cpu', 'mem', 'temp', 'disk'],
  pc: ['cpu', 'mem', 'temp', 'hdd_temp', 'disk', 'fan', 'wifi_rssi'],
  laptop: CLIENT_WIFI_METRICS,
  phone: IOT_WIFI_METRICS,
  voip: ['cpu', 'mem', 'temp', 'disk'],
  tablet: IOT_WIFI_METRICS,
  tv: IOT_WIFI_METRICS,
  ac: IOT_WIFI_METRICS,
  light: IOT_WIFI_METRICS,
  plug: IOT_WIFI_METRICS,
  speaker: IOT_WIFI_METRICS,
  gamepad: IOT_WIFI_METRICS,
  iot: IOT_WIFI_METRICS,
  ups: ['temp', 'fan'],
  printer: ['temp', 'wifi_rssi', 'printer_supply'],
  camera: ['wifi_rssi'],
  nvr: ['mem', 'hdd_temp', 'disk', 'fan'],
  ap: ['cpu', 'mem', 'temp', 'fan', 'wifi_rssi'],
  hub: [],
  wan: [],
  generic: ALL_METRICS,
  hypervisor: SERVER_NO_WIFI,
  pbx: ['cpu', 'mem', 'temp', 'disk'],
  radio: ['cpu', 'mem', 'temp', 'wifi_rssi'],
  firewall: ['cpu', 'mem', 'temp', 'disk', 'fan', ...LINK_QUALITY_METRICS],
  access: IOT_WIFI_METRICS,
  bmc: ['cpu', 'mem', 'temp', 'fan'],
  ereader: IOT_WIFI_METRICS,
  container: ['cpu', 'mem', 'disk'],
  pos: CLIENT_WIFI_METRICS,
  scanner: IOT_WIFI_METRICS,
  solar: ['temp', 'wifi_rssi'],
  meter: ['temp', 'wifi_rssi'],
  intercom: IOT_WIFI_METRICS,
  alarm: IOT_WIFI_METRICS,
  lock: IOT_WIFI_METRICS,
  satellite: IOT_WIFI_METRICS,
  media: IOT_WIFI_METRICS,
  robot: IOT_WIFI_METRICS,
  thermostat: IOT_WIFI_METRICS,
  irrigation: IOT_WIFI_METRICS,
  ev: IOT_WIFI_METRICS,
  printer3d: IOT_WIFI_METRICS
};

export function resolveThresholdsForKind(
  kind: DeviceKind,
  config: ThresholdsConfig
): MetricThresholds {
  const ov = config.by_kind[kind];
  if (!ov) return config.global;
  return {
    cpu: ov.cpu ?? config.global.cpu,
    mem: ov.mem ?? config.global.mem,
    temp: ov.temp ?? config.global.temp,
    hdd_temp: ov.hdd_temp ?? config.global.hdd_temp,
    disk: ov.disk ?? config.global.disk,
    fan: ov.fan ?? config.global.fan,
    wifi_rssi: ov.wifi_rssi ?? config.global.wifi_rssi,
    printer_supply: ov.printer_supply ?? config.global.printer_supply,
    optical_rx_dbm: ov.optical_rx_dbm ?? config.global.optical_rx_dbm,
    sfp_temp_c: ov.sfp_temp_c ?? config.global.sfp_temp_c,
    port_err_rate: ov.port_err_rate ?? config.global.port_err_rate,
    port_flaps_1h: ov.port_flaps_1h ?? config.global.port_flaps_1h
  };
}

export type FanStatus = 'ok' | 'low_warn' | 'high_warn' | 'stopped' | 'high_crit';

export function evalFanStatus(rpm: number, fanThresholds: FanThresholds): FanStatus | null {
  if (!Number.isFinite(rpm) || rpm < 0) return null;
  if (rpm === 0) return 'stopped';
  if (rpm >= fanThresholds.high_crit) return 'high_crit';
  if (rpm < fanThresholds.low_warn) return 'low_warn';
  if (rpm >= fanThresholds.high_warn) return 'high_warn';
  return 'ok';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertFiniteInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  if (value < min || value > max) {
    throw new Error(`${label} must be between ${String(min)} and ${String(max)}`);
  }
  return value;
}

function assertIntegerInRange(value: unknown, min: number, max: number, label: string): number {
  const num = assertFiniteInRange(value, min, max, label);
  if (!Number.isInteger(num)) {
    throw new Error(`${label} must be an integer`);
  }
  return num;
}

function validateThresholdPair(
  raw: unknown,
  bounds: { readonly min: number; readonly max: number },
  label: string,
  direction: 'asc' | 'desc'
): ThresholdPair {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object with warn and crit`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'warn' && key !== 'crit') {
      throw new Error(`Unknown key '${key}' in ${label}`);
    }
  }
  const warn = assertFiniteInRange(raw.warn, bounds.min, bounds.max, `${label}.warn`);
  const crit = assertFiniteInRange(raw.crit, bounds.min, bounds.max, `${label}.crit`);
  if (direction === 'asc' && warn >= crit) {
    throw new Error(
      `${label}.warn (${String(warn)}) must be strictly less than crit (${String(crit)})`
    );
  }
  if (direction === 'desc' && warn <= crit) {
    throw new Error(
      `${label}.warn (${String(warn)}) must be strictly greater than crit (${String(crit)})`
    );
  }
  return { warn, crit };
}

function validatePair(
  raw: unknown,
  bounds: { readonly min: number; readonly max: number },
  label: string
): ThresholdPair {
  return validateThresholdPair(raw, bounds, label, 'asc');
}

function validateFanThresholds(raw: unknown, label: string): FanThresholds {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object with low_warn, high_warn, and high_crit`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'low_warn' && key !== 'high_warn' && key !== 'high_crit') {
      throw new Error(`Unknown key '${key}' in ${label}`);
    }
  }
  const { min, max } = METRIC_BOUNDS.fan;
  const lowWarn = assertIntegerInRange(raw.low_warn, min, max, `${label}.low_warn`);
  const highWarn = assertIntegerInRange(raw.high_warn, min, max, `${label}.high_warn`);
  const highCrit = assertIntegerInRange(raw.high_crit, min, max, `${label}.high_crit`);
  if (!(lowWarn < highWarn && highWarn < highCrit)) {
    throw new Error(`${label} must satisfy 0 < low_warn < high_warn < high_crit`);
  }
  return { low_warn: lowWarn, high_warn: highWarn, high_crit: highCrit };
}

function validateDescendingPair(
  raw: unknown,
  bounds: { readonly min: number; readonly max: number },
  label: string
): ThresholdPair {
  return validateThresholdPair(raw, bounds, label, 'desc');
}

function validateMetricValue<K extends MetricKey>(
  key: K,
  raw: unknown,
  label: string
): MetricThresholds[K] {
  if (key === 'fan') {
    return validateFanThresholds(raw, label) as MetricThresholds[K];
  }
  if (key === 'wifi_rssi') {
    return validateDescendingPair(raw, METRIC_BOUNDS.wifi_rssi, label) as MetricThresholds[K];
  }
  if (key === 'printer_supply') {
    return validateDescendingPair(raw, METRIC_BOUNDS.printer_supply, label) as MetricThresholds[K];
  }
  if (key === 'optical_rx_dbm') {
    return validateDescendingPair(raw, METRIC_BOUNDS.optical_rx_dbm, label) as MetricThresholds[K];
  }
  return validatePair(raw, METRIC_BOUNDS[key], label) as MetricThresholds[K];
}

function validateMetricMapPatch(
  raw: unknown,
  label: string,
  allowNull: boolean
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be a plain object`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!METRIC_KEY_SET.has(key)) {
      throw new Error(`Unknown metric key '${key}' in ${label}`);
    }
    if (allowNull && val === null) {
      out[key] = null;
      continue;
    }
    out[key] = validateMetricValue(key as MetricKey, val, `${label}.${key}`);
  }
  return out;
}

export function validateThresholdsConfig(raw: unknown): ThresholdsConfig {
  if (!isPlainObject(raw)) {
    throw new Error('thresholds config must be a plain object');
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'global' && key !== 'by_kind') {
      throw new Error(`Unknown key '${key}' in thresholds config`);
    }
  }
  if (!isPlainObject(raw.global)) {
    throw new Error('thresholds.global must be a plain object');
  }
  for (const key of Object.keys(raw.global)) {
    if (!METRIC_KEY_SET.has(key)) {
      throw new Error(`Unknown metric key '${key}' in thresholds.global`);
    }
  }
  const global: MetricThresholds = {
    cpu: validatePair(raw.global.cpu, METRIC_BOUNDS.cpu, 'thresholds.global.cpu'),
    mem: validatePair(raw.global.mem, METRIC_BOUNDS.mem, 'thresholds.global.mem'),
    temp: validatePair(raw.global.temp, METRIC_BOUNDS.temp, 'thresholds.global.temp'),
    hdd_temp: validatePair(
      raw.global.hdd_temp,
      METRIC_BOUNDS.hdd_temp,
      'thresholds.global.hdd_temp'
    ),
    disk: validatePair(raw.global.disk, METRIC_BOUNDS.disk, 'thresholds.global.disk'),
    fan: validateFanThresholds(raw.global.fan, 'thresholds.global.fan'),
    wifi_rssi: validateDescendingPair(
      raw.global.wifi_rssi,
      METRIC_BOUNDS.wifi_rssi,
      'thresholds.global.wifi_rssi'
    ),
    printer_supply: validateDescendingPair(
      raw.global.printer_supply,
      METRIC_BOUNDS.printer_supply,
      'thresholds.global.printer_supply'
    ),
    optical_rx_dbm: validateDescendingPair(
      raw.global.optical_rx_dbm,
      METRIC_BOUNDS.optical_rx_dbm,
      'thresholds.global.optical_rx_dbm'
    ),
    sfp_temp_c: validatePair(
      raw.global.sfp_temp_c,
      METRIC_BOUNDS.sfp_temp_c,
      'thresholds.global.sfp_temp_c'
    ),
    port_err_rate: validatePair(
      raw.global.port_err_rate,
      METRIC_BOUNDS.port_err_rate,
      'thresholds.global.port_err_rate'
    ),
    port_flaps_1h: validatePair(
      raw.global.port_flaps_1h,
      METRIC_BOUNDS.port_flaps_1h,
      'thresholds.global.port_flaps_1h'
    )
  };
  const byKind: Partial<Record<DeviceKind, Partial<MetricThresholds>>> = {};
  if (raw.by_kind !== undefined) {
    if (!isPlainObject(raw.by_kind)) {
      throw new Error('thresholds.by_kind must be a plain object');
    }
    for (const [kind, kindVal] of Object.entries(raw.by_kind)) {
      if (!isDeviceKind(kind)) {
        throw new Error(`Unknown device kind '${kind}' in thresholds.by_kind`);
      }
      byKind[kind] = validateMetricMapPatch(kindVal, `thresholds.by_kind.${kind}`, false);
    }
  }
  return { global, by_kind: byKind };
}

function validateSiteName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('runtime.site_name must be a string');
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < RUNTIME_SETTING_BOUNDS.site_name_min_len ||
    trimmed.length > RUNTIME_SETTING_BOUNDS.site_name_max_len
  ) {
    throw new Error(
      `runtime.site_name length must be between ${String(RUNTIME_SETTING_BOUNDS.site_name_min_len)} and ${String(RUNTIME_SETTING_BOUNDS.site_name_max_len)}`
    );
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error('runtime.site_name must not contain control characters');
    }
  }
  return trimmed;
}

function validateRuntimeValue(key: RuntimeSettingKey, val: unknown): string | number {
  if (key === 'site_name') return validateSiteName(val);
  const b = RUNTIME_SETTING_BOUNDS[key];
  return assertIntegerInRange(val, b.min, b.max, `runtime.${key}`);
}

export function validateRuntimeSettingsOverrides(raw: unknown): RuntimeSettingsOverrides {
  if (!isPlainObject(raw)) {
    throw new Error('runtime settings must be a plain object');
  }
  const out: Partial<Record<RuntimeSettingKey, string | number>> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!RUNTIME_KEY_SET.has(key)) {
      throw new Error(`Unknown key '${key}' in runtime settings`);
    }
    const rKey = key as RuntimeSettingKey;
    out[rKey] = validateRuntimeValue(rKey, val);
  }
  return out as RuntimeSettingsOverrides;
}

function validateThresholdsPatch(raw: unknown): NonNullable<SettingsUpdatePatch['thresholds']> {
  if (!isPlainObject(raw)) {
    throw new Error('thresholds patch must be a plain object');
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'global' && key !== 'by_kind') {
      throw new Error(`Unknown key '${key}' in thresholds patch`);
    }
  }
  const global =
    raw.global !== undefined
      ? validateMetricMapPatch(raw.global, 'thresholds.global', false)
      : undefined;
  let byKind: Partial<Record<DeviceKind, ThresholdsKindPatch | null>> | undefined;
  if (raw.by_kind !== undefined) {
    if (!isPlainObject(raw.by_kind)) {
      throw new Error('thresholds.by_kind patch must be a plain object');
    }
    byKind = {};
    for (const [kind, kindVal] of Object.entries(raw.by_kind)) {
      if (!isDeviceKind(kind)) {
        throw new Error(`Unknown device kind '${kind}' in thresholds.by_kind`);
      }
      byKind[kind] =
        kindVal === null
          ? null
          : validateMetricMapPatch(kindVal, `thresholds.by_kind.${kind}`, true);
    }
  }
  return {
    ...(global !== undefined ? { global } : {}),
    ...(byKind !== undefined ? { by_kind: byKind } : {})
  };
}

function validateRuntimePatch(raw: unknown): RuntimeSettingsPatch {
  if (!isPlainObject(raw)) {
    throw new Error('runtime patch must be a plain object');
  }
  const out: Partial<Record<RuntimeSettingKey, string | number | null>> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!RUNTIME_KEY_SET.has(key)) {
      throw new Error(`Unknown key '${key}' in runtime patch`);
    }
    const rKey = key as RuntimeSettingKey;
    out[rKey] = val === null ? null : validateRuntimeValue(rKey, val);
  }
  return out as RuntimeSettingsPatch;
}

export function validateSettingsUpdatePatch(raw: unknown): SettingsUpdatePatch {
  if (!isPlainObject(raw)) {
    throw new Error('Settings patch must be a plain JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'thresholds' && key !== 'runtime' && key !== 'name_order') {
      throw new Error(`Unknown top-level key '${key}' in settings patch`);
    }
  }
  const thresholdsPatch =
    raw.thresholds !== undefined ? validateThresholdsPatch(raw.thresholds) : undefined;
  const runtimePatch = raw.runtime !== undefined ? validateRuntimePatch(raw.runtime) : undefined;
  let nameOrderPatch: readonly NodeNameSource[] | undefined;
  if (raw.name_order !== undefined) {
    if (!isValidNodeNameOrder(raw.name_order)) {
      throw new Error("name_order must be a permutation of ['custom', 'router', 'host']");
    }
    nameOrderPatch = [...raw.name_order];
  }
  return {
    ...(thresholdsPatch !== undefined ? { thresholds: thresholdsPatch } : {}),
    ...(runtimePatch !== undefined ? { runtime: runtimePatch } : {}),
    ...(nameOrderPatch !== undefined ? { name_order: nameOrderPatch } : {})
  };
}

export function applyThresholdsPatch(
  base: ThresholdsConfig,
  patch: NonNullable<SettingsUpdatePatch['thresholds']>
): ThresholdsConfig {
  const nextGlobal: MetricThresholds = patch.global
    ? { ...base.global, ...patch.global }
    : base.global;
  const nextByKind: Partial<Record<DeviceKind, Partial<MetricThresholds>>> = { ...base.by_kind };
  if (patch.by_kind) {
    for (const [rawKind, kindPatch] of Object.entries(patch.by_kind)) {
      if (!isDeviceKind(rawKind)) continue;
      if (kindPatch === null) {
        delete nextByKind[rawKind];
        continue;
      }
      if (!kindPatch) continue;
      const merged: Partial<Record<MetricKey, MetricThresholds[MetricKey]>> = {
        ...nextByKind[rawKind]
      };
      for (const [metricKey, metricVal] of Object.entries(kindPatch)) {
        const mKey = metricKey as MetricKey;
        if (metricVal === null) {
          delete merged[mKey];
        } else if (metricVal !== undefined) {
          merged[mKey] = metricVal;
        }
      }
      if (Object.keys(merged).length === 0) {
        delete nextByKind[rawKind];
      } else {
        nextByKind[rawKind] = merged as Partial<MetricThresholds>;
      }
    }
  }
  return { global: nextGlobal, by_kind: nextByKind };
}
