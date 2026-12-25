/**
 * SQLite metrics, camera history, node overrides, OUI cache, and UI metadata store.
 * Uses native Node.js 26 `node:sqlite` (`Database` — no deprecated `*Sync` aliases).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'node:sqlite';

import { type DeviceKind, isDeviceKind } from '../shared/deviceKinds.ts';
import { numOrNull } from '../shared/format.ts';
import { asText } from '../shared/normalize.ts';
import { type AlertMode, isAlertMode } from '../shared/types.ts';

const SECONDS_PER_DAY = 86400;
const SECONDS_PER_HOUR = 3600;
const HISTORY_BUCKET_SECONDS = 300;
const BUSY_TIMEOUT_MS = 5000;
export const SCHEMA_VERSION = 3;

const DROP_ALL_TABLES_SQL = `
DROP TABLE IF EXISTS router_samples;
DROP TABLE IF EXISTS interface_samples;
DROP TABLE IF EXISTS nvr_camera_state;
DROP TABLE IF EXISTS device_samples;
DROP TABLE IF EXISTS node_overrides;
DROP TABLE IF EXISTS oui_cache;
DROP TABLE IF EXISTS meta;
DROP TABLE IF EXISTS offline_nodes;
`;

function parseAlertMode(raw: unknown): AlertMode {
  if (isAlertMode(raw)) return raw;
  throw new Error(`Invalid alert_mode in node_overrides: ${String(raw)}`);
}

export type InterfaceSampleRow = readonly [
  ts: number,
  device: string,
  ifName: string,
  status: string,
  speedMbps: number | null,
  rxMbps: number | null,
  txMbps: number | null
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
  readonly node_kind: string | null;
  readonly icon_kind: DeviceKind | null;
  readonly hypervisor_name: string | null;
  readonly notes: string | null;
  readonly saved: boolean;
  readonly alert_mode: AlertMode;
  readonly detect_intruders: boolean;
  readonly updated_at: number;
}

const MAX_NODE_ID_LEN = 256;
const MAX_NODE_ALIAS_RAW_LEN = 256;
const MAX_NODE_ALIAS_LEN = 128;
const ASCII_SPACE_CODE = 32;
const ASCII_DEL_CODE = 127;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < ASCII_SPACE_CODE || code === ASCII_DEL_CODE) return true;
  }
  return false;
}

export function normalizeNodeAlias(alias: string | null): string | null {
  if (alias === null) return null;
  if (hasControlChar(alias)) {
    throw new Error('Invalid node alias: control characters are not allowed');
  }
  if (alias.length > MAX_NODE_ALIAS_RAW_LEN) {
    throw new Error('Invalid node alias: exceeds maximum length');
  }
  const trimmed = alias.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_NODE_ALIAS_LEN) {
    throw new Error(`Invalid node alias: maximum ${String(MAX_NODE_ALIAS_LEN)} characters`);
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

export interface HistorySampleRouter {
  readonly ts: number;
  readonly cpu_pct_avg: number | null;
  readonly cpu_pct_max: number | null;
  readonly mem_used_pct_avg: number | null;
  readonly temp_c_avg: number | null;
  readonly temp_c_max: number | null;
}

export interface HistorySampleWan {
  readonly ts: number;
  readonly rx_mbps_avg: number | null;
  readonly tx_mbps_avg: number | null;
  readonly rx_mbps_max: number | null;
  readonly tx_mbps_max: number | null;
}

export interface HistorySamplePort {
  readonly ts: number;
  readonly rx_mbps_avg: number | null;
  readonly tx_mbps_avg: number | null;
}

export interface DbHistoryPayload {
  readonly bucket_seconds: number;
  readonly hours: number;
  readonly router: HistorySampleRouter[];
  readonly wans: Map<string, HistorySampleWan[]>;
  readonly devices: Map<string, HistorySampleRouter[]>;
  readonly switch_ports: Map<string, HistorySamplePort[]>;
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
CREATE TABLE IF NOT EXISTS node_overrides (
  node_id TEXT PRIMARY KEY,
  display_name TEXT,
  node_kind TEXT,
  icon_kind TEXT,
  hypervisor_name TEXT,
  notes TEXT,
  saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
  alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored')),
  detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1)),
  updated_at INTEGER NOT NULL,
  CHECK (NOT (alert_mode = 'ignored' AND saved = 0)),
  CHECK (NOT (detect_intruders = 1 AND saved = 0))
);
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
`;

function mapRouterHistoryRow(r: Record<string, unknown>): HistorySampleRouter {
  return {
    ts: Number(r.bts ?? 0),
    cpu_pct_avg: numOrNull(r.cpu_pct_avg),
    cpu_pct_max: numOrNull(r.cpu_pct_max),
    mem_used_pct_avg: numOrNull(r.mem_used_pct_avg),
    temp_c_avg: numOrNull(r.temp_c_avg),
    temp_c_max: numOrNull(r.temp_c_max)
  };
}

function mapNodeOverrideRow(r: Record<string, unknown>): DbNodeOverride {
  if (typeof r.node_id !== 'string' || r.node_id.trim().length === 0) {
    throw new Error('node_overrides row is missing node_id');
  }
  return {
    node_id: r.node_id,
    display_name: strOrNull(r.display_name),
    node_kind: strOrNull(r.node_kind),
    icon_kind: isDeviceKind(r.icon_kind) ? r.icon_kind : null,
    hypervisor_name: strOrNull(r.hypervisor_name),
    notes: strOrNull(r.notes),
    saved: Boolean(r.saved),
    alert_mode: parseAlertMode(r.alert_mode),
    detect_intruders: Boolean(r.detect_intruders),
    updated_at: Number(r.updated_at ?? 0)
  };
}

const NODE_OVERRIDE_SELECT = `SELECT node_id, display_name, node_kind, icon_kind, hypervisor_name, notes, saved, alert_mode, detect_intruders, updated_at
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
  private stmtWanByArity = new Map<number, ReturnType<Database['prepare']>>();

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
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(String(SCHEMA_VERSION));
    };
    if (hasExistingTables && storedVersion === 2) {
      const hasOfflineNodes = tables.some((t) => t.name === 'offline_nodes');
      db.exec('BEGIN IMMEDIATE');
      try {
        if (hasOfflineNodes) {
          const cols = db.prepare('PRAGMA table_info(offline_nodes)').all() as Array<{
            name?: string;
          }>;
          if (!cols.some((c) => c.name === 'last_band')) {
            db.exec('ALTER TABLE offline_nodes ADD COLUMN last_band TEXT;');
          }
        }
        applySchema();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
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

  private sanitizeTempC(raw: number | null | undefined): number | null {
    const val = numOrNull(raw);
    return val !== null && val > 0 ? val : null;
  }

  public close(): void {
    this.stmtWriteRouter = null;
    this.stmtWriteIf = null;
    this.stmtWriteDevice = null;
    this.stmtWanByArity.clear();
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

  public writeRouterSample(
    ts: number,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null = null
  ): void {
    const db = this.requireConn();
    this.stmtWriteRouter ??= db.prepare(
      'INSERT OR REPLACE INTO router_samples (ts, cpu_pct, mem_used_pct, uptime_sec, temp_c) VALUES (?, ?, ?, ?, ?)'
    );
    this.stmtWriteRouter.run(ts, cpuPct, memUsedPct, uptimeSec, this.sanitizeTempC(tempC));
  }

  public writeInterfaceSamples(rows: readonly InterfaceSampleRow[]): void {
    if (!rows.length) return;
    const db = this.requireConn();
    this.stmtWriteIf ??= db.prepare(
      `INSERT OR REPLACE INTO interface_samples
         (ts, device, if_name, status, speed_mbps, rx_mbps, tx_mbps)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        this.stmtWriteIf.run(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public writeDeviceSample(
    ts: number,
    device: string,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null = null
  ): void {
    const db = this.requireConn();
    this.stmtWriteDevice ??= db.prepare(
      'INSERT OR REPLACE INTO device_samples (ts, device, cpu_pct, mem_used_pct, uptime_sec, temp_c) VALUES (?, ?, ?, ?, ?, ?)'
    );
    this.stmtWriteDevice.run(ts, device, cpuPct, memUsedPct, uptimeSec, this.sanitizeTempC(tempC));
  }

  public cleanupOld(
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000),
    retentionDaysOverride?: number
  ): number {
    const db = this.requireConn();
    const days = retentionDaysOverride ?? this.retentionDays;
    const cutoff = nowSec - days * SECONDS_PER_DAY;
    const r1 = db.prepare('DELETE FROM router_samples WHERE ts < ?').run(cutoff);
    const r2 = db.prepare('DELETE FROM interface_samples WHERE ts < ?').run(cutoff);
    const r3 = db.prepare('DELETE FROM device_samples WHERE ts < ?').run(cutoff);
    return Number(r1.changes) + Number(r2.changes) + Number(r3.changes);
  }

  public updateAndGetCameraHistory(
    ts: number,
    cameras: readonly CameraStateInput[]
  ): Map<string, CameraHistoryEntry> {
    const out = new Map<string, CameraHistoryEntry>();
    if (!cameras.length) return out;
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
    const rows = db
      .prepare('SELECT camera_id, name, ever_online, last_online_ts FROM nvr_camera_state')
      .all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      if (typeof r.camera_id !== 'string' || r.camera_id.trim().length === 0) {
        throw new Error('nvr_camera_state row is missing camera_id');
      }
      const id = r.camera_id;
      out.set(id, {
        name: strOrNull(r.name),
        ever_online: Boolean(r.ever_online),
        last_online_ts: numOrNull(r.last_online_ts)
      });
    }
    return out;
  }

  public getHistory(
    hours: number,
    wanIfaces: readonly string[],
    routerDevice = 'router',
    switchDevice = 'switch',
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbHistoryPayload {
    const db = this.requireConn();
    const since = nowSec - hours * SECONDS_PER_HOUR;

    const routerRows = db
      .prepare(
        `SELECT (ts / ?) * ? AS bts,
                ROUND(AVG(cpu_pct), 2) AS cpu_pct_avg,
                ROUND(MAX(cpu_pct), 2) AS cpu_pct_max,
                ROUND(AVG(mem_used_pct), 2) AS mem_used_pct_avg,
                ROUND(AVG(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_avg,
                ROUND(MAX(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_max
         FROM router_samples
         WHERE ts >= ?
         GROUP BY bts
         ORDER BY bts ASC`
      )
      .all(HISTORY_BUCKET_SECONDS, HISTORY_BUCKET_SECONDS, since) as Array<Record<string, unknown>>;

    const router: HistorySampleRouter[] = routerRows.map((r) => mapRouterHistoryRow(r));

    const wans = new Map<string, HistorySampleWan[]>();
    if (wanIfaces.length > 0) {
      for (const ifName of wanIfaces) wans.set(ifName, []);
      let wanStmt = this.stmtWanByArity.get(wanIfaces.length);
      if (!wanStmt) {
        const placeholders = wanIfaces.map(() => '?').join(', ');
        wanStmt = db.prepare(
          `SELECT if_name,
                  (ts / ?) * ? AS bts,
                  ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
                  ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg,
                  ROUND(MAX(rx_mbps), 2) AS rx_mbps_max,
                  ROUND(MAX(tx_mbps), 2) AS tx_mbps_max
           FROM interface_samples
           WHERE device = ? AND if_name IN (${placeholders}) AND ts >= ?
           GROUP BY if_name, bts
           ORDER BY if_name ASC, bts ASC`
        );
        this.stmtWanByArity.set(wanIfaces.length, wanStmt);
      }
      const rows = wanStmt.all(
        HISTORY_BUCKET_SECONDS,
        HISTORY_BUCKET_SECONDS,
        routerDevice,
        ...wanIfaces,
        since
      ) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const ifName = asText(r.if_name);
        const list = wans.get(ifName);
        if (!list) continue;
        list.push({
          ts: Number(r.bts ?? 0),
          rx_mbps_avg: numOrNull(r.rx_mbps_avg),
          tx_mbps_avg: numOrNull(r.tx_mbps_avg),
          rx_mbps_max: numOrNull(r.rx_mbps_max),
          tx_mbps_max: numOrNull(r.tx_mbps_max)
        });
      }
    }

    const devRows = db
      .prepare(
        `SELECT device,
                (ts / ?) * ? AS bts,
                ROUND(AVG(cpu_pct), 2) AS cpu_pct_avg,
                ROUND(MAX(cpu_pct), 2) AS cpu_pct_max,
                ROUND(AVG(mem_used_pct), 2) AS mem_used_pct_avg,
                ROUND(AVG(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_avg,
                ROUND(MAX(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_max
         FROM device_samples
         WHERE ts >= ?
         GROUP BY device, bts
         ORDER BY device ASC, bts ASC`
      )
      .all(HISTORY_BUCKET_SECONDS, HISTORY_BUCKET_SECONDS, since) as Array<Record<string, unknown>>;
    const devices = new Map<string, HistorySampleRouter[]>();
    for (const r of devRows) {
      const dev = asText(r.device);
      const list = devices.get(dev) ?? [];
      list.push(mapRouterHistoryRow(r));
      devices.set(dev, list);
    }

    const swRows = db
      .prepare(
        `SELECT if_name,
                (ts / ?) * ? AS bts,
                ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
                ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg
         FROM interface_samples
         WHERE device = ? AND ts >= ?
         GROUP BY if_name, bts
         ORDER BY if_name ASC, bts ASC`
      )
      .all(HISTORY_BUCKET_SECONDS, HISTORY_BUCKET_SECONDS, switchDevice, since) as Array<
      Record<string, unknown>
    >;
    const switchPorts = new Map<string, HistorySamplePort[]>();
    for (const r of swRows) {
      const ifName = asText(r.if_name);
      const list = switchPorts.get(ifName) ?? [];
      list.push({
        ts: Number(r.bts ?? 0),
        rx_mbps_avg: numOrNull(r.rx_mbps_avg),
        tx_mbps_avg: numOrNull(r.tx_mbps_avg)
      });
      switchPorts.set(ifName, list);
    }

    return {
      bucket_seconds: HISTORY_BUCKET_SECONDS,
      hours,
      router,
      wans,
      devices,
      switch_ports: switchPorts
    };
  }

  public getSwitchPortHistoryAll(
    hours: number,
    deviceIds: readonly string[],
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): Map<string, Map<string, HistorySamplePort[]>> {
    const out = new Map<string, Map<string, HistorySamplePort[]>>();
    if (!deviceIds.length) return out;
    const db = this.requireConn();
    const since = nowSec - hours * SECONDS_PER_HOUR;
    const placeholders = deviceIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT device,
                if_name,
                (ts / ?) * ? AS bts,
                ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
                ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg
         FROM interface_samples
         WHERE device IN (${placeholders}) AND ts >= ?
         GROUP BY device, if_name, bts
         ORDER BY device ASC, if_name ASC, bts ASC`
      )
      .all(HISTORY_BUCKET_SECONDS, HISTORY_BUCKET_SECONDS, ...deviceIds, since) as Array<
      Record<string, unknown>
    >;

    const activeKeys = new Set<string>();
    const grouped = new Map<string, HistorySamplePort[]>();
    for (const r of rows) {
      const dev = asText(r.device);
      const ifName = asText(r.if_name);
      const rx = numOrNull(r.rx_mbps_avg);
      const tx = numOrNull(r.tx_mbps_avg);
      const key = `${dev}\u0000${ifName}`;
      if ((rx ?? 0) > 0 || (tx ?? 0) > 0) activeKeys.add(key);
      const list = grouped.get(key) ?? [];
      list.push({ ts: Number(r.bts ?? 0), rx_mbps_avg: rx, tx_mbps_avg: tx });
      grouped.set(key, list);
    }

    for (const [key, list] of grouped) {
      if (!activeKeys.has(key)) continue;
      const sepIdx = key.indexOf('\u0000');
      const dev = key.slice(0, sepIdx);
      const ifName = key.slice(sepIdx + 1);
      let devMap = out.get(dev);
      if (!devMap) {
        devMap = new Map<string, HistorySamplePort[]>();
        out.set(dev, devMap);
      }
      devMap.set(ifName, list);
    }
    return out;
  }

  private findNodeOverride(nodeId: string): DbNodeOverride | undefined {
    const db = this.requireConn();
    const row = db.prepare(`${NODE_OVERRIDE_SELECT} WHERE node_id = ?`).get(nodeId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapNodeOverrideRow(row) : undefined;
  }

  private getNodeOverride(nodeId: string): DbNodeOverride {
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

  public setNodeHypervisor(
    nodeId: string,
    hypervisorName: string | null,
    notes: string | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const validId = assertValidNodeId(nodeId);
    const normHv = normalizeNodeAlias(hypervisorName);
    const normNotes = normalizeNodeAlias(notes);
    const db = this.requireConn();
    if (normHv === null && normNotes === null) {
      const existing = db.prepare('SELECT 1 FROM node_overrides WHERE node_id = ?').get(validId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) return null;
    }
    db.prepare(
      `INSERT INTO node_overrides (node_id, hypervisor_name, notes, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         hypervisor_name = excluded.hypervisor_name,
         notes = excluded.notes,
         updated_at = excluded.updated_at`
    ).run(validId, normHv, normNotes, updatedAt);
    return this.getNodeOverride(validId);
  }

  public setNodeAlias(
    nodeId: string,
    alias: string | null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): DbNodeOverride | null {
    const validId = assertValidNodeId(nodeId);
    const normalized = normalizeNodeAlias(alias);
    const db = this.requireConn();
    if (normalized === null) {
      const existing = db.prepare('SELECT 1 FROM node_overrides WHERE node_id = ?').get(validId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) return null;
    }
    db.prepare(
      `INSERT INTO node_overrides (node_id, display_name, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         display_name = excluded.display_name,
         updated_at = excluded.updated_at`
    ).run(validId, normalized, updatedAt);
    return this.getNodeOverride(validId);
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

  public deleteNodeOverride(nodeId: string): boolean {
    const db = this.requireConn();
    const res = db.prepare('DELETE FROM node_overrides WHERE node_id = ?').run(nodeId);
    return Number(res.changes) > 0;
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

  private requireConn(): Database {
    if (!this.conn) {
      throw new Error('MetricsDB is not open');
    }
    return this.conn;
  }
}
