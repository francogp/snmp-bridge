import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { buildFormattedHistoryPayload } from '../src/server/historyQueries.ts';
import { DEFAULT_THRESHOLDS, validateThresholdsConfig } from '../src/shared/thresholds.ts';

const tempDirs: string[] = [];
const dbs: MetricsDB[] = [];

function seedLegacyV14Schema(setupSql: string, thresholdsPayload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v15-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'metrics.sqlite');
  using legacy = new Database(dbPath);
  legacy.exec(setupSql);
  legacy
    .prepare(`INSERT INTO meta (key, value) VALUES ('ui_thresholds_v1', ?)`)
    .run(JSON.stringify(thresholdsPayload));
  legacy.close();
  return dbPath;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SQLite schema v14 -> v15 migration & link quality history', () => {
  it('migrates v14 database to v15, adds optical/error columns, and backfills meta.ui_thresholds_v1', () => {
    expect(SCHEMA_VERSION).toBe(15);
    const v14Thresholds = {
      global: {
        cpu: { warn: 70, crit: 88 },
        mem: DEFAULT_THRESHOLDS.global.mem,
        temp: DEFAULT_THRESHOLDS.global.temp,
        hdd_temp: DEFAULT_THRESHOLDS.global.hdd_temp,
        disk: DEFAULT_THRESHOLDS.global.disk,
        fan: DEFAULT_THRESHOLDS.global.fan,
        wifi_rssi: DEFAULT_THRESHOLDS.global.wifi_rssi,
        printer_supply: DEFAULT_THRESHOLDS.global.printer_supply
      },
      by_kind: {}
    };
    const dbPath = seedLegacyV14Schema(
      `
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '14');
      CREATE TABLE router_samples (ts INTEGER PRIMARY KEY, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL);
      CREATE TABLE interface_samples (
        ts INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL,
        status TEXT NOT NULL, speed_mbps REAL, rx_mbps REAL, tx_mbps REAL,
        PRIMARY KEY (device, if_name, ts)
      );
      CREATE TABLE device_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
      CREATE TABLE router_samples_hourly (ts_hour INTEGER PRIMARY KEY, cpu_pct_avg REAL, cpu_pct_max REAL, mem_used_pct_avg REAL, temp_c_avg REAL, temp_c_max REAL);
      CREATE TABLE device_samples_hourly (ts_hour INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct_avg REAL, cpu_pct_max REAL, mem_used_pct_avg REAL, temp_c_avg REAL, temp_c_max REAL, PRIMARY KEY (device, ts_hour));
      CREATE TABLE interface_samples_hourly (
        ts_hour INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL,
        rx_mbps_avg REAL, rx_mbps_max REAL, tx_mbps_avg REAL, tx_mbps_max REAL,
        PRIMARY KEY (device, if_name, ts_hour)
      );
      INSERT INTO interface_samples (ts, device, if_name, status, speed_mbps, rx_mbps, tx_mbps)
        VALUES (1000, 'router', 'SFP-1-WAN', 'up', 1000, 12.5, 4.2);
    `,
      v14Thresholds
    );

    const db = new MetricsDB(dbPath, 7);
    db.open();
    dbs.push(db);

    const conn = db.getConnection();
    const versionRow = conn
      .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
      .get() as {
      value: string;
    };
    expect(versionRow.value).toBe('15');

    const rawTh = db.getMeta('ui_thresholds_v1');
    expect(rawTh).toBeTruthy();
    const uiTh = validateThresholdsConfig(JSON.parse(rawTh!));
    expect(uiTh.global.cpu).toEqual({ warn: 70, crit: 88 });
    expect(uiTh.global.optical_rx_dbm).toEqual(DEFAULT_THRESHOLDS.global.optical_rx_dbm);
    expect(uiTh.global.sfp_temp_c).toEqual(DEFAULT_THRESHOLDS.global.sfp_temp_c);
    expect(uiTh.global.port_err_rate).toEqual(DEFAULT_THRESHOLDS.global.port_err_rate);
    expect(uiTh.global.port_flaps_1h).toEqual(DEFAULT_THRESHOLDS.global.port_flaps_1h);

    db.writeInterfaceSamples([
      [2000, 'router', 'SFP-1-WAN', 'up', 1000, 20.1, 8.3, 0.5, 0, -6.04, -8.28, 34]
    ]);
    const hist = buildFormattedHistoryPayload(conn, {
      hours: 24,
      nowSec: 2500,
      routerDevice: 'router',
      switchDevice: 'switch',
      switchName: 'Switch',
      wanIfaces: ['SFP-1-WAN'],
      switchIds: ['switch'],
      deviceDisplayNames: [],
      switchPortLabels: [],
      allSwitchPortLabels: []
    });
    const wanPts = hist.wans?.['SFP-1-WAN'] ?? [];
    expect(wanPts.length).toBeGreaterThanOrEqual(1);
    const last = wanPts[wanPts.length - 1];
    expect(last?.rx_dbm_avg).toBe(-6.04);
    expect(last?.tx_dbm_avg).toBe(-8.28);
    expect(last?.sfp_temp_c_avg).toBe(34);
    expect(last?.in_err_rate_avg).toBe(0.5);
  });
});
