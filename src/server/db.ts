/**
 * SQLite metrics, camera history, node overrides, OUI cache, and UI metadata store.
 * Uses native Node.js 26 `node:sqlite` (`Database` — no deprecated `*Sync` aliases).
 */
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

import type { AuthRole } from '../shared/auth.ts';
import { canonicalEndpointId } from '../shared/deviceIdentity.ts';
import { type DeviceKind, isDeviceKind } from '../shared/deviceKinds.ts';
import type {
  CreateDeviceProfileInput,
  DeviceProfile,
  DeviceProfileSummary,
  UpdateDeviceProfileInput
} from '../shared/deviceProfiles.ts';
import { DEFAULT_DEVICE_PROFILES_SEED } from '../shared/deviceProfiles.ts';
import { numOrNull } from '../shared/format.ts';
import {
  LOCATION_NAME_MAX_LEN,
  type LocationRecord,
  wouldCreateLocationCycle
} from '../shared/locations.ts';
import { normalizeMac } from '../shared/mac.ts';
import { isNodeNamePreference, type NodeNamePreference } from '../shared/nodeDisplayName.ts';
import { asText, hasControlChar } from '../shared/normalize.ts';
import { DEFAULT_THRESHOLDS } from '../shared/thresholds.ts';
import { type AlertMode, isAlertMode, type PrinterHrStatus } from '../shared/types.ts';
import { type NodeDeviceProtocol, SENSOR_DHCP_ALLOWLIST_META_KEY } from '../shared/vault.ts';
import {
  ACTIVITY_INTERVALS_DROP_TABLES_SQL,
  ACTIVITY_INTERVALS_SCHEMA_SQL,
  closeOpenActivityInterval,
  loadOpenActivityIntervals,
  pruneClosedActivityIntervals,
  queryActivityIntervals,
  recordActivityTransition
} from './activityIntervalDb.ts';
import {
  insertCredentialAuditLog,
  pruneCredentialAuditLogs,
  queryCredentialAuditLogs,
  VAULT_DROP_TABLES_SQL,
  VAULT_SCHEMA_SQL,
  type CredentialAuditFilter,
  type InsertCredentialAuditInput
} from './credentialVaultSchema.ts';
import {
  DEVICE_PROFILES_DROP_SQL,
  DEVICE_PROFILES_SCHEMA_SQL,
  createDeviceProfile as createDeviceProfileRow,
  deleteDeviceProfile as deleteDeviceProfileRow,
  getDeviceProfileById as getDeviceProfileRowById,
  listDeviceProfiles as listDeviceProfileRows,
  listDeviceProfilesWithCounts as listDeviceProfileRowsWithCounts,
  seedDefaultDeviceProfilesIfEmpty,
  setNodeDeviceProfile as setNodeDeviceProfileRow,
  updateDeviceProfile as updateDeviceProfileRow
} from './deviceProfilesDb.ts';
import { ERROR_LOGS_DROP_TABLES_SQL, ERROR_LOGS_SCHEMA_SQL } from './errorLogDb.ts';
import {
  type DbHistoryPayload,
  queryHistory,
  RAW_RETENTION_DAYS,
  SECONDS_PER_DAY,
  SECONDS_PER_HOUR
} from './historyQueries.ts';
import {
  clearSecurityAnomalyLogs,
  type InsertSecurityAnomalyLogInput,
  insertSecurityAnomalyLog,
  type QuerySecurityAnomalyLogsFilter,
  querySecurityAnomalyLogs,
  SECURITY_ANOMALY_LOGS_DROP_TABLES_SQL,
  SECURITY_ANOMALY_LOGS_SCHEMA_SQL
} from './securityAnomalyLogDb.ts';
import {
  mergeTelegramNodeIdentityInTx,
  TELEGRAM_DROP_TABLES_SQL,
  TELEGRAM_SCHEMA_SQL
} from './telegramDb.ts';
import {
  clearTelegramSendLogs,
  type InsertTelegramSendLogInput,
  insertTelegramSendLog,
  type QueryTelegramSendLogsFilter,
  queryTelegramSendLogs,
  TELEGRAM_SEND_LOGS_DROP_TABLES_SQL,
  TELEGRAM_SEND_LOGS_SCHEMA_SQL
} from './telegramSendLogDb.ts';
import {
  TOPOLOGY_MOVE_LOGS_DROP_TABLES_SQL,
  TOPOLOGY_MOVE_LOGS_SCHEMA_SQL
} from './topologyMoveLogDb.ts';
import { runInImmediateTx, USERS_DROP_TABLES_SQL, USERS_SCHEMA_SQL } from './usersDb.ts';

export { runInImmediateTx };
export type { DbHistoryPayload };

const BUSY_TIMEOUT_MS = 5000;
const DEFAULT_CLEANUP_CHUNK_SIZE = 5_000;
const SCHEMA_V6 = 6;
const SCHEMA_V7 = 7;
const SCHEMA_V8 = 8;
const SCHEMA_V9 = 9;
const SCHEMA_V10 = 10;
const SCHEMA_V11 = 11;
const SCHEMA_V12 = 12;
const SCHEMA_V13 = 13;
const SCHEMA_V14 = 14;
const SCHEMA_V15 = 15;
const SCHEMA_V16 = 16;
const SCHEMA_V17 = 17;
const SCHEMA_V18 = 18;
const SCHEMA_V19 = 19;
const SCHEMA_V20 = 20;
const SCHEMA_V21 = 21;
const SCHEMA_V22 = 22;
const SCHEMA_V23 = 23;
const SCHEMA_V24 = 24;
const SCHEMA_V25 = 25;
const SCHEMA_V26 = 26;
const SCHEMA_V27 = 27;
const SCHEMA_V28 = 28;
const SCHEMA_V29 = 29;
export const SCHEMA_VERSION = 30;

const LEGACY_DEVICE_PROFILE_MERGES: ReadonlyArray<readonly [string, string]> = [
  ['614d72d8-8fd3-4b9b-87c3-6de5e3ec19ad', 'smart_ac'],
  ['4fa67f3f-492c-4d49-b538-bcd5985d5f3e', 'smart_light'],
  ['74d1dd13-a8c1-43bf-9141-8450b8028aed', 'mobile_phone'],
  ['5b3280fb-bde9-4cb0-80d2-d37727d4cb4b', 'laptop_passive'],
  ['79f91baa-db66-48ac-97d5-3c8de57462f9', 'smart_tv'],
  ['e10e2d62-b859-4e56-944e-dc5dca8bf1b4', 'tablet_device'],
  ['linux_node_exporter', 'server_linux_exporter']
];

const ICON_KIND_TO_PROFILE_ID: Readonly<Record<DeviceKind, string | null>> = {
  router: 'mikrotik_router',
  switch: 'managed_switch_v2c',
  server: 'server_linux_exporter',
  nas: 'nas_snmp_v2c',
  vm: 'vm_passive',
  pc: 'pc_workstation',
  laptop: 'laptop_passive',
  phone: 'mobile_phone',
  voip: 'voip_phone',
  tablet: 'tablet_device',
  tv: 'smart_tv',
  ac: 'smart_ac',
  light: 'smart_light',
  plug: 'smart_plug',
  speaker: 'smart_speaker',
  gamepad: 'game_console',
  iot: 'generic_iot',
  ups: 'ups_snmp_v2c',
  printer: 'printer_snmp_v2c',
  camera: 'ip_camera',
  nvr: 'hikvision_nvr',
  ap: 'tplink_easymesh_controller',
  hub: null,
  wan: null,
  generic: null,
  hypervisor: 'server_hypervisor_v2c',
  pbx: 'pbx_snmp_v3',
  radio: 'radio_snmp_v2c',
  firewall: 'firewall_snmp_v3',
  access: 'access_control',
  bmc: 'bmc_snmp_v2c',
  ereader: 'ereader_device',
  container: 'container_passive',
  pos: 'pos_terminal',
  scanner: 'barcode_scanner',
  solar: 'solar_inverter',
  meter: 'telemetry_meter',
  intercom: 'ip_intercom',
  alarm: 'alarm_panel',
  lock: 'smart_lock',
  satellite: 'satellite_link',
  media: 'media_player',
  robot: 'smart_robot',
  thermostat: 'smart_thermostat',
  irrigation: 'smart_irrigation',
  ev: 'ev_charger',
  printer3d: 'printer_3d'
};

export type LocationMutationErrorCode = 'conflict' | 'not_found' | 'invalid';

export class LocationMutationError extends Error {
  public readonly code: LocationMutationErrorCode;

  public constructor(code: LocationMutationErrorCode, message: string) {
    super(message);
    this.name = 'LocationMutationError';
    this.code = code;
  }
}

export interface DeleteLocationResult {
  readonly reparented_children: number;
  readonly cleared_nodes: number;
}

