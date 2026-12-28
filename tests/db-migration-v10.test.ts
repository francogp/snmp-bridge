import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import {
  getUserTelegramSubscriptions,
  replaceUserNodeTelegramAlerts,
  saveBulkUserNodeTelegramAlerts
} from '../src/server/telegramDb.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite schema v9 -> v10 migration & per-alert mode constraint', () => {
  it('migrates a v9 database by resetting Telegram tables with mode and removing notify_recovery', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v10-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = new MetricsDB(dbPath, 7);
    db.open();
    const conn = db.getConnection();

    // Simulate legacy v9 schema state
    conn.exec(`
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
      INSERT INTO user_node_telegram_alerts VALUES ('franco', 'n1', 'disconnect', 100);
      INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '9');
    `);
    db.close();

    const migrated = new MetricsDB(dbPath, 7);
    migrated.open();
    const mConn = migrated.getConnection();

    expect(SCHEMA_VERSION).toBe(13);
    const ver = mConn.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value?: string;
    };
    expect(ver.value).toBe('13');

    const settingsCols = mConn.prepare('PRAGMA table_info(user_telegram_settings)').all() as Array<{
      name?: string;
    }>;
    expect(settingsCols.some((c) => c.name === 'notify_recovery')).toBe(false);

    const alertCols = mConn.prepare('PRAGMA table_info(user_node_telegram_alerts)').all() as Array<{
      name?: string;
    }>;
    expect(alertCols.some((c) => c.name === 'mode')).toBe(true);

    // Tables were reset cleanly
    expect(getUserTelegramSubscriptions(mConn, 'franco')).toEqual({});

    // CHECK constraint rejects bogus mode
    expect(() =>
      mConn
        .prepare(
          "INSERT INTO user_node_telegram_alerts (username_lower, node_id, alert_type, mode, updated_at) VALUES ('franco', 'n1', 'cpu', 'bogus', 100)"
        )
        .run()
    ).toThrow(/CHECK constraint/i);

    // replace + bulk update mode transitions cleanly
    const t1 = replaceUserNodeTelegramAlerts(
      mConn,
      'franco',
      'n1',
      { disconnect: 'alert_and_recovery', cpu: 'alert' },
      200
    );
    expect(t1.resetDeliveryKeys).toEqual([]);
    expect(t1.downgradedToAlertKeys).toEqual([]);

    const t2 = saveBulkUserNodeTelegramAlerts(
      mConn,
      'franco',
      [
        {
          nodeId: 'n1',
          set: [
            ['disconnect', 'alert'],
            ['cpu', 'alert_and_recovery']
          ],
          remove: []
        }
      ],
      210
    );
    expect(t2.get('n1')?.downgradedToAlertKeys).toEqual(['disconnect']);
    expect(t2.get('n1')?.resetDeliveryKeys).toEqual([]);
    expect(getUserTelegramSubscriptions(mConn, 'franco')).toEqual({
      n1: { disconnect: 'alert', cpu: 'alert_and_recovery' }
    });

    migrated.close();
  });
});
