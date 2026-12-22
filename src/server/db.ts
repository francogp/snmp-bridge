/**
 * SQLite metrics, camera history, node overrides, OUI cache, and UI metadata store.
 * Uses native Node.js 26 `node:sqlite` (`Database` — no deprecated `*Sync` aliases).
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database } from 'node:sqlite';

import { asText } from '../shared/normalize.ts';

const SECONDS_PER_DAY = 86400;
const SECONDS_PER_HOUR = 3600;
const HISTORY_BUCKET_SECONDS = 300;
const BUSY_TIMEOUT_MS = 5000;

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

export interface NodeOverride {
  readonly node_id: string;
  readonly display_name: string | null;
  readonly node_kind: string | null;
  readonly notes: string | null;
  readonly updated_at: number;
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
  notes TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oui_cache (
  prefix TEXT PRIMARY KEY,
  vendor TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export class MetricsDB {
  public readonly dbPath: string;
  public readonly retentionDays: number;
  private conn: Database | null = null;

  public constructor(dbPath: string, retentionDays: number) {
    this.dbPath = dbPath;
    this.retentionDays = retentionDays;
  }

  public open(): void {
    const dir = dirname(this.dbPath);
    if (dir && dir !== '.') {
      mkdirSync(dir, { recursive: true });
    }
    const db = new Database(this.dbPath, { timeout: BUSY_TIMEOUT_MS });
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec(`PRAGMA busy_timeout=${String(BUSY_TIMEOUT_MS)};`);
    db.exec('PRAGMA synchronous=NORMAL;');
    db.exec(SCHEMA_SQL);
    this.ensureColumn(db, 'router_samples', 'temp_c', 'REAL');
    this.ensureColumn(db, 'device_samples', 'temp_c', 'REAL');
    this.conn = db;
  }

  private ensureColumn(
    db: Database,
    table: 'router_samples' | 'device_samples',
    column: 'temp_c',
    ddlType: 'REAL'
  ): void {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
    }
  }

  private sanitizeTempC(raw: number | null | undefined): number | null {
    const val = numOrNull(raw);
    return val !== null && val > 0 ? val : null;
  }

  public close(): void {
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
    db.prepare(
      'INSERT OR REPLACE INTO router_samples (ts, cpu_pct, mem_used_pct, uptime_sec, temp_c) VALUES (?, ?, ?, ?, ?)'
    ).run(ts, cpuPct, memUsedPct, uptimeSec, this.sanitizeTempC(tempC));
  }

  public writeInterfaceSamples(rows: readonly InterfaceSampleRow[]): void {
    if (!rows.length) return;
    const db = this.requireConn();
    const stmt = db.prepare(
      `INSERT OR REPLACE INTO interface_samples
         (ts, device, if_name, status, speed_mbps, rx_mbps, tx_mbps)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        stmt.run(r[0], r[1], r[2], r[3], r[4], r[5], r[6]);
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
    db.prepare(
      'INSERT OR REPLACE INTO device_samples (ts, device, cpu_pct, mem_used_pct, uptime_sec, temp_c) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(ts, device, cpuPct, memUsedPct, uptimeSec, this.sanitizeTempC(tempC));
  }

  public cleanupOld(
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): number {
    const db = this.requireConn();
    const cutoff = nowSec - this.retentionDays * SECONDS_PER_DAY;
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

    const router: HistorySampleRouter[] = routerRows.map((r) => ({
      ts: Number(r.bts ?? 0),
      cpu_pct_avg: numOrNull(r.cpu_pct_avg),
      cpu_pct_max: numOrNull(r.cpu_pct_max),
      mem_used_pct_avg: numOrNull(r.mem_used_pct_avg),
      temp_c_avg: numOrNull(r.temp_c_avg),
      temp_c_max: numOrNull(r.temp_c_max)
    }));

    const wanStmt = db.prepare(
      `SELECT (ts / ?) * ? AS bts,
              ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
              ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg,
              ROUND(MAX(rx_mbps), 2) AS rx_mbps_max,
              ROUND(MAX(tx_mbps), 2) AS tx_mbps_max
       FROM interface_samples
       WHERE device = ? AND if_name = ? AND ts >= ?
       GROUP BY bts
       ORDER BY bts ASC`
    );
    const wans = new Map<string, HistorySampleWan[]>();
    for (const ifName of wanIfaces) {
      const rows = wanStmt.all(
        HISTORY_BUCKET_SECONDS,
        HISTORY_BUCKET_SECONDS,
        routerDevice,
        ifName,
        since
      ) as Array<Record<string, unknown>>;
      wans.set(
        ifName,
        rows.map((r) => ({
          ts: Number(r.bts ?? 0),
          rx_mbps_avg: numOrNull(r.rx_mbps_avg),
          tx_mbps_avg: numOrNull(r.tx_mbps_avg),
          rx_mbps_max: numOrNull(r.rx_mbps_max),
          tx_mbps_max: numOrNull(r.tx_mbps_max)
        }))
      );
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
      list.push({
        ts: Number(r.bts ?? 0),
        cpu_pct_avg: numOrNull(r.cpu_pct_avg),
        cpu_pct_max: numOrNull(r.cpu_pct_max),
        mem_used_pct_avg: numOrNull(r.mem_used_pct_avg),
        temp_c_avg: numOrNull(r.temp_c_avg),
        temp_c_max: numOrNull(r.temp_c_max)
      });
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

  public getNodeOverrides(): Map<string, NodeOverride> {
    const db = this.requireConn();
    const rows = db
      .prepare('SELECT node_id, display_name, node_kind, notes, updated_at FROM node_overrides')
      .all() as Array<Record<string, unknown>>;
    const out = new Map<string, NodeOverride>();
    for (const r of rows) {
      if (typeof r.node_id !== 'string' || r.node_id.trim().length === 0) {
        throw new Error('node_overrides row is missing node_id');
      }
      const nodeId = r.node_id;
      out.set(nodeId, {
        node_id: nodeId,
        display_name: strOrNull(r.display_name),
        node_kind: strOrNull(r.node_kind),
        notes: strOrNull(r.notes),
        updated_at: Number(r.updated_at ?? 0)
      });
    }
    return out;
  }

  public upsertNodeOverride(
    nodeId: string,
    displayName: string | null = null,
    nodeKind: string | null = null,
    notes: string | null = null,
    updatedAt: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
  ): NodeOverride {
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO node_overrides (node_id, display_name, node_kind, notes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         display_name = excluded.display_name,
         node_kind = excluded.node_kind,
         notes = excluded.notes,
         updated_at = excluded.updated_at`
    ).run(nodeId, displayName, nodeKind, notes, updatedAt);
    return {
      node_id: nodeId,
      display_name: displayName,
      node_kind: nodeKind,
      notes,
      updated_at: updatedAt
    };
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

  public setMeta(key: string, value: string): void {
    const db = this.requireConn();
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(key, value);
  }

  private requireConn(): Database {
    if (!this.conn) {
      throw new Error('MetricsDB is not open');
    }
    return this.conn;
  }
}
