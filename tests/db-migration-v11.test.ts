import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import {
  getUserTelegramSubscriptions,
  pruneTelegramDeliveryState,
  replaceUserNodeTelegramAlerts
} from '../src/server/telegramDb.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function openTrackedDb(dbPath: string): MetricsDB {
  const db = new MetricsDB(dbPath, 7);
  db.open();
  openedDbs.push(db);
  return db;
}

afterEach(() => {
  while (openedDbs.length > 0) {
    const db = openedDbs.pop();
    if (db) db.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite schema v10 -> v11 migration & default-ON printer overrides', () => {
  it('migrates v10 non-destructively: adds notify_ip_conflict, splits printer/disk/temp, drops ip_conflict, preserves index', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v11-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = openTrackedDb(dbPath);
    const conn = db.getConnection();

    // Simulate v10 schema state
    conn.exec(`
      DROP TABLE IF EXISTS telegram_delivery_state;
      DROP TABLE IF EXISTS user_node_telegram_alerts;
      DROP TABLE IF EXISTS user_telegram_settings;
      CREATE TABLE user_telegram_settings (
        username_lower TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        chat_id TEXT,
        thread_id INTEGER CHECK (thread_id IS NULL OR thread_id >= 1),
        notify_new_intruder INTEGER NOT NULL DEFAULT 0 CHECK (notify_new_intruder IN (0, 1)),
        notify_topology_move INTEGER NOT NULL DEFAULT 0 CHECK (notify_topology_move IN (0, 1)),
        cooldown_sec INTEGER CHECK (cooldown_sec IS NULL OR (cooldown_sec >= 0 AND cooldown_sec <= 86400)),
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE user_node_telegram_alerts (
        username_lower TEXT NOT NULL,
        node_id TEXT NOT NULL,
        alert_type TEXT NOT NULL CHECK (LENGTH(TRIM(alert_type)) > 0),
        mode TEXT NOT NULL CHECK (mode IN ('alert', 'alert_and_recovery', 'recovery_only')),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (username_lower, node_id, alert_type)
      );
      CREATE TABLE telegram_delivery_state (
        username_lower TEXT NOT NULL,
        node_id TEXT NOT NULL,
        alert_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'baseline', 'sent', 'resolved')),
        first_seen_ts INTEGER NOT NULL,
        last_seen_ts INTEGER NOT NULL,
        last_sent_ts INTEGER,
        PRIMARY KEY (username_lower, node_id, alert_key)
      );
      INSERT INTO user_telegram_settings (username_lower, enabled, chat_id, notify_new_intruder, notify_topology_move, updated_at)
        VALUES ('alice', 1, '12345678', 1, 0, 1000);
      INSERT INTO user_node_telegram_alerts (username_lower, node_id, alert_type, mode, updated_at) VALUES
        ('alice', 'p1', 'printer', 'alert_and_recovery', 1000),
        ('alice', 'n1', 'disk', 'alert', 1000),
        ('alice', 'n1', 'temp', 'alert', 1000),
        ('alice', 'r1', 'ip_conflict', 'alert', 1000),
        ('alice', 'r1', 'cpu', 'alert', 1000);
      INSERT INTO telegram_delivery_state (username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts) VALUES
        ('alice', 'r1', 'ip_conflict:192.168.1.5', 'sent', 900, 1000, 950),
        ('alice', 'p1', 'printer:ink:cyan', 'sent', 900, 1000, 950),
        ('alice', 'n1', 'disk:smart:0', 'sent', 900, 1000, 950),
        ('alice', 'n1', 'temp:hdd', 'sent', 900, 1000, 950),
        ('alice', 'r1', 'cpu', 'sent', 900, 1000, 950);
      UPDATE meta SET value = '10' WHERE key = 'schema_version';
    `);
    db.close();

    const migrated = openTrackedDb(dbPath);
    const mConn = migrated.getConnection();

    expect(SCHEMA_VERSION).toBe(12);
    expect(migrated.getMeta('schema_version')).toBe('12');

    const settingRow = mConn
      .prepare('SELECT notify_ip_conflict FROM user_telegram_settings WHERE username_lower = ?')
      .get('alice') as { notify_ip_conflict?: number } | undefined;
    expect(settingRow?.notify_ip_conflict).toBe(0);

    const subs = getUserTelegramSubscriptions(mConn, 'alice');
    expect(subs.p1).toEqual({
      printer_fault: 'alert_and_recovery',
      printer_supply: 'alert_and_recovery'
    });
    expect(subs.n1).toEqual({
      disk: 'alert',
      hdd_health: 'alert',
      hdd_temp: 'alert',
      temp: 'alert'
    });
    expect(subs.r1).toEqual({ cpu: 'alert' });

    const remainingDelivery = mConn
      .prepare('SELECT alert_key FROM telegram_delivery_state')
      .all() as Array<{ alert_key?: string }>;
    expect(remainingDelivery.map((r) => r.alert_key)).toEqual(['cpu']);

    const idx = mConn
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_user_node_tg_node'"
      )
      .get() as { name?: string } | undefined;
    expect(idx?.name).toBe('idx_user_node_tg_node');

    // Explicit 'off' allowed for default-ON printer keys, rejected for non-default-ON keys
    replaceUserNodeTelegramAlerts(mConn, 'alice', 'p2', { printer_supply: 'off' }, 2000);
    expect(getUserTelegramSubscriptions(mConn, 'alice').p2).toEqual({ printer_supply: 'off' });
    expect(() => replaceUserNodeTelegramAlerts(mConn, 'alice', 'r1', { cpu: 'off' }, 2000)).toThrow(
      /Invalid off mode/i
    );

    // pruneTelegramDeliveryState preserves default-ON printer state with no row,
    // and deletes state when printer_supply is explicitly 'off'
    mConn.exec(`
      INSERT INTO telegram_delivery_state (username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts) VALUES
        ('alice', 'p3', 'printer_supply:ink:black', 'sent', 900, 1000, 950),
        ('alice', 'p2', 'printer_supply:ink:cyan', 'sent', 900, 1000, 950),
        ('alice', 'ip1', 'global:ip_conflict', 'sent', 900, 1000, 950);
    `);
    pruneTelegramDeliveryState(mConn, 500);
    const afterPrune = mConn
      .prepare('SELECT node_id, alert_key FROM telegram_delivery_state ORDER BY node_id, alert_key')
      .all() as Array<{ node_id?: string; alert_key?: string }>;
    expect(afterPrune).toEqual([
      { node_id: 'p3', alert_key: 'printer_supply:ink:black' },
      { node_id: 'r1', alert_key: 'cpu' }
    ]);
  });

  it('chains v9 -> v10 -> v11 idempotently without duplicate column errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v9-v11-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = openTrackedDb(dbPath);
    db.getConnection().exec(`
      DROP TABLE IF EXISTS telegram_delivery_state;
      DROP TABLE IF EXISTS user_node_telegram_alerts;
      DROP TABLE IF EXISTS user_telegram_settings;
      CREATE TABLE user_telegram_settings (
        username_lower TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        chat_id TEXT,
        thread_id INTEGER,
        notify_recovery INTEGER NOT NULL DEFAULT 1,
        notify_new_intruder INTEGER NOT NULL DEFAULT 0,
        notify_topology_move INTEGER NOT NULL DEFAULT 0,
        cooldown_sec INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE user_node_telegram_alerts (
        username_lower TEXT NOT NULL,
        node_id TEXT NOT NULL,
        alert_type TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (username_lower, node_id, alert_type)
      );
      CREATE TABLE telegram_delivery_state (
        username_lower TEXT NOT NULL,
        node_id TEXT NOT NULL,
        alert_key TEXT NOT NULL,
        state TEXT NOT NULL,
        first_seen_ts INTEGER NOT NULL,
        last_seen_ts INTEGER NOT NULL,
        last_sent_ts INTEGER,
        PRIMARY KEY (username_lower, node_id, alert_key)
      );
      UPDATE meta SET value = '9' WHERE key = 'schema_version';
    `);
    db.close();

    const upgraded = openTrackedDb(dbPath);
    expect(upgraded.getMeta('schema_version')).toBe('12');
    const cols = upgraded
      .getConnection()
      .prepare('PRAGMA table_info(user_telegram_settings)')
      .all() as Array<{ name?: string }>;
    expect(cols.some((c) => c.name === 'notify_ip_conflict')).toBe(true);
    expect(cols.some((c) => c.name === 'notify_recovery')).toBe(false);
  });
});
