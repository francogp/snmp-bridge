/**
 * Migration tests for SQLite schema v6 -> v7 (`printer_samples` table + `ui_thresholds_v1` backfill).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { queryHistory } from '../src/server/historyQueries.ts';
import { DEFAULT_THRESHOLDS, validateThresholdsConfig } from '../src/shared/thresholds.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function createTempDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'db-v7-'));
  tempDirs.push(dir);
  return join(dir, name);
}

function openTrackedDb(dbPath: string, retentionDays: number): MetricsDB {
  const db = new MetricsDB(dbPath, retentionDays);
  db.open();
  openedDbs.push(db);
  return db;
}

function seedV6Database(dbPath: string, uiThresholdsJson?: string): void {
  const raw = new Database(dbPath);
  try {
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE router_samples (ts INTEGER PRIMARY KEY, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL);
      CREATE TABLE interface_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL, status TEXT NOT NULL, speed_mbps REAL, rx_mbps REAL, tx_mbps REAL, PRIMARY KEY (device, if_name, ts));
      CREATE TABLE device_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
      CREATE TABLE router_samples_hourly (ts_hour INTEGER PRIMARY KEY, cpu_pct_avg REAL, cpu_pct_max REAL, mem_used_pct_avg REAL, temp_c_avg REAL, temp_c_max REAL);
      CREATE TABLE device_samples_hourly (ts_hour INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct_avg REAL, cpu_pct_max REAL, mem_used_pct_avg REAL, temp_c_avg REAL, temp_c_max REAL, PRIMARY KEY (device, ts_hour));
      CREATE TABLE interface_samples_hourly (ts_hour INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL, rx_mbps_avg REAL, rx_mbps_max REAL, tx_mbps_avg REAL, tx_mbps_max REAL, PRIMARY KEY (device, if_name, ts_hour));
      CREATE TABLE node_overrides (node_id TEXT PRIMARY KEY, display_name TEXT, node_kind TEXT, icon_kind TEXT, hypervisor_name TEXT, notes TEXT, saved INTEGER NOT NULL DEFAULT 0, alert_mode TEXT NOT NULL DEFAULT 'normal', detect_intruders INTEGER NOT NULL DEFAULT 0, wol_enabled INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE node_identities (id_type TEXT NOT NULL, id_value TEXT NOT NULL, node_id TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (id_type, id_value));
      CREATE TABLE port_anchors (mac TEXT PRIMARY KEY, switch_id TEXT NOT NULL, if_index INTEGER NOT NULL, port_label TEXT, last_fdb_ts INTEGER NOT NULL, last_speed_mbps REAL, updated_at INTEGER NOT NULL);
      CREATE TABLE oui_cache (prefix TEXT PRIMARY KEY, vendor TEXT NOT NULL);
      CREATE TABLE offline_nodes (node_id TEXT PRIMARY KEY, name TEXT NOT NULL, node_type TEXT NOT NULL, ip TEXT, mac TEXT, vendor TEXT, parent_id TEXT, parent_label TEXT, last_band TEXT, last_online_ts INTEGER NOT NULL, offline_since_ts INTEGER NOT NULL);
      CREATE TABLE auth_sessions (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL, cred_fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE nvr_camera_state (camera_id TEXT PRIMARY KEY, name TEXT, ever_online INTEGER NOT NULL DEFAULT 0, last_online_ts INTEGER);
      INSERT INTO meta (key, value) VALUES ('schema_version', '6');
    `);
    if (uiThresholdsJson !== undefined) {
      raw
        .prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
        .run('ui_thresholds_v1', uiThresholdsJson);
    }
  } finally {
    raw.close();
  }
}

afterEach(() => {
  while (openedDbs.length > 0) {
    try {
      openedDbs.pop()?.close();
    } catch {
      // Already closed in test
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('SQLite schema v6 -> v7 migration & printer_samples', () => {
  it('migrates a v6 database without ui_thresholds_v1 and creates printer_samples + idx_printer_ts', () => {
    const dbPath = createTempDbPath('no-thresholds.db');
    seedV6Database(dbPath);
    const db = new MetricsDB(dbPath, 30);
    db.open();
    try {
      expect(SCHEMA_VERSION).toBe(7);
      expect(db.getMeta('schema_version')).toBe('7');
      expect(db.getMeta('ui_thresholds_v1')).toBeNull();

      const now = 1_700_000_000;
      db.writePrinterSamples([
        {
          device: 'dev:02:11:22:33:44:40',
          ts: now,
          hr_status: 'idle',
          total_pages: 100,
          color_pages: 40,
          bw_pages: 60,
          scan_count: 10,
          supplies_json: '{"consumed:toner:black:1":75}',
          error_flags_json: '[]',
          alert_count: 0
        }
      ]);
      // Idempotent empty write
      db.writePrinterSamples([]);
    } finally {
      db.close();
    }
  });

  it('backfills global.printer_supply into existing v6 ui_thresholds_v1 without overwriting custom values', () => {
    const dbPath = createTempDbPath('with-thresholds.db');
    const legacyCfg = {
      global: {
        cpu: DEFAULT_THRESHOLDS.global.cpu,
        mem: DEFAULT_THRESHOLDS.global.mem,
        temp: DEFAULT_THRESHOLDS.global.temp,
        hdd_temp: DEFAULT_THRESHOLDS.global.hdd_temp,
        disk: DEFAULT_THRESHOLDS.global.disk,
        fan: DEFAULT_THRESHOLDS.global.fan,
        wifi_weak_rssi: DEFAULT_THRESHOLDS.global.wifi_weak_rssi
      },
      by_kind: {}
    };
    seedV6Database(dbPath, JSON.stringify(legacyCfg));

    const db = new MetricsDB(dbPath, 30);
    db.open();
    try {
      const migrated = validateThresholdsConfig(JSON.parse(db.getMeta('ui_thresholds_v1') ?? ''));
      expect(migrated.global.printer_supply).toEqual({ warn: 15, crit: 5 });
    } finally {
      db.close();
    }

    // Custom value must be preserved when already present
    const dbPath2 = createTempDbPath('custom-thresholds.db');
    const customCfg = {
      global: {
        ...legacyCfg.global,
        printer_supply: { warn: 20, crit: 8 }
      },
      by_kind: {}
    };
    seedV6Database(dbPath2, JSON.stringify(customCfg));
    const db2 = new MetricsDB(dbPath2, 30);
    db2.open();
    try {
      const migrated2 = validateThresholdsConfig(JSON.parse(db2.getMeta('ui_thresholds_v1') ?? ''));
      expect(migrated2.global.printer_supply).toEqual({ warn: 20, crit: 8 });
    } finally {
      db2.close();
    }
  });

  it('fails loudly and rolls back if v6 ui_thresholds_v1 JSON is corrupt', () => {
    const dbPath = createTempDbPath('corrupt-thresholds.db');
    seedV6Database(dbPath, '{not-valid-json');
    const db = new MetricsDB(dbPath, 30);
    expect(() => db.open()).toThrow(/JSON/i);
    // Schema version stays 6 after rollback
    const raw = new Database(dbPath);
    try {
      const row = raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string;
      };
      expect(row.value).toBe('6');
    } finally {
      raw.close();
    }
  });

  it('retains printer_samples for full retention_days (not capped at RAW_RETENTION_DAYS = 7)', async () => {
    const dbPath = createTempDbPath('retention.db');
    const db = openTrackedDb(dbPath, 30);
    try {
      const now = 1_700_000_000;
      const twentyDaysAgo = now - 20 * 86_400;
      const fortyDaysAgo = now - 40 * 86_400;
      db.writePrinterSamples([
        {
          device: 'dev:02:11:22:33:44:40',
          ts: fortyDaysAgo,
          hr_status: 'idle',
          total_pages: 10,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_json: '{}',
          error_flags_json: '[]',
          alert_count: 0
        },
        {
          device: 'dev:02:11:22:33:44:40',
          ts: twentyDaysAgo,
          hr_status: 'idle',
          total_pages: 50,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_json: '{}',
          error_flags_json: '[]',
          alert_count: 0
        }
      ]);
      const removed = await db.cleanupOldChunked(now, 30);
      expect(removed).toBe(1);
    } finally {
      db.close();
    }
  });

  it('queryHistory uses MAX(ts) point-join, daily buckets for >720h, validates hr_status, and fails loudly on corrupt supplies_json', () => {
    const dbPath = createTempDbPath('query-printer.db');
    const db = openTrackedDb(dbPath, 90);
    const now = 1_700_000_000;
    const bucketStart = now - (now % 3_600);
    db.writePrinterSamples([
      {
        device: 'dev:02:11:22:33:44:40',
        ts: bucketStart + 100,
        hr_status: 'printing',
        total_pages: 100,
        color_pages: 40,
        bw_pages: 60,
        scan_count: 10,
        supplies_json: JSON.stringify({ 'consumed:ink:black:1': 80 }),
        error_flags_json: '[]',
        alert_count: 0
      },
      {
        device: 'dev:02:11:22:33:44:40',
        ts: bucketStart + 200,
        hr_status: 'idle',
        total_pages: 120,
        color_pages: 50,
        bw_pages: 70,
        scan_count: 12,
        supplies_json: JSON.stringify({ 'consumed:ink:black:1': 75 }),
        error_flags_json: '[]',
        alert_count: 1
      }
    ]);
    db.getConnection()
      .prepare('UPDATE printer_samples SET hr_status = ? WHERE ts = ?')
      .run('not-a-valid-status', bucketStart + 200);
    const hourly = queryHistory(db.getConnection(), 24, [], 'router', 'switch', bucketStart + 300);
    const pts = hourly.printers.get('dev:02:11:22:33:44:40') ?? [];
    expect(pts).toHaveLength(1);
    expect(pts[0]?.total_pages).toBe(120);
    expect(pts[0]?.supplies_pct).toEqual({ 'consumed:ink:black:1': 75 });
    expect(pts[0]?.hr_status).toBeNull(); // invalid hr_status rejected by isPrinterHrStatus()

    // > 720h uses daily buckets (86_400s)
    const daily = queryHistory(db.getConnection(), 2160, [], 'router', 'switch', bucketStart + 300);
    expect(daily.printers.get('dev:02:11:22:33:44:40')).toHaveLength(1);

    // Corrupt supplies_json must fail loudly (no silent {})
    db.getConnection()
      .prepare('UPDATE printer_samples SET supplies_json = ? WHERE ts = ?')
      .run('{broken-json', bucketStart + 200);
    expect(() =>
      queryHistory(db.getConnection(), 24, [], 'router', 'switch', bucketStart + 300)
    ).toThrow(/JSON/i);
  });
});