const LOCATIONS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  parent_id INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_locations_parent ON locations(parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_locations_sibling_name
  ON locations(COALESCE(parent_id, 0), LOWER(name));
`;

function normalizeLocationName(raw: string): string {
  if (hasControlChar(raw)) {
    throw new LocationMutationError(
      'invalid',
      'Invalid location name: control characters are not allowed'
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new LocationMutationError('invalid', 'Location name must not be empty');
  }
  if (trimmed.length > LOCATION_NAME_MAX_LEN) {
    throw new LocationMutationError(
      'invalid',
      `Location name exceeds maximum length (${String(LOCATION_NAME_MAX_LEN)})`
    );
  }
  return trimmed;
}

function intOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

export interface PrinterSampleRow {
  readonly device: string;
  readonly ts: number;
  readonly hr_status: PrinterHrStatus;
  readonly total_pages: number | null;
  readonly color_pages: number | null;
  readonly bw_pages: number | null;
  readonly scan_count: number | null;
  readonly supplies_json: string;
  readonly error_flags_json: string;
  readonly alert_count: number;
}
export const MAX_AUTO_ANCHOR_AGE_SEC = 7 * SECONDS_PER_DAY;

export interface DbAuthSession {
  readonly token_hash: string;
  readonly username: string;
  readonly role: AuthRole;
  readonly cred_fingerprint: string;
  readonly created_at: number;
  readonly expires_at: number;
}

export interface DbPortAnchor {
  readonly mac: string;
  readonly switch_id: string;
  readonly if_index: number;
  readonly port_label: string | null;
  readonly last_fdb_ts: number;
  readonly last_speed_mbps: number | null;
  readonly updated_at: number;
}

export type IdentityType = 'mac' | 'serial';
export type IdentitySource = 'auto' | 'manual';

export interface DbNodeIdentity {
  readonly id_type: IdentityType;
  readonly id_value: string;
  readonly node_id: string;
  readonly source: IdentitySource;
  readonly updated_at: number;
}

const DROP_ALL_TABLES_SQL = `
DROP TABLE IF EXISTS router_samples;
DROP TABLE IF EXISTS interface_samples;
DROP TABLE IF EXISTS router_samples_hourly;
DROP TABLE IF EXISTS device_samples_hourly;
DROP TABLE IF EXISTS interface_samples_hourly;
DROP TABLE IF EXISTS printer_samples;
DROP TABLE IF EXISTS nvr_camera_state;
DROP TABLE IF EXISTS device_samples;
DROP TABLE IF EXISTS node_overrides;
${DEVICE_PROFILES_DROP_SQL}
DROP TABLE IF EXISTS locations;
DROP TABLE IF EXISTS node_identities;
DROP TABLE IF EXISTS port_anchors;
DROP TABLE IF EXISTS auth_sessions;
DROP TABLE IF EXISTS oui_cache;
DROP TABLE IF EXISTS meta;
DROP TABLE IF EXISTS offline_nodes;
${TELEGRAM_DROP_TABLES_SQL}
${USERS_DROP_TABLES_SQL}
${ERROR_LOGS_DROP_TABLES_SQL}
${TOPOLOGY_MOVE_LOGS_DROP_TABLES_SQL}
${SECURITY_ANOMALY_LOGS_DROP_TABLES_SQL}
${ACTIVITY_INTERVALS_DROP_TABLES_SQL}
${TELEGRAM_SEND_LOGS_DROP_TABLES_SQL}
${VAULT_DROP_TABLES_SQL}
`;

const LEGACY_ENDPOINT_PREFIXES = ['host:', 'arp:', 'wifi:'] as const;

function legacyPrefixRank(nodeId: string): number {
  if (nodeId.startsWith('dev:')) return 0;
  if (nodeId.startsWith('host:')) return 1;
  if (nodeId.startsWith('arp:')) return 2;
  if (nodeId.startsWith('wifi:')) return 3;
  return 4;
}

function canonicalizeLegacyEndpointId(nodeId: string): string | null {
  for (const prefix of LEGACY_ENDPOINT_PREFIXES) {
    if (nodeId.startsWith(prefix)) {
      const mac = normalizeMac(nodeId.slice(prefix.length));
      return mac ? `dev:${mac}` : null;
    }
  }
  return null;
}

function alertModeRank(mode: AlertMode): number {
  if (mode === 'critical') return 2;
  if (mode === 'ignored') return 1;
  return 0;
}

function pickFirstNonEmpty(
  rows: ReadonlyArray<Record<string, unknown>>,
  col: string
): string | null {
  for (const r of rows) {
    const raw = r[col];
    if (typeof raw === 'string' && raw.trim() !== '') return raw;
  }
  return null;
}

function compareLegacyRowRecency(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  tsField: 'updated_at' | 'last_online_ts'
): number {
  const ta = Number(a[tsField] ?? 0);
  const tb = Number(b[tsField] ?? 0);
  if (tb !== ta) return tb - ta;
  return legacyPrefixRank(asText(a.node_id)) - legacyPrefixRank(asText(b.node_id));
}

function canWriteNullableOverride(db: Database, nodeId: string, allNull: boolean): boolean {
  if (!allNull) return true;
  const existing = db.prepare('SELECT 1 FROM node_overrides WHERE node_id = ?').get(nodeId) as
    | Record<string, unknown>
    | undefined;
  return existing !== undefined;
}

function pickFirstExplicitNameSource(
  sorted: ReadonlyArray<Record<string, unknown>>
): NodeNamePreference {
  for (const r of sorted) {
    if (r.name_source === null || r.name_source === undefined) continue;
    const src = parseNameSource(r.name_source);
    if (src !== 'auto') return src;
  }
  return 'auto';
}

function mergeOverrideRows(rows: ReadonlyArray<Record<string, unknown>>): {
  display_name: string | null;
  name_source: NodeNamePreference;
  node_kind: string | null;
  icon_kind: string | null;
  hypervisor_name: string | null;
  notes: string | null;
  location_id: number | null;
  device_profile_id: string | null;
  approved_host_description: string | null;
  saved: 0 | 1;
  alert_mode: AlertMode;
  detect_intruders: 0 | 1;
  wol_enabled: 0 | 1;
  ignore_label_drift: 0 | 1;
  updated_at: number;
} {
  const sorted = [...rows].sort((a, b) => compareLegacyRowRecency(a, b, 'updated_at'));
  let saved: 0 | 1 = 0;
  let detectIntruders: 0 | 1 = 0;
  let wolEnabled: 0 | 1 = 0;
  let ignoreLabelDrift: 0 | 1 = 0;
  let bestMode: AlertMode = 'normal';
  let maxUpdated = 0;
  let locationId: number | null = null;
  let deviceProfileId: string | null = null;
  let approvedHostDescription: string | null = null;
  for (const r of sorted) {
    locationId ??= intOrNull(r.location_id);
    deviceProfileId ??= strOrNull(r.device_profile_id);
    approvedHostDescription ??= strOrNull(r.approved_host_description);
    if (Number(r.saved ?? 0) === 1) saved = 1;
    if (Number(r.detect_intruders ?? 0) === 1) detectIntruders = 1;
    if (Number(r.wol_enabled ?? 0) === 1) wolEnabled = 1;
    if (Number(r.ignore_label_drift ?? 0) === 1) ignoreLabelDrift = 1;
    const mode = parseAlertMode(r.alert_mode);
    if (alertModeRank(mode) > alertModeRank(bestMode)) bestMode = mode;
    maxUpdated = Math.max(maxUpdated, Number(r.updated_at ?? 0));
  }
  if (saved === 0) {
    detectIntruders = 0;
    if (bestMode === 'ignored') bestMode = 'normal';
  }
  return {
    display_name: pickFirstNonEmpty(sorted, 'display_name'),
    name_source: pickFirstExplicitNameSource(sorted),
    node_kind: pickFirstNonEmpty(sorted, 'node_kind'),
    icon_kind: pickFirstNonEmpty(sorted, 'icon_kind'),
    hypervisor_name: pickFirstNonEmpty(sorted, 'hypervisor_name'),
    notes: pickFirstNonEmpty(sorted, 'notes'),
    location_id: locationId,
    device_profile_id: deviceProfileId,
    approved_host_description: approvedHostDescription,
    saved,
    alert_mode: bestMode,
    detect_intruders: detectIntruders,
    wol_enabled: wolEnabled,
    ignore_label_drift: ignoreLabelDrift,
    updated_at: maxUpdated
  };
}

function parseAlertMode(raw: unknown): AlertMode {
  if (isAlertMode(raw)) return raw;
  throw new Error(`Invalid alert_mode in node_overrides: ${String(raw)}`);
}

function parseNameSource(raw: unknown): NodeNamePreference {
  if (isNodeNamePreference(raw)) return raw;
  throw new Error(`Invalid name_source in node_overrides: ${JSON.stringify(raw)}`);
}

export type InterfaceSampleRow = readonly [
  ts: number,
  device: string,
  ifName: string,
  status: string,
  speedMbps: number | null,
  rxMbps: number | null,
  txMbps: number | null,
  inErrRate?: number | null,
  outErrRate?: number | null,
  rxDbm?: number | null,
  txDbm?: number | null,
  sfpTempC?: number | null
];

export interface CameraStateInput {
  readonly id: string | number;
  readonly name?: string | null;
  readonly online?: boolean;
}

export interface CameraHistoryEntry {
  readonly name: string | null;
  readonly ever_online: boolean;
  readonly last_online_ts: number | null;
}

export interface DbOfflineNode {
  readonly node_id: string;
  readonly name: string;
  readonly node_type: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly vendor: string | null;
  readonly parent_id: string | null;
  readonly parent_label: string | null;
  readonly last_band: string | null;
  readonly last_online_ts: number;
  readonly offline_since_ts: number;
}

export interface DbNodeOverride {
  readonly node_id: string;
  readonly display_name: string | null;
  readonly name_source?: NodeNamePreference;
  readonly node_kind: string | null;
  readonly icon_kind: DeviceKind | null;
  readonly hypervisor_name: string | null;
  readonly notes: string | null;
  readonly location_id: number | null;
  readonly device_profile_id?: string | null;
  readonly approved_host_description?: string | null;
  readonly saved: boolean;
  readonly alert_mode: AlertMode;
  readonly detect_intruders: boolean;
  readonly wol_enabled: boolean;
  readonly ignore_label_drift: boolean;
  readonly updated_at: number;
}

const MAX_NODE_ID_LEN = 256;
const MAX_NODE_TEXT_RAW_LEN = 256;
const MAX_NODE_TEXT_LEN = 128;

export function normalizeNodeText(value: string | null): string | null {
  if (value === null) return null;
  if (hasControlChar(value)) {
    throw new Error('Invalid node text: control characters are not allowed');
  }
  if (value.length > MAX_NODE_TEXT_RAW_LEN) {
    throw new Error('Invalid node text: exceeds maximum length');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_NODE_TEXT_LEN) {
    throw new Error(`Invalid node text: maximum ${String(MAX_NODE_TEXT_LEN)} characters`);
  }
  return trimmed;
}

export function assertValidNodeId(nodeId: string): string {
  const trimmed = nodeId.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NODE_ID_LEN || hasControlChar(trimmed)) {
    throw new Error('Invalid node_id');
  }
  return trimmed;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS router_samples (
  ts INTEGER PRIMARY KEY,
  cpu_pct REAL,
  mem_used_pct REAL,
  uptime_sec INTEGER,
  temp_c REAL
);
CREATE TABLE IF NOT EXISTS interface_samples (
  ts INTEGER NOT NULL,
  device TEXT NOT NULL,
  if_name TEXT NOT NULL,
  status TEXT NOT NULL,
  speed_mbps REAL,
  rx_mbps REAL,
  tx_mbps REAL,
  in_err_rate REAL,
  out_err_rate REAL,
  rx_dbm REAL,
  tx_dbm REAL,
  sfp_temp_c REAL,
  PRIMARY KEY (device, if_name, ts)
);
CREATE INDEX IF NOT EXISTS idx_if_ts ON interface_samples(ts);
CREATE INDEX IF NOT EXISTS idx_if_dev_ts ON interface_samples(device, ts);
CREATE TABLE IF NOT EXISTS nvr_camera_state (
  camera_id TEXT PRIMARY KEY,
  name TEXT,
  ever_online INTEGER NOT NULL DEFAULT 0,
  last_online_ts INTEGER
);
CREATE TABLE IF NOT EXISTS device_samples (
  ts INTEGER NOT NULL,
  device TEXT NOT NULL,
  cpu_pct REAL,
  mem_used_pct REAL,
  uptime_sec INTEGER,
  temp_c REAL,
  PRIMARY KEY (device, ts)
);
CREATE INDEX IF NOT EXISTS idx_dev_ts ON device_samples(ts);
${LOCATIONS_SCHEMA_SQL}
${DEVICE_PROFILES_SCHEMA_SQL}
CREATE TABLE IF NOT EXISTS node_overrides (
  node_id TEXT PRIMARY KEY,
  display_name TEXT,
  name_source TEXT NOT NULL DEFAULT 'auto' CHECK (name_source IN ('auto', 'custom', 'router', 'host')),
  node_kind TEXT,
  icon_kind TEXT,
  hypervisor_name TEXT,
  notes TEXT,
  location_id INTEGER,
  device_profile_id TEXT REFERENCES device_profiles(id) ON DELETE SET NULL,
  approved_host_description TEXT,
  saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
  alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored')),
  detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1)),
  wol_enabled INTEGER NOT NULL DEFAULT 0 CHECK (wol_enabled IN (0, 1)),
  ignore_label_drift INTEGER NOT NULL DEFAULT 0 CHECK (ignore_label_drift IN (0, 1)),
  updated_at INTEGER NOT NULL,
  CHECK (NOT (alert_mode = 'ignored' AND saved = 0)),
  CHECK (NOT (detect_intruders = 1 AND saved = 0))
);
CREATE TABLE IF NOT EXISTS node_identities (
  id_type TEXT NOT NULL CHECK (id_type IN ('mac', 'serial')),
  id_value TEXT NOT NULL,
  node_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('auto', 'manual')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (id_type, id_value)
);
CREATE INDEX IF NOT EXISTS idx_node_identities_node ON node_identities(node_id);
CREATE TABLE IF NOT EXISTS port_anchors (
  mac TEXT PRIMARY KEY,
  switch_id TEXT NOT NULL,
  if_index INTEGER NOT NULL,
  port_label TEXT,
  last_fdb_ts INTEGER NOT NULL,
  last_speed_mbps REAL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_port_anchors_port ON port_anchors(switch_id, if_index);
CREATE TABLE IF NOT EXISTS oui_cache (
  prefix TEXT PRIMARY KEY,
  vendor TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS offline_nodes (
  node_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  node_type TEXT NOT NULL,
  ip TEXT,
  mac TEXT,
  vendor TEXT,
  parent_id TEXT,
  parent_label TEXT,
  last_band TEXT,
  last_online_ts INTEGER NOT NULL,
  offline_since_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
  cred_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_username_lower ON auth_sessions(LOWER(username));
CREATE TABLE IF NOT EXISTS router_samples_hourly (
  ts_hour INTEGER PRIMARY KEY,
  cpu_pct_avg REAL,
  cpu_pct_max REAL,
  mem_used_pct_avg REAL,
  temp_c_avg REAL,
  temp_c_max REAL
);
CREATE TABLE IF NOT EXISTS device_samples_hourly (
  ts_hour INTEGER NOT NULL,
  device TEXT NOT NULL,
  cpu_pct_avg REAL,
  cpu_pct_max REAL,
  mem_used_pct_avg REAL,
  temp_c_avg REAL,
  temp_c_max REAL,
  PRIMARY KEY (device, ts_hour)
);
CREATE INDEX IF NOT EXISTS idx_dev_hourly_ts ON device_samples_hourly(ts_hour);
CREATE TABLE IF NOT EXISTS interface_samples_hourly (
  ts_hour INTEGER NOT NULL,
  device TEXT NOT NULL,
  if_name TEXT NOT NULL,
  rx_mbps_avg REAL,
  rx_mbps_max REAL,
  tx_mbps_avg REAL,
  tx_mbps_max REAL,
  in_err_rate_avg REAL,
  out_err_rate_avg REAL,
  rx_dbm_avg REAL,
  tx_dbm_avg REAL,
  sfp_temp_c_avg REAL,
  PRIMARY KEY (device, if_name, ts_hour)
);
CREATE INDEX IF NOT EXISTS idx_if_hourly_ts ON interface_samples_hourly(ts_hour);
CREATE TABLE IF NOT EXISTS printer_samples (
  device TEXT NOT NULL,
  ts INTEGER NOT NULL,
  hr_status TEXT,
  total_pages INTEGER,
  color_pages INTEGER,
  bw_pages INTEGER,
  scan_count INTEGER,
  supplies_json TEXT,
  error_flags_json TEXT,
  alert_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device, ts)
);
CREATE INDEX IF NOT EXISTS idx_printer_ts ON printer_samples(ts);
${TELEGRAM_SCHEMA_SQL}
${USERS_SCHEMA_SQL}
${ERROR_LOGS_SCHEMA_SQL}
${TOPOLOGY_MOVE_LOGS_SCHEMA_SQL}
${SECURITY_ANOMALY_LOGS_SCHEMA_SQL}
${ACTIVITY_INTERVALS_SCHEMA_SQL}
${TELEGRAM_SEND_LOGS_SCHEMA_SQL}
${VAULT_SCHEMA_SQL}
`;

function mapNodeOverrideRow(r: Record<string, unknown>): DbNodeOverride {
  if (typeof r.node_id !== 'string' || r.node_id.trim().length === 0) {
    throw new Error('node_overrides row is missing node_id');
  }
  return {
    node_id: r.node_id,
    display_name: strOrNull(r.display_name),
    name_source: parseNameSource(r.name_source),
    node_kind: strOrNull(r.node_kind),
    icon_kind: isDeviceKind(r.icon_kind) ? r.icon_kind : null,
    hypervisor_name: strOrNull(r.hypervisor_name),
    notes: strOrNull(r.notes),
    location_id: intOrNull(r.location_id),
    device_profile_id: strOrNull(r.device_profile_id),
    approved_host_description: strOrNull(r.approved_host_description),
    saved: Boolean(r.saved),
    alert_mode: parseAlertMode(r.alert_mode),
    detect_intruders: Boolean(r.detect_intruders),
    wol_enabled: Boolean(r.wol_enabled),
    ignore_label_drift: Boolean(r.ignore_label_drift),
    updated_at: Number(r.updated_at ?? 0)
  };
}

const NODE_OVERRIDE_SELECT = `SELECT node_id, display_name, name_source, node_kind, icon_kind, hypervisor_name, notes, location_id, device_profile_id, approved_host_description, saved, alert_mode, detect_intruders, wol_enabled, ignore_label_drift, updated_at
  FROM node_overrides`;

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export class MetricsDB {
  public readonly dbPath: string;
  public readonly retentionDays: number;
  private conn: Database | null = null;
  private stmtWriteRouter: ReturnType<Database['prepare']> | null = null;
  private stmtWriteIf: ReturnType<Database['prepare']> | null = null;
  private stmtWriteDevice: ReturnType<Database['prepare']> | null = null;
  private stmtWritePrinter: ReturnType<Database['prepare']> | null = null;

  public constructor(dbPath: string, retentionDays: number) {
    this.dbPath = dbPath;
    this.retentionDays = retentionDays;
  }

  public open(): void {
    const dir = dirname(this.dbPath);
    if (dir && dir !== '.') {
      mkdirSync(dir, { recursive: true });
    }
    const tmpDir = process.env.SQLITE_TMPDIR?.trim();
    if (tmpDir) {
      mkdirSync(tmpDir, { recursive: true });
      chmodSync(tmpDir, 0o700);
    }
    const db = new Database(this.dbPath, { timeout: BUSY_TIMEOUT_MS });
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec(`PRAGMA busy_timeout=${String(BUSY_TIMEOUT_MS)};`);
    db.exec('PRAGMA synchronous=NORMAL;');
    this.initializeOrResetSchema(db);
    this.conn = db;
  }

  private initializeOrResetSchema(db: Database): void {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name?: string }>;
    const hasExistingTables = tables.length > 0;
    const hasMeta = tables.some((t) => t.name === 'meta');
    let storedVersion: number | null = null;
    if (hasMeta) {
      const row = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as
        | { value?: unknown }
        | undefined;
      if (row?.value !== undefined && row.value !== null) {
        const parsed = Number.parseInt(asText(row.value), 10);
        storedVersion = Number.isFinite(parsed) ? parsed : null;
      }
    }
    if (storedVersion !== null && storedVersion > SCHEMA_VERSION) {
      db.close();
      throw new Error(
        `Unsupported database schema_version=${String(storedVersion)} (max supported: ${String(SCHEMA_VERSION)}). Refusing to downgrade or reset.`
      );
    }
    const applySchema = (): void => {
      db.exec(SCHEMA_SQL);
      seedDefaultDeviceProfilesIfEmpty(db);
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(String(SCHEMA_VERSION));
    };
    if (
      hasExistingTables &&
      (storedVersion === 2 ||
        storedVersion === 3 ||
        storedVersion === 4 ||
        storedVersion === 5 ||
        storedVersion === SCHEMA_V6 ||
        storedVersion === SCHEMA_V7 ||
        storedVersion === SCHEMA_V8 ||
        storedVersion === SCHEMA_V9 ||
        storedVersion === SCHEMA_V10 ||
        storedVersion === SCHEMA_V11 ||
        storedVersion === SCHEMA_V12 ||
        storedVersion === SCHEMA_V13 ||
        storedVersion === SCHEMA_V14 ||
        storedVersion === SCHEMA_V15 ||
        storedVersion === SCHEMA_V16 ||
        storedVersion === SCHEMA_V17 ||
        storedVersion === SCHEMA_V18 ||
        storedVersion === SCHEMA_V19 ||
        storedVersion === SCHEMA_V20 ||
        storedVersion === SCHEMA_V21 ||
        storedVersion === SCHEMA_V22 ||
        storedVersion === SCHEMA_V23 ||
        storedVersion === SCHEMA_V24 ||
        storedVersion === SCHEMA_V25 ||
        storedVersion === SCHEMA_V26 ||
        storedVersion === SCHEMA_V27 ||
        storedVersion === SCHEMA_V28 ||
        storedVersion === SCHEMA_V29)
    ) {
      this.runAdditiveMigration(db, tables, storedVersion, applySchema);
      return;
    }
    if (hasExistingTables && (storedVersion === null || storedVersion < 2)) {
      console.warn(
        `[db] Older schema detected (version=${storedVersion === null ? 'legacy/unknown' : String(storedVersion)} < ${String(SCHEMA_VERSION)}); dropping and recreating all tables.`
      );
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(DROP_ALL_TABLES_SQL);
        applySchema();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return;
    }
    applySchema();
  }

  private runAdditiveMigration(
    db: Database,
    tables: ReadonlyArray<{ name?: string }>,
    storedVersion:
      | 2
      | 3
      | 4
      | 5
      | 6
      | 7
      | 8
      | 9
      | 10
      | 11
      | 12
      | 13
      | 14
      | 15
      | 16
      | 17
      | 18
      | 19
      | 20
      | 21
      | 22
      | 23
      | 24
      | 25
      | 26
      | 27
      | 28
      | 29,
    applySchema: () => void
  ): void {
    const hasOfflineNodes = tables.some((t) => t.name === 'offline_nodes');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (storedVersion === 2 && hasOfflineNodes) {
        const cols = db.prepare('PRAGMA table_info(offline_nodes)').all() as Array<{
          name?: string;
        }>;
        if (!cols.some((c) => c.name === 'last_band')) {
          db.exec('ALTER TABLE offline_nodes ADD COLUMN last_band TEXT;');
        }
      }
      if (storedVersion < SCHEMA_V23) {
        this.migrateV22ToV23(db);
      }
      applySchema();
      if (storedVersion === 2 || storedVersion === 3) {
        this.migrateV3ToV4(db, tables);
      }
      const steps: ReadonlyArray<readonly [number, () => void]> = [
        [5, () => this.migrateV4ToV5(db, tables)],
        [SCHEMA_V7, () => this.migrateV6ToV7(db)],
        [SCHEMA_V8, () => this.migrateV7ToV8(db)],
        [SCHEMA_V9, () => this.migrateV8ToV9(db)],
        [SCHEMA_V10, () => this.migrateV9ToV10(db)],
        [SCHEMA_V11, () => this.migrateV10ToV11(db)],
        [SCHEMA_V12, () => this.migrateV11ToV12(db)],
        [SCHEMA_V13, () => this.migrateV12ToV13(db)],
        [SCHEMA_V14, () => this.migrateV13ToV14(db)],
        [SCHEMA_V15, () => this.migrateV14ToV15(db)],
        [SCHEMA_V16, () => this.migrateV15ToV16(db)],
        [SCHEMA_V17, () => this.migrateV16ToV17(db)],
        [SCHEMA_V18, () => this.migrateV17ToV18(db)],
        [SCHEMA_V19, () => this.migrateV18ToV19(db)],
        [SCHEMA_V20, () => this.migrateV19ToV20(db)],
        [SCHEMA_V21, () => this.migrateV20ToV21(db)],
        [SCHEMA_V22, () => this.migrateV21ToV22(db)],
        [SCHEMA_V24, () => this.migrateV23ToV24(db)],
        [SCHEMA_V25, () => this.migrateV24ToV25(db)],
        [SCHEMA_V26, () => this.migrateV25ToV26(db)],
        [SCHEMA_V27, () => this.migrateV26ToV27(db)],
        [SCHEMA_V28, () => this.migrateV27ToV28(db)],
        [SCHEMA_V29, () => this.migrateV28ToV29(db)],
        [SCHEMA_VERSION, () => this.migrateV29ToV30(db)]
      ];
      for (const [targetVersion, runStep] of steps) {
        if (storedVersion < targetVersion) runStep();
      }
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(String(SCHEMA_VERSION));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      db.close();
      this.conn = null;
      throw err;
    }
  }

  private migrateV21ToV22(db: Database): void {
    db.exec(VAULT_SCHEMA_SQL);
  }

  private migrateV22ToV23(db: Database): void {
    const cols = db.prepare('PRAGMA table_info(credential_vault)').all() as Array<{
      name?: string;
    }>;
    const hasLegacyScope = cols.some((c) => c.name === 'scope');
    if (hasLegacyScope) {
      // Extract non-secret sensor_dhcp_allowlist into meta before renaming legacy table.
      const dhcpRow = db
        .prepare(`SELECT meta_json FROM credential_vault WHERE scope = 'sensor_dhcp_allowlist'`)
        .get() as { meta_json?: string } | undefined;
      if (dhcpRow?.meta_json) {
        try {
          const parsed: unknown = JSON.parse(dhcpRow.meta_json);
          if (
            parsed &&
            typeof parsed === 'object' &&
            'allowed_dhcp_servers' in parsed &&
            Array.isArray(parsed.allowed_dhcp_servers)
          ) {
            const list = parsed.allowed_dhcp_servers.filter(
              (v): v is string => typeof v === 'string' && v.trim().length > 0
            );
            db.prepare(
              `INSERT INTO meta (key, value) VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            ).run(SENSOR_DHCP_ALLOWLIST_META_KEY, JSON.stringify(list));
          }
        } catch (err) {
          throw new Error(
            'Corrupt meta_json in legacy credential_vault sensor_dhcp_allowlist row during v22->v23 migration',
            { cause: err }
          );
        }
      }
      db.exec('ALTER TABLE credential_vault RENAME TO credential_vault_v22_legacy;');
    }
    db.exec(VAULT_SCHEMA_SQL);
  }

  private migrateV23ToV24(db: Database): void {
    db.exec(DEVICE_PROFILES_SCHEMA_SQL);
    const cols = db.prepare('PRAGMA table_info(node_overrides)').all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === 'device_profile_id')) {
      db.exec(
        'ALTER TABLE node_overrides ADD COLUMN device_profile_id TEXT REFERENCES device_profiles(id) ON DELETE SET NULL;'
      );
    }
    seedDefaultDeviceProfilesIfEmpty(db);
  }

  public listDeviceProfiles(): DeviceProfile[] {
    return listDeviceProfileRows(this.requireConn());
  }

  public listDeviceProfilesWithCounts(): DeviceProfileSummary[] {
    return listDeviceProfileRowsWithCounts(this.requireConn());
  }

  public getDeviceProfileById(id: string): DeviceProfile | null {
    return getDeviceProfileRowById(this.requireConn(), id);
  }

  public createDeviceProfile(
    input: CreateDeviceProfileInput,
    actor: string,
    nowSec?: number
  ): DeviceProfileSummary {
    return createDeviceProfileRow(this.requireConn(), input, actor, nowSec);
  }

  public updateDeviceProfile(
    id: string,
    input: UpdateDeviceProfileInput,
    actor: string,
    nowSec?: number
  ): {
    profile: DeviceProfileSummary;
    addedProtocols: NodeDeviceProtocol[];
    removedProtocols: NodeDeviceProtocol[];
  } | null {
    return updateDeviceProfileRow(this.requireConn(), id, input, actor, nowSec);
  }

  public deleteDeviceProfile(id: string): { deleted: boolean; unassignedNodes: number } {
    return deleteDeviceProfileRow(this.requireConn(), id);
  }

  private migrateV24ToV25(db: Database): void {
    const existingTables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name?: string;
        }>
      )
        .map((r) => r.name ?? '')
        .filter(Boolean)
    );

    // 1. Rebuild tables with expanded CHECK constraints preserving rows & indexes.
    if (existingTables.has('credential_vault')) {
      db.exec('ALTER TABLE credential_vault RENAME TO credential_vault_v24;');
    }
    if (existingTables.has('node_protocol_bindings')) {
      db.exec('ALTER TABLE node_protocol_bindings RENAME TO node_protocol_bindings_v24;');
    }
    if (existingTables.has('security_anomaly_logs')) {
      db.exec('ALTER TABLE security_anomaly_logs RENAME TO security_anomaly_logs_v24;');
    }
    db.exec(VAULT_SCHEMA_SQL);
    db.exec(SECURITY_ANOMALY_LOGS_SCHEMA_SQL);

    if (existingTables.has('credential_vault_v24') || existingTables.has('credential_vault')) {
      db.exec(`
        INSERT INTO credential_vault (
          id, protocol, binding_level, node_id, last_ip, enabled, meta_json,
          wrapped_dek, dek_iv, dek_tag, secret_ct, secret_iv, secret_tag,
          key_version, updated_at, updated_by
        )
        SELECT
          id, protocol, binding_level, node_id, last_ip, enabled, meta_json,
          wrapped_dek, dek_iv, dek_tag, secret_ct, secret_iv, secret_tag,
          key_version, updated_at, updated_by
        FROM credential_vault_v24;
        DROP TABLE credential_vault_v24;
      `);
    }
    if (
      existingTables.has('node_protocol_bindings_v24') ||
      existingTables.has('node_protocol_bindings')
    ) {
      db.exec(`
        INSERT INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
        SELECT node_id, protocol, enabled, last_ip, updated_at, updated_by
        FROM node_protocol_bindings_v24;
        DROP TABLE node_protocol_bindings_v24;
      `);
    }
    if (
      existingTables.has('security_anomaly_logs_v24') ||
      existingTables.has('security_anomaly_logs')
    ) {
      db.exec(`
        INSERT INTO security_anomaly_logs (id, ts, kind, severity, node_id, node_name, ip, mac, detail)
        SELECT id, ts, kind, severity, node_id, node_name, ip, mac, detail
        FROM security_anomaly_logs_v24;
        DROP TABLE security_anomaly_logs_v24;
      `);
    }

    // 2. Add approved_host_description column to node_overrides.
    const cols = db.prepare('PRAGMA table_info(node_overrides)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'approved_host_description')) {
      db.exec('ALTER TABLE node_overrides ADD COLUMN approved_host_description TEXT;');
    }

    // 3. Direct idempotent INSERT OR IGNORE for v25 device profiles (supports both legacy and v26 column sets).
    const ts = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
    const dpCols = db.prepare('PRAGMA table_info(device_profiles)').all() as Array<{
      name?: string;
    }>;
    const hasLegacyAlertCols = dpCols.some((c) => c.name === 'default_saved');
    if (hasLegacyAlertCols) {
      const seedStmt = db.prepare(
        `INSERT OR IGNORE INTO device_profiles
         (id, name, icon_kind, protocols_json, default_saved, default_alert_mode, updated_at, updated_by)
         VALUES (?, ?, ?, ?, 0, 'normal', ?, 'seed')`
      );
      for (const seed of DEFAULT_DEVICE_PROFILES_SEED) {
        seedStmt.run(seed.id, seed.name, seed.icon_kind, JSON.stringify(seed.protocols), ts);
      }
    } else {
      const seedStmt = db.prepare(
        `INSERT OR IGNORE INTO device_profiles
         (id, name, icon_kind, protocols_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, 'seed')`
      );
      for (const seed of DEFAULT_DEVICE_PROFILES_SEED) {
        seedStmt.run(seed.id, seed.name, seed.icon_kind, JSON.stringify(seed.protocols), ts);
      }
    }

    // 4. FK-safe Opción A1 migration: map legacy icon_kind -> device_profile_id.
    const updateStmt = db.prepare(
      `UPDATE node_overrides
       SET device_profile_id = ?
       WHERE icon_kind = ?
         AND device_profile_id IS NULL
         AND EXISTS (SELECT 1 FROM device_profiles WHERE id = ?)`
    );
    for (const [kind, profileId] of Object.entries(ICON_KIND_TO_PROFILE_ID)) {
      if (!profileId) continue;
      updateStmt.run(profileId, kind, profileId);
    }
  }

  private migrateV25ToV26(db: Database): void {
    const dpCols = db.prepare('PRAGMA table_info(device_profiles)').all() as Array<{
      name?: string;
    }>;
    const hasLegacyAlertCols =
      dpCols.some((c) => c.name === 'default_saved') ||
      dpCols.some((c) => c.name === 'default_alert_mode');

    // Snapshot node profile assignments before rebuilding device_profiles because
    // Node.js node:sqlite enables PRAGMA foreign_keys = ON by default, so
    // DROP TABLE device_profiles fires ON DELETE SET NULL on node_overrides.
    const savedAssignments = db
      .prepare(
        'SELECT node_id, device_profile_id FROM node_overrides WHERE device_profile_id IS NOT NULL'
      )
      .all() as Array<{ node_id?: string; device_profile_id?: string }>;

    if (hasLegacyAlertCols) {
      db.exec(`
        CREATE TABLE device_profiles_v26 (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          icon_kind TEXT,
          protocols_json TEXT NOT NULL DEFAULT '[]',
          updated_at INTEGER NOT NULL,
          updated_by TEXT NOT NULL
        );
        INSERT OR IGNORE INTO device_profiles_v26
          (id, name, icon_kind, protocols_json, updated_at, updated_by)
        SELECT id, name, icon_kind, protocols_json, updated_at, updated_by
        FROM device_profiles;
        DROP TABLE device_profiles;
        ALTER TABLE device_profiles_v26 RENAME TO device_profiles;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_device_profiles_name_lower ON device_profiles(LOWER(name));
      `);
    }

    // Refresh canonical seed rows first so FK targets exist before restoring assignments.
    this.upsertDefaultDeviceProfileSeeds(db);

    // Restore assignments, merging legacy duplicate UUIDs and renamed IDs into canonical IDs.
    const mergeMap = new Map<string, string>(LEGACY_DEVICE_PROFILE_MERGES);
    const restoreStmt = db.prepare(
      `UPDATE node_overrides
       SET device_profile_id = ?
       WHERE node_id = ?
         AND EXISTS (SELECT 1 FROM device_profiles WHERE id = ?)`
    );
    for (const row of savedAssignments) {
      if (typeof row.node_id !== 'string' || typeof row.device_profile_id !== 'string') continue;
      const targetId = mergeMap.get(row.device_profile_id) ?? row.device_profile_id;
      restoreStmt.run(targetId, row.node_id, targetId);
    }

    // Delete legacy duplicate/renamed rows now that no node references them.
    const deleteLegacyStmt = db.prepare('DELETE FROM device_profiles WHERE id = ?');
    for (const [legacyId] of LEGACY_DEVICE_PROFILE_MERGES) {
      deleteLegacyStmt.run(legacyId);
    }

    // Remove phantom Hyper-V/WSL bindings (auto-discovered or superseded by a real node on the same IP + protocol).
    db.exec(`
      DELETE FROM node_protocol_bindings
      WHERE UPPER(node_id) LIKE 'DEV:00:15:5D:%'
        AND (
          updated_by = 'auto-discovery'
          OR (
            last_ip IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM node_protocol_bindings other
              WHERE other.last_ip = node_protocol_bindings.last_ip
                AND other.protocol = node_protocol_bindings.protocol
                AND UPPER(other.node_id) NOT LIKE 'DEV:00:15:5D:%'
            )
          )
        );
    `);
  }

  private upsertDefaultDeviceProfileSeeds(db: Database): void {
    const ts = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
    const upsertSeedStmt = db.prepare(
      `INSERT INTO device_profiles (id, name, icon_kind, protocols_json, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, 'seed')
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         icon_kind = excluded.icon_kind,
         protocols_json = excluded.protocols_json`
    );
    for (const seed of DEFAULT_DEVICE_PROFILES_SEED) {
      upsertSeedStmt.run(seed.id, seed.name, seed.icon_kind, JSON.stringify(seed.protocols), ts);
    }
  }

  private migrateV26ToV27(db: Database): void {
    this.upsertDefaultDeviceProfileSeeds(db);
    db.prepare(
      "UPDATE node_overrides SET device_profile_id = 'server_linux_exporter' WHERE device_profile_id = 'server_linux_full'"
    ).run();
    db.prepare("DELETE FROM device_profiles WHERE id = 'server_linux_full'").run();
  }

  private migrateV27ToV28(db: Database): void {
    this.upsertDefaultDeviceProfileSeeds(db);
    const repoint = db.prepare(
      'UPDATE node_overrides SET device_profile_id = ? WHERE device_profile_id = ?'
    );
    repoint.run('nas_snmp_v3_linux', 'nas_snmp_v3');
    repoint.run('server_linux_exporter', 'server_hypervisor_v3');
    repoint.run('server_linux_exporter', 'server_linux_full');
    db.prepare(
      "DELETE FROM device_profiles WHERE id IN ('nas_snmp_v3', 'server_hypervisor_v3')"
    ).run();
  }

  private migrateV28ToV29(db: Database): void {
    this.upsertDefaultDeviceProfileSeeds(db);
  }

  private migrateV29ToV30(db: Database): void {
    this.upsertDefaultDeviceProfileSeeds(db);
  }

  public setNodeApprovedHostDescription(
    nodeId: string,
    description: string | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    const cleaned = description === null ? null : description.trim() || null;
    if (cleaned === null) {
      const existing = db.prepare('SELECT 1 FROM node_overrides WHERE node_id = ?').get(validId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) return null;
      db.prepare(
        'UPDATE node_overrides SET approved_host_description = NULL, updated_at = ? WHERE node_id = ?'
      ).run(updatedAt, validId);
      return this.getNodeOverride(validId);
    }
    db.prepare(
      `INSERT INTO node_overrides (node_id, approved_host_description, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         approved_host_description = excluded.approved_host_description,
         updated_at = excluded.updated_at`
    ).run(validId, cleaned, updatedAt);
    return this.getNodeOverride(validId);
  }

  public seedNodeApprovedHostDescriptionIfUnset(
    nodeId: string,
    description: string,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): boolean {
    const validId = assertValidNodeId(nodeId);
    const cleaned = description.trim();
    if (!cleaned) return false;
    const db = this.requireConn();
    const res = db
      .prepare(
        `UPDATE node_overrides
         SET approved_host_description = ?, updated_at = ?
         WHERE node_id = ? AND saved = 1 AND approved_host_description IS NULL`
      )
      .run(cleaned, updatedAt, validId);
    return Number(res.changes) > 0;
  }

  public setNodeDeviceProfile(
    nodeId: string,
    profileId: string | null,
    lastIp: string | null,
    nowSec?: number
  ): DeviceProfile | null {
    return setNodeDeviceProfileRow(this.requireConn(), nodeId, profileId, lastIp, nowSec);
  }

  public recordDiscoveredProtocolBinding(
    nodeId: string,
    protocol: NodeDeviceProtocol,
    lastIp: string | null,
    nowSec?: number
  ): boolean {
    const db = this.requireConn();
    const ts = nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
         VALUES (?, ?, 1, ?, ?, 'auto-discovery')`
      )
      .run(nodeId, protocol, lastIp, ts);
    return Number(res.changes) > 0;
  }

  public getSensorDhcpAllowlist(): string[] {
    const raw = this.getMeta(SENSOR_DHCP_ALLOWLIST_META_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
    } catch {
      return [];
    }
  }

  public setSensorDhcpAllowlist(servers: readonly string[]): void {
    this.setMeta(SENSOR_DHCP_ALLOWLIST_META_KEY, JSON.stringify([...servers]));
  }

  private migrateV20ToV21(db: Database): void {
    db.exec(`
      CREATE TABLE security_anomaly_logs_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('sysname_drift', 'managed_identity_mismatch', 'mac_spoof_simultaneous', 'mac_spoof_flapping', 'rogue_dhcp', 'sensor_arp_spoof')),
        severity TEXT NOT NULL CHECK (severity IN ('warn', 'crit')),
        node_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        ip TEXT,
        mac TEXT,
        detail TEXT NOT NULL
      );
      INSERT INTO security_anomaly_logs_new (id, ts, kind, severity, node_id, node_name, ip, mac, detail)
      SELECT id, ts, kind, severity, node_id, node_name, ip, mac, detail FROM security_anomaly_logs;
      DROP TABLE security_anomaly_logs;
      ALTER TABLE security_anomaly_logs_new RENAME TO security_anomaly_logs;
      CREATE INDEX IF NOT EXISTS idx_security_anomaly_logs_kind_id ON security_anomaly_logs(kind, id DESC);
    `);
  }

  private migrateWifiRssiEntry(rawWarn: unknown, label: string): { warn: number; crit: number } {
    if (typeof rawWarn !== 'number' || !Number.isFinite(rawWarn)) {
      throw new Error(`Corrupt ${label} during v7->v8 migration: expected finite number`);
    }
    const warn = Math.max(-119, Math.min(0, rawWarn));
    const crit = Math.max(-120, warn - 5);
    return { warn, crit };
  }

  private readUiThresholdsMeta(
    db: Database,
    migrationLabel: string
  ): { cfg: Record<string, unknown>; globalObj: Record<string, unknown> } | null {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'ui_thresholds_v1'").get() as
      | { value?: string }
      | undefined;
    if (!row || typeof row.value !== 'string') return null;
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(
        `Corrupt meta.ui_thresholds_v1 during ${migrationLabel} migration: expected object`
      );
    }
    const cfg = parsed as Record<string, unknown>;
    if (typeof cfg.global !== 'object' || cfg.global === null || Array.isArray(cfg.global)) {
      throw new Error(
        `Corrupt meta.ui_thresholds_v1 during ${migrationLabel} migration: expected global object`
      );
    }
    return { cfg, globalObj: cfg.global as Record<string, unknown> };
  }

  private writeUiThresholdsMeta(db: Database, nextCfg: Record<string, unknown>): void {
    db.prepare(
      `INSERT INTO meta (key, value) VALUES ('ui_thresholds_v1', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(JSON.stringify(nextCfg));
  }

  private migrateV7ToV8(db: Database): void {
    const loaded = this.readUiThresholdsMeta(db, 'v7->v8');
    if (!loaded) return;
    const { cfg, globalObj } = loaded;
    let changed = false;
    const nextGlobal: Record<string, unknown> = { ...globalObj };
    if ('wifi_weak_rssi' in nextGlobal) {
      nextGlobal.wifi_rssi = this.migrateWifiRssiEntry(
        nextGlobal.wifi_weak_rssi,
        'meta.ui_thresholds_v1.global.wifi_weak_rssi'
      );
      delete nextGlobal.wifi_weak_rssi;
      changed = true;
    } else if (nextGlobal.wifi_rssi === undefined) {
      nextGlobal.wifi_rssi = DEFAULT_THRESHOLDS.global.wifi_rssi;
      changed = true;
    }
    let nextByKind = cfg.by_kind;
    if (typeof cfg.by_kind === 'object' && cfg.by_kind !== null && !Array.isArray(cfg.by_kind)) {
      const migratedKinds: Record<string, unknown> = {};
      for (const [kind, rawKind] of Object.entries(cfg.by_kind as Record<string, unknown>)) {
        if (typeof rawKind === 'object' && rawKind !== null && !Array.isArray(rawKind)) {
          const kindObj: Record<string, unknown> = { ...(rawKind as Record<string, unknown>) };
          if ('wifi_weak_rssi' in kindObj) {
            kindObj.wifi_rssi = this.migrateWifiRssiEntry(
              kindObj.wifi_weak_rssi,
              `meta.ui_thresholds_v1.by_kind.${kind}.wifi_weak_rssi`
            );
            delete kindObj.wifi_weak_rssi;
            changed = true;
          }
          migratedKinds[kind] = kindObj;
        } else {
          migratedKinds[kind] = rawKind;
        }
      }
      nextByKind = migratedKinds;
    }
    if (!changed) return;
    this.writeUiThresholdsMeta(db, {
      ...cfg,
      global: nextGlobal,
      ...(nextByKind !== undefined ? { by_kind: nextByKind } : {})
    });
  }

  private migrateV9ToV10(db: Database): void {
    db.exec(TELEGRAM_DROP_TABLES_SQL);
    db.exec(TELEGRAM_SCHEMA_SQL);
  }

  private migrateV11ToV12(db: Database): void {
    db.exec(ERROR_LOGS_SCHEMA_SQL);
  }

  private migrateV12ToV13(db: Database): void {
    db.exec(TOPOLOGY_MOVE_LOGS_SCHEMA_SQL);
  }

  private migrateV13ToV14(db: Database): void {
    db.exec(SECURITY_ANOMALY_LOGS_SCHEMA_SQL);
    const cols = db.prepare('PRAGMA table_info(user_telegram_settings)').all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === 'notify_security_anomaly')) {
      db.exec(
        'ALTER TABLE user_telegram_settings ADD COLUMN notify_security_anomaly INTEGER NOT NULL DEFAULT 0 CHECK (notify_security_anomaly IN (0, 1));'
      );
    }
  }

  private migrateV14ToV15(db: Database): void {
    const addCols = (table: string, defs: ReadonlyArray<readonly [string, string]>): void => {
      const existing = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).map(
          (c) => c.name ?? ''
        )
      );
      for (const [col, type] of defs) {
        if (!existing.has(col)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type};`);
        }
      }
    };
    addCols('interface_samples', [
      ['in_err_rate', 'REAL'],
      ['out_err_rate', 'REAL'],
      ['rx_dbm', 'REAL'],
      ['tx_dbm', 'REAL'],
      ['sfp_temp_c', 'REAL']
    ]);
    addCols('interface_samples_hourly', [
      ['in_err_rate_avg', 'REAL'],
      ['out_err_rate_avg', 'REAL'],
      ['rx_dbm_avg', 'REAL'],
      ['tx_dbm_avg', 'REAL'],
      ['sfp_temp_c_avg', 'REAL']
    ]);
    const meta = this.readUiThresholdsMeta(db, 'v14->v15');
    if (meta) {
      const g = meta.globalObj;
      if (!g.optical_rx_dbm) g.optical_rx_dbm = { ...DEFAULT_THRESHOLDS.global.optical_rx_dbm };
      if (!g.sfp_temp_c) g.sfp_temp_c = { ...DEFAULT_THRESHOLDS.global.sfp_temp_c };
      if (!g.port_err_rate) g.port_err_rate = { ...DEFAULT_THRESHOLDS.global.port_err_rate };
      if (!g.port_flaps_1h) g.port_flaps_1h = { ...DEFAULT_THRESHOLDS.global.port_flaps_1h };
      this.writeUiThresholdsMeta(db, meta.cfg);
    }
  }

  private migrateV15ToV16(db: Database): void {
    db.exec(ACTIVITY_INTERVALS_SCHEMA_SQL);
    db.exec(TELEGRAM_SEND_LOGS_SCHEMA_SQL);
  }

  private migrateV16ToV17(db: Database): void {
    const cols = db.prepare('PRAGMA table_info(node_overrides)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'ignore_label_drift')) {
      db.exec(
        'ALTER TABLE node_overrides ADD COLUMN ignore_label_drift INTEGER NOT NULL DEFAULT 0 CHECK (ignore_label_drift IN (0, 1));'
      );
    }
  }

  private migrateV17ToV18(db: Database): void {
    db.exec(LOCATIONS_SCHEMA_SQL);
    const cols = db.prepare('PRAGMA table_info(node_overrides)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'location_id')) {
      db.exec('ALTER TABLE node_overrides ADD COLUMN location_id INTEGER;');
    }
  }

  private migrateV18ToV19(db: Database): void {
    const cols = db.prepare('PRAGMA table_info(locations)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'sort_order')) {
      db.exec('ALTER TABLE locations ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;');
    }
  }

  private migrateV19ToV20(db: Database): void {
    const cols = db.prepare('PRAGMA table_info(node_overrides)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'name_source')) {
      db.exec(
        "ALTER TABLE node_overrides ADD COLUMN name_source TEXT NOT NULL DEFAULT 'auto' CHECK (name_source IN ('auto', 'custom', 'router', 'host'));"
      );
    }
  }

  private migrateV10ToV11(db: Database): void {
    const cols = db.prepare('PRAGMA table_info(user_telegram_settings)').all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === 'notify_ip_conflict')) {
      db.exec(
        'ALTER TABLE user_telegram_settings ADD COLUMN notify_ip_conflict INTEGER NOT NULL DEFAULT 0 CHECK (notify_ip_conflict IN (0, 1));'
      );
    }
    db.exec(`
      CREATE TABLE user_node_telegram_alerts_v11 (
        username_lower TEXT NOT NULL,
        node_id TEXT NOT NULL,
        alert_type TEXT NOT NULL CHECK (LENGTH(TRIM(alert_type)) > 0),
        mode TEXT NOT NULL CHECK (mode IN ('off', 'alert', 'alert_and_recovery', 'recovery_only')),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (username_lower, node_id, alert_type)
      );
      INSERT OR IGNORE INTO user_node_telegram_alerts_v11 (username_lower, node_id, alert_type, mode, updated_at)
        SELECT username_lower, node_id, alert_type, mode, updated_at
        FROM user_node_telegram_alerts
        WHERE alert_type NOT IN ('ip_conflict', 'printer');
      INSERT OR IGNORE INTO user_node_telegram_alerts_v11 (username_lower, node_id, alert_type, mode, updated_at)
        SELECT username_lower, node_id, 'printer_supply', mode, updated_at
        FROM user_node_telegram_alerts WHERE alert_type = 'printer';
      INSERT OR IGNORE INTO user_node_telegram_alerts_v11 (username_lower, node_id, alert_type, mode, updated_at)
        SELECT username_lower, node_id, 'printer_fault', mode, updated_at
        FROM user_node_telegram_alerts WHERE alert_type = 'printer';
      INSERT OR IGNORE INTO user_node_telegram_alerts_v11 (username_lower, node_id, alert_type, mode, updated_at)
        SELECT username_lower, node_id, 'hdd_health', mode, updated_at
        FROM user_node_telegram_alerts WHERE alert_type = 'disk';
      INSERT OR IGNORE INTO user_node_telegram_alerts_v11 (username_lower, node_id, alert_type, mode, updated_at)
        SELECT username_lower, node_id, 'hdd_temp', mode, updated_at
        FROM user_node_telegram_alerts WHERE alert_type = 'temp';
      DROP TABLE user_node_telegram_alerts;
      ALTER TABLE user_node_telegram_alerts_v11 RENAME TO user_node_telegram_alerts;
      CREATE INDEX IF NOT EXISTS idx_user_node_tg_node ON user_node_telegram_alerts(node_id);
      DELETE FROM telegram_delivery_state
      WHERE alert_key IN ('ip_conflict', 'printer', 'disk:health', 'temp:hdd')
         OR alert_key LIKE 'ip_conflict:%'
         OR alert_key LIKE 'printer:%'
         OR alert_key LIKE 'disk:smart:%'
         OR alert_key LIKE 'disk:reallocated:%';
    `);
  }

  private migrateV8ToV9(db: Database): void {
    db.exec(USERS_SCHEMA_SQL);
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_auth_sessions_username_lower ON auth_sessions(LOWER(username));'
    );
    db.prepare("DELETE FROM auth_sessions WHERE role = 'viewer'").run();
  }

  private migrateV6ToV7(db: Database): void {
    const loaded = this.readUiThresholdsMeta(db, 'v6->v7');
    if (!loaded) return;
    const { cfg, globalObj } = loaded;
    if (globalObj.printer_supply !== undefined) return;
    this.writeUiThresholdsMeta(db, {
      ...cfg,
      global: {
        ...globalObj,
        printer_supply: DEFAULT_THRESHOLDS.global.printer_supply
      }
    });
  }

  private sanitizeTempC(raw: number | null | undefined): number | null {
    const val = numOrNull(raw);
    return val !== null && val > 0 ? val : null;
  }

  public close(): void {
    this.stmtWriteRouter = null;
    this.stmtWriteIf = null;
    this.stmtWriteDevice = null;
    this.stmtWritePrinter = null;
    if (this.conn) {
      this.conn.close();
      this.conn = null;
    }
  }

  public ping(): boolean {
    if (!this.conn) return false;
    try {
      this.conn.prepare('SELECT 1').get();
      return true;
    } catch {
      return false;
    }
  }

  private writeSystemSample(
    kind: 'router' | 'device',
    ts: number,
    device: string | null,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null
  ): void {
    const db = this.requireConn();
    const safeTemp = this.sanitizeTempC(tempC);
    if (kind === 'router') {
      this.stmtWriteRouter ??= db.prepare(
        'INSERT OR REPLACE INTO router_samples (ts, cpu_pct, mem_used_pct, uptime_sec, temp_c) VALUES (?, ?, ?, ?, ?)'
      );
      this.stmtWriteRouter.run(ts, cpuPct, memUsedPct, uptimeSec, safeTemp);
      return;
    }
    this.stmtWriteDevice ??= db.prepare(
      'INSERT OR REPLACE INTO device_samples (ts, device, cpu_pct, mem_used_pct, uptime_sec, temp_c) VALUES (?, ?, ?, ?, ?, ?)'
    );
    this.stmtWriteDevice.run(ts, device, cpuPct, memUsedPct, uptimeSec, safeTemp);
  }

  public writeRouterSample(
    ts: number,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null = null
  ): void {
    this.writeSystemSample('router', ts, null, cpuPct, memUsedPct, uptimeSec, tempC);
  }

  public writeInterfaceSamples(rows: readonly InterfaceSampleRow[]): void {
    if (!rows.length) return;
    const db = this.requireConn();
    this.stmtWriteIf ??= db.prepare(
      `INSERT OR REPLACE INTO interface_samples
         (ts, device, if_name, status, speed_mbps, rx_mbps, tx_mbps, in_err_rate, out_err_rate, rx_dbm, tx_dbm, sfp_temp_c)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    runInImmediateTx(db, () => {
      for (const r of rows) {
        this.stmtWriteIf?.run(
          r[0],
          r[1],
          r[2],
          r[3],
          r[4],
          r[5],
          r[6],
          r[7] ?? null,
          r[8] ?? null,
          r[9] ?? null,
          r[10] ?? null,
          r[11] ?? null
        );
      }
    });
  }

  public writeDeviceSample(
    ts: number,
    device: string,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null = null
  ): void {
    this.writeSystemSample('device', ts, device, cpuPct, memUsedPct, uptimeSec, tempC);
  }

  public writePrinterSamples(rows: readonly PrinterSampleRow[]): void {
    if (rows.length === 0) return;
    const db = this.requireConn();
    this.stmtWritePrinter ??= db.prepare(
      `INSERT OR REPLACE INTO printer_samples
         (device, ts, hr_status, total_pages, color_pages, bw_pages, scan_count, supplies_json, error_flags_json, alert_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    runInImmediateTx(db, () => {
      for (const r of rows) {
        this.stmtWritePrinter?.run(
          r.device,
          r.ts,
          r.hr_status,
          r.total_pages,
          r.color_pages,
          r.bw_pages,
          r.scan_count,
          r.supplies_json,
          r.error_flags_json,
          r.alert_count
        );
      }
    });
  }

  private computeCutoffHours(
    nowSec: number,
    retentionDaysOverride?: number
  ): { rawCutoffHour: number; hourlyCutoffHour: number } {
    const retentionDays = retentionDaysOverride ?? this.retentionDays;
    const rawDays = Math.min(retentionDays, RAW_RETENTION_DAYS);
    const rawCutoffHour =
      Math.floor((nowSec - rawDays * SECONDS_PER_DAY) / SECONDS_PER_HOUR) * SECONDS_PER_HOUR;
    const hourlyCutoffHour =
      Math.floor((nowSec - retentionDays * SECONDS_PER_DAY) / SECONDS_PER_HOUR) * SECONDS_PER_HOUR;
    return { rawCutoffHour, hourlyCutoffHour };
  }

  public rollupRawToHourly(
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000),
    retentionDaysOverride?: number
  ): void {
    const db = this.requireConn();
    const { rawCutoffHour } = this.computeCutoffHours(nowSec, retentionDaysOverride);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT OR REPLACE INTO router_samples_hourly
           (ts_hour, cpu_pct_avg, cpu_pct_max, mem_used_pct_avg, temp_c_avg, temp_c_max)
         SELECT (ts - (ts % ?)) AS ts_hour,
                ROUND(AVG(cpu_pct), 2),
                ROUND(MAX(cpu_pct), 2),
                ROUND(AVG(mem_used_pct), 2),
                ROUND(AVG(CASE WHEN temp_c > 0 THEN temp_c END), 1),
                ROUND(MAX(CASE WHEN temp_c > 0 THEN temp_c END), 1)
         FROM router_samples
         WHERE ts < ?
         GROUP BY ts_hour`
      ).run(SECONDS_PER_HOUR, rawCutoffHour);

      db.prepare(
        `INSERT OR REPLACE INTO device_samples_hourly
           (ts_hour, device, cpu_pct_avg, cpu_pct_max, mem_used_pct_avg, temp_c_avg, temp_c_max)
         SELECT (ts - (ts % ?)) AS ts_hour,
                device,
                ROUND(AVG(cpu_pct), 2),
                ROUND(MAX(cpu_pct), 2),
                ROUND(AVG(mem_used_pct), 2),
                ROUND(AVG(CASE WHEN temp_c > 0 THEN temp_c END), 1),
                ROUND(MAX(CASE WHEN temp_c > 0 THEN temp_c END), 1)
         FROM device_samples
         WHERE ts < ?
         GROUP BY device, ts_hour`
      ).run(SECONDS_PER_HOUR, rawCutoffHour);

      db.prepare(
        `INSERT OR REPLACE INTO interface_samples_hourly
           (ts_hour, device, if_name, rx_mbps_avg, rx_mbps_max, tx_mbps_avg, tx_mbps_max,
            in_err_rate_avg, out_err_rate_avg, rx_dbm_avg, tx_dbm_avg, sfp_temp_c_avg)
         SELECT (ts - (ts % ?)) AS ts_hour,
                device,
                if_name,
                ROUND(AVG(rx_mbps), 2),
                ROUND(MAX(rx_mbps), 2),
                ROUND(AVG(tx_mbps), 2),
                ROUND(MAX(tx_mbps), 2),
                ROUND(AVG(in_err_rate), 2),
                ROUND(AVG(out_err_rate), 2),
                ROUND(AVG(rx_dbm), 2),
                ROUND(AVG(tx_dbm), 2),
                ROUND(AVG(sfp_temp_c), 2)
         FROM interface_samples
         WHERE ts < ?
         GROUP BY device, if_name, ts_hour`
      ).run(SECONDS_PER_HOUR, rawCutoffHour);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public async cleanupOldChunked(
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000),
    retentionDaysOverride?: number,
    chunkSize: number = DEFAULT_CLEANUP_CHUNK_SIZE,
    shouldAbort?: () => boolean
  ): Promise<number> {
    const safeChunk = Math.max(1, Math.floor(chunkSize));
    const { rawCutoffHour, hourlyCutoffHour } = this.computeCutoffHours(
      nowSec,
      retentionDaysOverride
    );
    const targets: ReadonlyArray<readonly [string, string, number]> = [
      ['router_samples', 'ts', rawCutoffHour],
      ['interface_samples', 'ts', rawCutoffHour],
      ['device_samples', 'ts', rawCutoffHour],
      ['router_samples_hourly', 'ts_hour', hourlyCutoffHour],
      ['device_samples_hourly', 'ts_hour', hourlyCutoffHour],
      ['interface_samples_hourly', 'ts_hour', hourlyCutoffHour],
      ['printer_samples', 'ts', hourlyCutoffHour]
    ];
    let total = 0;
    for (const [table, col, cutoff] of targets) {
      if (shouldAbort?.()) return total;
      const sql = `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${col} < ? LIMIT ?)`;
      for (;;) {
        if (shouldAbort?.() || !this.conn) return total;
        const res = this.conn.prepare(sql).run(cutoff, safeChunk);
        const removed = Number(res.changes);
        total += removed;
        if (removed < safeChunk) break;
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }
    }
    return total;
  }

  public createAuthSession(session: DbAuthSession): void {
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO auth_sessions
         (token_hash, username, role, cred_fingerprint, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      session.token_hash,
      session.username,
      session.role,
      session.cred_fingerprint,
      session.created_at,
      session.expires_at
    );
  }

  public getAuthSession(tokenHash: string): DbAuthSession | null {
    const db = this.requireConn();
    const row = db
      .prepare(
        `SELECT token_hash, username, role, cred_fingerprint, created_at, expires_at
         FROM auth_sessions
         WHERE token_hash = ?`
      )
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    const roleRaw = asText(row.role);
    if (roleRaw !== 'admin' && roleRaw !== 'viewer') return null;
    return {
      token_hash: asText(row.token_hash),
      username: asText(row.username),
      role: roleRaw,
      cred_fingerprint: asText(row.cred_fingerprint),
      created_at: Number(row.created_at ?? 0),
      expires_at: Number(row.expires_at ?? 0)
    };
  }

  public extendAuthSession(tokenHash: string, expiresAt: number): void {
    const db = this.requireConn();
    db.prepare('UPDATE auth_sessions SET expires_at = ? WHERE token_hash = ?').run(
      expiresAt,
      tokenHash
    );
  }

  public deleteAuthSession(tokenHash: string): boolean {
    const db = this.requireConn();
    const res = db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
    return Number(res.changes) > 0;
  }

  public pruneExpiredAuthSessions(
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): number {
    const db = this.requireConn();
    const res = db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(nowSec);
    return Number(res.changes);
  }

  public getCameraHistory(): Map<string, CameraHistoryEntry> {
    const db = this.requireConn();
    const out = new Map<string, CameraHistoryEntry>();
    const rows = db
      .prepare('SELECT camera_id, name, ever_online, last_online_ts FROM nvr_camera_state')
      .all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      if (typeof r.camera_id !== 'string' || r.camera_id.trim().length === 0) {
        throw new Error('nvr_camera_state row is missing camera_id');
      }
      out.set(r.camera_id, {
        name: strOrNull(r.name),
        ever_online: Boolean(r.ever_online),
        last_online_ts: numOrNull(r.last_online_ts)
      });
    }
    return out;
  }

  public updateAndGetCameraHistory(
    ts: number,
    cameras: readonly CameraStateInput[]
  ): Map<string, CameraHistoryEntry> {
    if (!cameras.length) return this.getCameraHistory();
    const db = this.requireConn();
    const upsert = db.prepare(
      `INSERT INTO nvr_camera_state (camera_id, name, ever_online, last_online_ts)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(camera_id) DO UPDATE SET
         name = excluded.name,
         ever_online = MAX(nvr_camera_state.ever_online, excluded.ever_online),
         last_online_ts = COALESCE(excluded.last_online_ts, nvr_camera_state.last_online_ts)`
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const cam of cameras) {
        const online = Boolean(cam.online);
        upsert.run(String(cam.id), cam.name ?? null, online ? 1 : 0, online ? ts : null);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return this.getCameraHistory();
  }

  public getHistory(
    hours: number,
    wanIfaces: readonly string[],
    routerDevice = 'router',
    switchDevice = 'switch',
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbHistoryPayload {
    return queryHistory(this.requireConn(), hours, wanIfaces, routerDevice, switchDevice, nowSec);
  }

  private findNodeOverride(nodeId: string): DbNodeOverride | undefined {
    const db = this.requireConn();
    const row = db.prepare(`${NODE_OVERRIDE_SELECT} WHERE node_id = ?`).get(nodeId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapNodeOverrideRow(row) : undefined;
  }

  public getNodeOverride(nodeId: string): DbNodeOverride {
    const found = this.findNodeOverride(nodeId);
    if (!found) throw new Error(`Failed to read node_override for ${nodeId}`);
    return found;
  }

  public getNodeOverrides(): Map<string, DbNodeOverride> {
    const db = this.requireConn();
    const rows = db.prepare(NODE_OVERRIDE_SELECT).all() as Array<Record<string, unknown>>;
    const out = new Map<string, DbNodeOverride>();
    for (const r of rows) {
      const mapped = mapNodeOverrideRow(r);
      out.set(mapped.node_id, mapped);
    }
    return out;
  }

  public upsertNodeOverride(
    nodeId: string,
    displayName: string | null = null,
    nodeKind: string | null = null,
    notes: string | null = null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO node_overrides (node_id, display_name, node_kind, notes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         display_name = excluded.display_name,
         node_kind = excluded.node_kind,
         notes = excluded.notes,
         updated_at = excluded.updated_at`
    ).run(validId, displayName, nodeKind, notes, updatedAt);
    return this.getNodeOverride(validId);
  }

  public setNodeIconKind(
    nodeId: string,
    iconKind: DeviceKind | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const validId = assertValidNodeId(nodeId);
    if (iconKind !== null && !isDeviceKind(iconKind)) {
      throw new Error(`Invalid icon_kind '${String(iconKind)}'`);
    }
    const db = this.requireConn();
    if (iconKind === null) {
      const existing = db.prepare('SELECT 1 FROM node_overrides WHERE node_id = ?').get(validId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) return null;
    }
    db.prepare(
      `INSERT INTO node_overrides (node_id, icon_kind, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         icon_kind = excluded.icon_kind,
         updated_at = excluded.updated_at`
    ).run(validId, iconKind, updatedAt);
    return this.getNodeOverride(validId);
  }

  private upsertNullableNodeOverride(
    nodeId: string,
    allNull: boolean,
    sql: string,
    values: readonly SQLInputValue[]
  ): DbNodeOverride | null {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    if (!canWriteNullableOverride(db, validId, allNull)) return null;
    db.prepare(sql).run(validId, ...values);
    return this.getNodeOverride(validId);
  }

  public setNodeHypervisor(
    nodeId: string,
    hypervisorName: string | null,
    notes: string | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const normHv = normalizeNodeText(hypervisorName);
    const normNotes = normalizeNodeText(notes);
    return this.upsertNullableNodeOverride(
      nodeId,
      normHv === null && normNotes === null,
      `INSERT INTO node_overrides (node_id, hypervisor_name, notes, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         hypervisor_name = excluded.hypervisor_name,
         notes = excluded.notes,
         updated_at = excluded.updated_at`,
      [normHv, normNotes, updatedAt]
    );
  }

  public setNodeCustomName(
    nodeId: string,
    customName: string | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const normalized = normalizeNodeText(customName);
    return this.upsertNullableNodeOverride(
      nodeId,
      normalized === null,
      `INSERT INTO node_overrides (node_id, display_name, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         display_name = excluded.display_name,
         updated_at = excluded.updated_at`,
      [normalized, updatedAt]
    );
  }

  public setNodeNameSource(
    nodeId: string,
    nameSource: NodeNamePreference,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    if (!isNodeNamePreference(nameSource)) {
      throw new Error(`Invalid name_source: ${String(nameSource)}`);
    }
    return this.upsertNullableNodeOverride(
      nodeId,
      nameSource === 'auto',
      `INSERT INTO node_overrides (node_id, name_source, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         name_source = excluded.name_source,
         updated_at = excluded.updated_at`,
      [nameSource, updatedAt]
    );
  }

  public setNodeState(
    nodeId: string,
    saved: boolean,
    alertMode: AlertMode,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride {
    const validId = assertValidNodeId(nodeId);
    if (alertMode === 'ignored' && !saved) {
      throw new Error("Cannot set alert_mode='ignored' on an unsaved node");
    }
    const db = this.requireConn();
    const existing = this.findNodeOverride(validId);
    if (!saved && existing?.detect_intruders) {
      throw new Error('Cannot unsave a router while detect_intruders is enabled');
    }
    db.prepare(
      `INSERT INTO node_overrides (node_id, saved, alert_mode, detect_intruders, updated_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         saved = excluded.saved,
         alert_mode = excluded.alert_mode,
         updated_at = excluded.updated_at`
    ).run(validId, saved ? 1 : 0, alertMode, updatedAt);
    return this.getNodeOverride(validId);
  }

  public setRouterDetectIntruders(
    nodeId: string,
    detectIntruders: boolean,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    const existing = this.findNodeOverride(validId);
    if (detectIntruders && !existing?.saved) {
      throw new Error('Cannot enable detect_intruders on an unsaved router');
    }
    db.prepare(
      `INSERT INTO node_overrides (node_id, saved, alert_mode, detect_intruders, updated_at)
       VALUES (?, ?, 'normal', ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         detect_intruders = excluded.detect_intruders,
         updated_at = excluded.updated_at`
    ).run(validId, existing?.saved ? 1 : 0, detectIntruders ? 1 : 0, updatedAt);
    return this.getNodeOverride(validId);
  }

  private groupLegacyEndpointRows(
    rows: ReadonlyArray<Record<string, unknown>>
  ): Map<string, Array<Record<string, unknown>>> {
    const groups = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows) {
      const nid = asText(row.node_id);
      const canon = canonicalizeLegacyEndpointId(nid);
      const targetId = canon ?? nid;
      if (!canon && !nid.startsWith('dev:')) continue;
      const list = groups.get(targetId);
      if (list) list.push(row);
      else groups.set(targetId, [row]);
    }
    return groups;
  }

  private migrateOverridesToV4(db: Database): void {
    const allOv = db
      .prepare(
        `SELECT node_id, display_name, node_kind, icon_kind, hypervisor_name, notes,
                saved, alert_mode, detect_intruders, updated_at
         FROM node_overrides`
      )
      .all() as Array<Record<string, unknown>>;
    const delOv = db.prepare('DELETE FROM node_overrides WHERE node_id = ?');
    const upsertOv = db.prepare(
      `INSERT OR REPLACE INTO node_overrides
       (node_id, display_name, node_kind, icon_kind, hypervisor_name, notes,
        saved, alert_mode, detect_intruders, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const [targetId, rows] of this.groupLegacyEndpointRows(allOv)) {
      if (!rows.some((r) => asText(r.node_id) !== targetId)) continue;
      const merged = mergeOverrideRows(rows);
      for (const r of rows) {
        const oldId = asText(r.node_id);
        if (oldId !== targetId) delOv.run(oldId);
      }
      upsertOv.run(
        targetId,
        merged.display_name,
        merged.node_kind,
        merged.icon_kind,
        merged.hypervisor_name,
        merged.notes,
        merged.saved,
        merged.alert_mode,
        merged.detect_intruders,
        merged.updated_at
      );
    }
  }

  private migrateOfflineNodesToV4(db: Database): void {
    const allOff = db
      .prepare(
        `SELECT node_id, name, node_type, ip, mac, vendor, parent_id, parent_label,
                last_band, last_online_ts, offline_since_ts
         FROM offline_nodes`
      )
      .all() as Array<Record<string, unknown>>;
    const delOff = db.prepare('DELETE FROM offline_nodes WHERE node_id = ?');
    const upsertOff = db.prepare(
      `INSERT OR REPLACE INTO offline_nodes
       (node_id, name, node_type, ip, mac, vendor, parent_id, parent_label,
        last_band, last_online_ts, offline_since_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const [targetId, rows] of this.groupLegacyEndpointRows(allOff)) {
      if (!rows.some((r) => asText(r.node_id) !== targetId)) continue;
      const sorted = [...rows].sort((a, b) => compareLegacyRowRecency(a, b, 'last_online_ts'));
      const winner = sorted[0];
      if (!winner) continue;
      const maxLastOnline = Math.max(...rows.map((r) => Number(r.last_online_ts ?? 0)));
      const minOfflineSince = Math.min(...rows.map((r) => Number(r.offline_since_ts ?? 0)));
      for (const r of rows) {
        const oldId = asText(r.node_id);
        if (oldId !== targetId) delOff.run(oldId);
      }
      upsertOff.run(
        targetId,
        asText(winner.name),
        asText(winner.node_type),
        (winner.ip ?? null) as SQLInputValue,
        (winner.mac ?? null) as SQLInputValue,
        (winner.vendor ?? null) as SQLInputValue,
        (winner.parent_id ?? null) as SQLInputValue,
        (winner.parent_label ?? null) as SQLInputValue,
        (winner.last_band ?? null) as SQLInputValue,
        maxLastOnline,
        minOfflineSince
      );
    }
  }

  private migrateV3ToV4(db: Database, tables: ReadonlyArray<{ name?: string }>): void {
    if (tables.some((t) => t.name === 'node_overrides')) {
      this.migrateOverridesToV4(db);
    }
    if (tables.some((t) => t.name === 'offline_nodes')) {
      this.migrateOfflineNodesToV4(db);
    }
    db.prepare(`DELETE FROM meta WHERE key = 'runtime_snapshot_v1'`).run();
    db.prepare(
      `INSERT INTO meta (key, value) VALUES ('schema_version', '4')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run();
  }

  private migrateV4ToV5(db: Database, tables: ReadonlyArray<{ name?: string }>): void {
    if (tables.some((t) => t.name === 'node_overrides')) {
      const cols = db.prepare('PRAGMA table_info(node_overrides)').all() as Array<{
        name?: string;
      }>;
      if (!cols.some((c) => c.name === 'wol_enabled')) {
        db.exec(
          'ALTER TABLE node_overrides ADD COLUMN wol_enabled INTEGER NOT NULL DEFAULT 0 CHECK (wol_enabled IN (0, 1));'
        );
      }
    }
  }

  public setNodeWolEnabled(
    nodeId: string,
    wolEnabled: boolean,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO node_overrides (node_id, saved, alert_mode, detect_intruders, wol_enabled, updated_at)
       VALUES (?, 0, 'normal', 0, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         wol_enabled = excluded.wol_enabled,
         updated_at = excluded.updated_at`
    ).run(validId, wolEnabled ? 1 : 0, updatedAt);
    return this.getNodeOverride(validId);
  }

  public setNodeIgnoreLabelDrift(
    nodeId: string,
    ignoreLabelDrift: boolean,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO node_overrides (node_id, saved, alert_mode, detect_intruders, wol_enabled, ignore_label_drift, updated_at)
       VALUES (?, 0, 'normal', 0, 0, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         ignore_label_drift = excluded.ignore_label_drift,
         updated_at = excluded.updated_at`
    ).run(validId, ignoreLabelDrift ? 1 : 0, updatedAt);
    return this.getNodeOverride(validId);
  }

  public listLocations(): LocationRecord[] {
    const db = this.requireConn();
    const rows = db
      .prepare(
        'SELECT id, name, parent_id, sort_order FROM locations ORDER BY LOWER(name) ASC, id ASC'
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      name: asText(r.name),
      parent_id: intOrNull(r.parent_id),
      sort_order: Number(r.sort_order ?? 0)
    }));
  }

  public reorderLocationSiblings(
    parentId: number | null,
    orderedIds: readonly number[],
    nowTs: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): LocationRecord[] {
    if (orderedIds.length === 0) {
      throw new LocationMutationError('invalid', 'ordered_ids must be a non-empty array');
    }
    const seen = new Set<number>();
    for (const id of orderedIds) {
      if (!Number.isInteger(id) || id <= 0 || seen.has(id)) {
        throw new LocationMutationError('invalid', 'ordered_ids must contain unique positive IDs');
      }
      seen.add(id);
    }
    const db = this.requireConn();
    runInImmediateTx(db, () => {
      const siblingRows = db
        .prepare('SELECT id FROM locations WHERE COALESCE(parent_id, 0) = COALESCE(?, 0)')
        .all(parentId) as Array<{ id: number }>;
      const siblingIds = new Set(siblingRows.map((r) => Number(r.id)));
      if (siblingIds.size !== seen.size) {
        throw new LocationMutationError(
          'invalid',
          'ordered_ids must match all sibling locations under parent_id'
        );
      }
      for (const id of seen) {
        if (!siblingIds.has(id)) {
          throw new LocationMutationError(
            'invalid',
            `Location ${String(id)} is not a sibling under parent_id`
          );
        }
      }
      const stmt = db.prepare('UPDATE locations SET sort_order = ?, updated_at = ? WHERE id = ?');
      for (const [i, id] of orderedIds.entries()) {
        stmt.run(i, nowTs, id);
      }
    });
    return this.listLocations();
  }

  public createLocation(
    rawName: string,
    parentId: number | null,
    nowTs: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): LocationRecord {
    const name = normalizeLocationName(rawName);
    const db = this.requireConn();
    return runInImmediateTx(db, () => {
      if (parentId !== null) {
        const parentRow = db.prepare('SELECT id FROM locations WHERE id = ?').get(parentId) as
          | { id?: number }
          | undefined;
        if (!parentRow) {
          throw new LocationMutationError(
            'not_found',
            `Parent location ${String(parentId)} not found`
          );
        }
      }
      const dup = db
        .prepare(
          'SELECT id FROM locations WHERE COALESCE(parent_id, 0) = COALESCE(?, 0) AND LOWER(name) = LOWER(?)'
        )
        .get(parentId, name) as { id?: number } | undefined;
      if (dup) {
        throw new LocationMutationError(
          'conflict',
          `Location "${name}" already exists under the selected parent`
        );
      }
      const maxRow = db
        .prepare(
          'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM locations WHERE COALESCE(parent_id, 0) = COALESCE(?, 0)'
        )
        .get(parentId) as { max_order?: number } | undefined;
      const nextSortOrder = Number(maxRow?.max_order ?? -1) + 1;
      const res = db
        .prepare(
          'INSERT INTO locations (name, parent_id, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(name, parentId, nextSortOrder, nowTs, nowTs);
      return {
        id: Number(res.lastInsertRowid),
        name,
        parent_id: parentId,
        sort_order: nextSortOrder
      };
    });
  }

  public updateLocation(
    id: number,
    patch: { readonly name?: string; readonly parent_id?: number | null },
    nowTs: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): LocationRecord {
    const db = this.requireConn();
    return runInImmediateTx(db, () => {
      const current = db
        .prepare('SELECT id, name, parent_id, sort_order FROM locations WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined;
      if (!current) {
        throw new LocationMutationError('not_found', `Location ${String(id)} not found`);
      }
      const nextName =
        patch.name !== undefined ? normalizeLocationName(patch.name) : asText(current.name);
      const currentParentId = intOrNull(current.parent_id);
      const nextParentId = patch.parent_id !== undefined ? patch.parent_id : currentParentId;

      if (nextParentId !== null) {
        const parentRow = db.prepare('SELECT id FROM locations WHERE id = ?').get(nextParentId) as
          | { id?: number }
          | undefined;
        if (!parentRow) {
          throw new LocationMutationError(
            'not_found',
            `Parent location ${String(nextParentId)} not found`
          );
        }
      }
      const all = this.listLocations();
      if (wouldCreateLocationCycle(all, id, nextParentId)) {
        throw new LocationMutationError(
          'invalid',
          'Cannot move a location inside itself or one of its descendants'
        );
      }
      const dup = db
        .prepare(
          'SELECT id FROM locations WHERE id != ? AND COALESCE(parent_id, 0) = COALESCE(?, 0) AND LOWER(name) = LOWER(?)'
        )
        .get(id, nextParentId, nextName) as { id?: number } | undefined;
      if (dup) {
        throw new LocationMutationError(
          'conflict',
          `Location "${nextName}" already exists under the selected parent`
        );
      }
      let nextSortOrder = Number(current.sort_order ?? 0);
      if (nextParentId !== currentParentId) {
        const maxRow = db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM locations WHERE COALESCE(parent_id, 0) = COALESCE(?, 0)'
          )
          .get(nextParentId) as { max_order?: number } | undefined;
        nextSortOrder = Number(maxRow?.max_order ?? -1) + 1;
      }
      db.prepare(
        'UPDATE locations SET name = ?, parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?'
      ).run(nextName, nextParentId, nextSortOrder, nowTs, id);
      return {
        id,
        name: nextName,
        parent_id: nextParentId,
        sort_order: nextSortOrder
      };
    });
  }

  public deleteLocation(
    id: number,
    nowTs: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DeleteLocationResult {
    const db = this.requireConn();
    return runInImmediateTx(db, () => {
      const current = db.prepare('SELECT id, parent_id FROM locations WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (!current) {
        throw new LocationMutationError('not_found', `Location ${String(id)} not found`);
      }
      const fallbackParentId = intOrNull(current.parent_id);
      const childConflict = db
        .prepare(
          `SELECT c.name AS name
           FROM locations c
           JOIN locations s
             ON s.id != ?
            AND s.id != c.id
            AND COALESCE(s.parent_id, 0) = COALESCE(?, 0)
            AND LOWER(s.name) = LOWER(c.name)
           WHERE c.parent_id = ?
           LIMIT 1`
        )
        .get(id, fallbackParentId, id) as { name?: string } | undefined;
      if (childConflict?.name) {
        throw new LocationMutationError(
          'conflict',
          `Cannot delete location: child "${childConflict.name}" conflicts with an existing sibling at the parent level`
        );
      }
      const reparentRes = db
        .prepare('UPDATE locations SET parent_id = ?, updated_at = ? WHERE parent_id = ?')
        .run(fallbackParentId, nowTs, id);
      const clearNodesRes = db
        .prepare(
          'UPDATE node_overrides SET location_id = NULL, updated_at = ? WHERE location_id = ?'
        )
        .run(nowTs, id);
      db.prepare('DELETE FROM locations WHERE id = ?').run(id);
      return {
        reparented_children: Number(reparentRes.changes),
        cleared_nodes: Number(clearNodesRes.changes)
      };
    });
  }

  public setNodeLocation(
    nodeId: string,
    locationId: number | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    return runInImmediateTx(db, () => {
      if (locationId !== null) {
        const exists = db.prepare('SELECT id FROM locations WHERE id = ?').get(locationId) as
          | { id?: number }
          | undefined;
        if (!exists) {
          throw new LocationMutationError('not_found', `Location ${String(locationId)} not found`);
        }
      }
      if (!canWriteNullableOverride(db, validId, locationId === null)) {
        return null;
      }
      db.prepare(
        `INSERT INTO node_overrides (node_id, location_id, saved, alert_mode, detect_intruders, wol_enabled, ignore_label_drift, updated_at)
         VALUES (?, ?, 0, 'normal', 0, 0, 0, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           location_id = excluded.location_id,
           updated_at = excluded.updated_at`
      ).run(validId, locationId, updatedAt);
      return this.getNodeOverride(validId);
    });
  }

  public getPortAnchors(): DbPortAnchor[] {
    const db = this.requireConn();
    const rows = db
      .prepare(
        `SELECT mac, switch_id, if_index, port_label, last_fdb_ts, last_speed_mbps, updated_at
         FROM port_anchors
         ORDER BY mac`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      mac: asText(r.mac),
      switch_id: asText(r.switch_id),
      if_index: Number(r.if_index ?? 0),
      port_label: strOrNull(r.port_label),
      last_fdb_ts: Number(r.last_fdb_ts ?? 0),
      last_speed_mbps: numOrNull(r.last_speed_mbps),
      updated_at: Number(r.updated_at ?? 0)
    }));
  }

  private upsertRowsInTx<T>(
    rows: readonly T[],
    sql: string,
    mapArgs: (row: T) => readonly SQLInputValue[]
  ): void {
    if (rows.length === 0) return;
    const db = this.requireConn();
    const stmt = db.prepare(sql);
    runInImmediateTx(db, () => {
      for (const r of rows) {
        stmt.run(...mapArgs(r));
      }
    });
  }

  public upsertPortAnchors(rows: readonly DbPortAnchor[]): void {
    this.upsertRowsInTx(
      rows,
      `INSERT INTO port_anchors (mac, switch_id, if_index, port_label, last_fdb_ts, last_speed_mbps, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mac) DO UPDATE SET
         switch_id = excluded.switch_id,
         if_index = excluded.if_index,
         port_label = excluded.port_label,
         last_fdb_ts = excluded.last_fdb_ts,
         last_speed_mbps = excluded.last_speed_mbps,
         updated_at = excluded.updated_at`,
      (r) => [
        r.mac,
        r.switch_id,
        r.if_index,
        r.port_label,
        r.last_fdb_ts,
        r.last_speed_mbps,
        r.updated_at
      ]
    );
  }

  public deletePortAnchor(mac: string): boolean {
    const db = this.requireConn();
    const res = db.prepare('DELETE FROM port_anchors WHERE mac = ?').run(mac);
    return Number(res.changes) > 0;
  }

  public pruneStalePortAnchors(cutoffTs: number, protectedMacs: ReadonlySet<string>): number {
    const db = this.requireConn();
    const candidates = db
      .prepare('SELECT mac FROM port_anchors WHERE last_fdb_ts < ?')
      .all(cutoffTs) as Array<{ mac?: unknown }>;
    const toDelete = candidates
      .map((r) => asText(r.mac))
      .filter((mac) => mac.length > 0 && !protectedMacs.has(mac));
    if (toDelete.length === 0) return 0;
    const del = db.prepare('DELETE FROM port_anchors WHERE mac = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const mac of toDelete) del.run(mac);
      db.exec('COMMIT');
      return toDelete.length;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public deleteNodeOverride(nodeId: string): boolean {
    const db = this.requireConn();
    const res = db.prepare('DELETE FROM node_overrides WHERE node_id = ?').run(nodeId);
    return Number(res.changes) > 0;
  }

  public getNodeIdentities(): DbNodeIdentity[] {
    const db = this.requireConn();
    const rows = db
      .prepare(
        `SELECT id_type, id_value, node_id, source, updated_at
         FROM node_identities
         ORDER BY id_type, id_value`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const idTypeRaw = asText(r.id_type);
      if (idTypeRaw !== 'mac' && idTypeRaw !== 'serial') {
        throw new Error(`Invalid node_identities.id_type in SQLite: ${idTypeRaw}`);
      }
      const sourceRaw = asText(r.source);
      if (sourceRaw !== 'auto' && sourceRaw !== 'manual') {
        throw new Error(`Invalid node_identities.source in SQLite: ${sourceRaw}`);
      }
      return {
        id_type: idTypeRaw,
        id_value: asText(r.id_value),
        node_id: asText(r.node_id),
        source: sourceRaw,
        updated_at: Number(r.updated_at ?? 0)
      };
    });
  }

  public upsertNodeIdentities(rows: readonly DbNodeIdentity[]): void {
    this.upsertRowsInTx(
      rows,
      `INSERT INTO node_identities (id_type, id_value, node_id, source, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id_type, id_value) DO UPDATE SET
         node_id = excluded.node_id,
         source = excluded.source,
         updated_at = excluded.updated_at
       WHERE node_identities.source = 'auto' OR excluded.source = 'manual'`,
      (r) => [r.id_type, r.id_value, r.node_id, r.source, r.updated_at]
    );
  }

  public deleteNodeIdentity(idType: IdentityType, idValue: string): boolean {
    const db = this.requireConn();
    const res = db
      .prepare('DELETE FROM node_identities WHERE id_type = ? AND id_value = ?')
      .run(idType, idValue);
    return Number(res.changes) > 0;
  }

  public deleteNodeIdentitiesForNode(nodeId: string): number {
    const db = this.requireConn();
    const res = db.prepare('DELETE FROM node_identities WHERE node_id = ?').run(nodeId);
    return Number(res.changes);
  }

  public linkNodeIdentityWithMerge(
    targetNodeId: string,
    secondaryMac: string,
    nowTs: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): void {
    const validTargetId = assertValidNodeId(targetNodeId);
    const secondaryId = canonicalEndpointId(secondaryMac);
    const normMac = secondaryId.slice('dev:'.length);
    const db = this.requireConn();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO node_identities (id_type, id_value, node_id, source, updated_at)
         VALUES ('mac', ?, ?, 'manual', ?)
         ON CONFLICT(id_type, id_value) DO UPDATE SET
           node_id = excluded.node_id,
           source = excluded.source,
           updated_at = excluded.updated_at`
      ).run(normMac, validTargetId, nowTs);

      const targetRow = db
        .prepare(`${NODE_OVERRIDE_SELECT} WHERE node_id = ?`)
        .get(validTargetId) as Record<string, unknown> | undefined;
      const secondaryRow = db
        .prepare(`${NODE_OVERRIDE_SELECT} WHERE node_id = ?`)
        .get(secondaryId) as Record<string, unknown> | undefined;

      if (secondaryRow) {
        const rowsToMerge = targetRow ? [targetRow, secondaryRow] : [secondaryRow];
        const merged = mergeOverrideRows(rowsToMerge);
        db.prepare(
          `INSERT OR REPLACE INTO node_overrides
           (node_id, display_name, name_source, node_kind, icon_kind, hypervisor_name, notes, location_id, device_profile_id,
            approved_host_description, saved, alert_mode, detect_intruders, wol_enabled, ignore_label_drift, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          validTargetId,
          merged.display_name,
          merged.name_source,
          merged.node_kind,
          merged.icon_kind,
          merged.hypervisor_name,
          merged.notes,
          merged.location_id,
          merged.device_profile_id,
          merged.approved_host_description,
          merged.saved,
          merged.alert_mode,
          merged.detect_intruders,
          merged.wol_enabled,
          merged.ignore_label_drift,
          Math.max(merged.updated_at, nowTs)
        );
        db.prepare('DELETE FROM node_overrides WHERE node_id = ?').run(secondaryId);
      }

      mergeTelegramNodeIdentityInTx(db, secondaryId, validTargetId);
      db.prepare('DELETE FROM offline_nodes WHERE node_id = ?').run(secondaryId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public getOuiCache(): { entries: Map<string, string>; updatedAt: number | null } {
    const db = this.requireConn();
    const rows = db.prepare('SELECT prefix, vendor FROM oui_cache').all() as Array<
      Record<string, unknown>
    >;
    const entries = new Map<string, string>();
    for (const r of rows) {
      entries.set(asText(r.prefix), asText(r.vendor));
    }
    const meta = this.getMeta('oui_updated_at');
    const updatedAt = meta && /^\d+$/.test(meta) ? Number.parseInt(meta, 10) : null;
    return { entries, updatedAt };
  }

  public replaceOuiCache(entries: ReadonlyMap<string, string>, updatedAt: number): void {
    if (!entries.size) return;
    const db = this.requireConn();
    const insert = db.prepare('INSERT INTO oui_cache (prefix, vendor) VALUES (?, ?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM oui_cache');
      for (const [prefix, vendor] of entries) {
        insert.run(prefix, vendor);
      }
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('oui_updated_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(String(updatedAt));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public getMeta(key: string, defaultValue: string | null = null): string | null {
    const db = this.requireConn();
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    if (!row || row.value === null || row.value === undefined) return defaultValue;
    return asText(row.value);
  }

  public getOfflineNodes(): Map<string, DbOfflineNode> {
    const db = this.requireConn();
    const rows = db
      .prepare(
        `SELECT node_id, name, node_type, ip, mac, vendor, parent_id, parent_label, last_band,
                last_online_ts, offline_since_ts
         FROM offline_nodes`
      )
      .all() as Array<Record<string, unknown>>;
    const out = new Map<string, DbOfflineNode>();
    for (const r of rows) {
      if (typeof r.node_id !== 'string' || !r.node_id.trim()) continue;
      out.set(r.node_id, {
        node_id: r.node_id,
        name: typeof r.name === 'string' ? r.name : r.node_id,
        node_type: typeof r.node_type === 'string' ? r.node_type : 'host',
        ip: strOrNull(r.ip),
        mac: strOrNull(r.mac),
        vendor: strOrNull(r.vendor),
        parent_id: strOrNull(r.parent_id),
        parent_label: strOrNull(r.parent_label),
        last_band: strOrNull(r.last_band),
        last_online_ts: Number(r.last_online_ts ?? 0),
        offline_since_ts: Number(r.offline_since_ts ?? 0)
      });
    }
    return out;
  }

  public recordOfflineNode(entry: DbOfflineNode): void {
    const validId = assertValidNodeId(entry.node_id);
    const db = this.requireConn();
    // INSERT OR IGNORE preserves the original offline_since_ts & last_online_ts on repeat calls.
    db.prepare(
      `INSERT OR IGNORE INTO offline_nodes
       (node_id, name, node_type, ip, mac, vendor, parent_id, parent_label, last_band, last_online_ts, offline_since_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      validId,
      entry.name,
      entry.node_type,
      entry.ip,
      entry.mac,
      entry.vendor,
      entry.parent_id,
      entry.parent_label,
      entry.last_band,
      entry.last_online_ts,
      entry.offline_since_ts
    );
  }

  public resetOfflineSinceTs(nodeId: string, nowTs: number): void {
    const validId = assertValidNodeId(nodeId);
    const db = this.requireConn();
    db.prepare('UPDATE offline_nodes SET offline_since_ts = ? WHERE node_id = ?').run(
      nowTs,
      validId
    );
  }

  public clearOfflineNodes(nodeIds: readonly string[]): void {
    if (!nodeIds.length) return;
    const db = this.requireConn();
    const del = db.prepare('DELETE FROM offline_nodes WHERE node_id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of nodeIds) del.run(id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public pruneExpiredOfflineNodes(
    retentionHours: number,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): number {
    const db = this.requireConn();
    db.exec('BEGIN IMMEDIATE');
    try {
      const notRetainedClause = `NOT EXISTS (
        SELECT 1 FROM node_overrides o
        WHERE o.node_id = offline_nodes.node_id
          AND (o.saved = 1 OR o.alert_mode = 'critical')
      )`;
      const res =
        retentionHours <= 0
          ? db.prepare(`DELETE FROM offline_nodes WHERE ${notRetainedClause}`).run()
          : db
              .prepare(
                `DELETE FROM offline_nodes WHERE offline_since_ts < ? AND ${notRetainedClause}`
              )
              .run(nowSec - retentionHours * SECONDS_PER_HOUR);
      db.exec('COMMIT');
      return Number(res.changes);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public setMeta(key: string, value: string): void {
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(key, value);
  }

  public setMetaBatch(entries: ReadonlyArray<readonly [string, string | null]>): void {
    if (entries.length === 0) return;
    const db = this.requireConn();
    const upsert = db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    const del = db.prepare('DELETE FROM meta WHERE key = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [key, value] of entries) {
        if (value === null) del.run(key);
        else upsert.run(key, value);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  private static readonly RUNTIME_SNAPSHOT_META_KEY = 'runtime_snapshot_v1';

  public loadRuntimeSnapshot(): string | null {
    return this.getMeta(MetricsDB.RUNTIME_SNAPSHOT_META_KEY);
  }

  public saveRuntimeSnapshot(json: string): void {
    this.setMeta(MetricsDB.RUNTIME_SNAPSHOT_META_KEY, json);
  }

  public clearRuntimeSnapshot(): void {
    const db = this.requireConn();
    db.prepare('DELETE FROM meta WHERE key = ?').run(MetricsDB.RUNTIME_SNAPSHOT_META_KEY);
  }

  public insertSecurityAnomalyLog(entry: InsertSecurityAnomalyLogInput, maxRows?: number): number {
    return insertSecurityAnomalyLog(this.requireConn(), entry, maxRows);
  }

  public querySecurityAnomalyLogs(
    filter?: QuerySecurityAnomalyLogsFilter,
    maxRows?: number
  ): ReturnType<typeof querySecurityAnomalyLogs> {
    return querySecurityAnomalyLogs(this.requireConn(), filter, maxRows);
  }

  public clearSecurityAnomalyLogs(): number {
    return clearSecurityAnomalyLogs(this.requireConn());
  }

  public loadOpenActivityIntervals(): ReturnType<typeof loadOpenActivityIntervals> {
    return loadOpenActivityIntervals(this.requireConn());
  }

  public recordActivityTransition(nodeId: string, state: 'up' | 'down', nowTs: number): void {
    recordActivityTransition(this.requireConn(), nodeId, state, nowTs);
  }

  public closeOpenActivityInterval(nodeId: string, nowTs: number): number {
    return closeOpenActivityInterval(this.requireConn(), nodeId, nowTs);
  }

  public queryActivityIntervals(
    nodeId: string,
    fromTs: number,
    toTs: number
  ): ReturnType<typeof queryActivityIntervals> {
    return queryActivityIntervals(this.requireConn(), nodeId, fromTs, toTs);
  }

  public pruneClosedActivityIntervals(cutoffTs: number): number {
    return pruneClosedActivityIntervals(this.requireConn(), cutoffTs);
  }

  public insertTelegramSendLog(entry: InsertTelegramSendLogInput, maxRows?: number): number {
    return insertTelegramSendLog(this.requireConn(), entry, maxRows);
  }

  public queryTelegramSendLogs(
    filter: QueryTelegramSendLogsFilter,
    isAdmin: boolean,
    maxRows?: number
  ): ReturnType<typeof queryTelegramSendLogs> {
    return queryTelegramSendLogs(this.requireConn(), filter, isAdmin, maxRows);
  }

  public clearTelegramSendLogs(): number {
    return clearTelegramSendLogs(this.requireConn());
  }

  public insertCredentialAuditLog(entry: InsertCredentialAuditInput): void {
    insertCredentialAuditLog(this.requireConn(), entry);
  }

  public queryCredentialAuditLogs(
    filter: CredentialAuditFilter
  ): ReturnType<typeof queryCredentialAuditLogs> {
    return queryCredentialAuditLogs(this.requireConn(), filter);
  }

  public pruneCredentialAuditLogs(maxRows: number): number {
    return pruneCredentialAuditLogs(this.requireConn(), maxRows);
  }

  /**
   * Creates a consistent standalone SQLite backup snapshot via `VACUUM INTO`.
   * Safe to run while WAL mode is active without blocking concurrent readers.
   */
  public createBackupSnapshot(destPath: string): void {
    if (destPath.includes('\0')) {
      throw new Error('Invalid backup destination path');
    }
    const dir = dirname(destPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const escaped = destPath.replaceAll("'", "''");
    this.requireConn().exec(`VACUUM INTO '${escaped}'`);
    chmodSync(destPath, 0o600);
  }

  /** Returns the primary SQLite connection handle for inline read helpers and tests. */
  public getConnection(): Database {
    return this.requireConn();
  }

  private requireConn(): Database {
    if (!this.conn) {
      throw new Error('MetricsDB is not open');
    }
    return this.conn;
  }
}
