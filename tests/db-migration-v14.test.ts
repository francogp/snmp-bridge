import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import {
  pruneTelegramDeliveryState,
  upsertUserTelegramSettings
} from '../src/server/telegramDb.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('SQLite schema v13 -> v14 migration & security_anomaly_logs', () => {
  it('migrates legacy v13 DB atomically, adds notify_security_anomaly, and prunes security_anomaly_logs & delivery state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-v14-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'legacy-v13.db');

    {
      using raw = new Database(dbPath);
      raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '13');
      CREATE TABLE user_telegram_settings (
        username_lower TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        chat_id TEXT,
        thread_id INTEGER,
        notify_new_intruder INTEGER NOT NULL DEFAULT 0 CHECK (notify_new_intruder IN (0, 1)),
        notify_ip_conflict INTEGER NOT NULL DEFAULT 0 CHECK (notify_ip_conflict IN (0, 1)),
        notify_topology_move INTEGER NOT NULL DEFAULT 0 CHECK (notify_topology_move IN (0, 1)),
        cooldown_sec INTEGER NOT NULL DEFAULT 300 CHECK (cooldown_sec >= 0),
        updated_at INTEGER NOT NULL
      );
      INSERT INTO user_telegram_settings (
        username_lower, enabled, chat_id, thread_id, notify_new_intruder, notify_ip_conflict, notify_topology_move, cooldown_sec, updated_at
      ) VALUES ('admin', 1, '12345', NULL, 1, 1, 1, 300, 1000);
    `);
    }

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(SCHEMA_VERSION).toBe(21);
      const conn = db.getConnection();
      const ver = conn.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as {
        value: string;
      };
      expect(ver.value).toBe('21');

      const cols = conn.prepare('PRAGMA table_info(user_telegram_settings)').all() as Array<{
        name: string;
      }>;
      expect(cols.some((c) => c.name === 'notify_security_anomaly')).toBe(true);

      const userRow = conn
        .prepare(
          'SELECT notify_security_anomaly FROM user_telegram_settings WHERE username_lower=?'
        )
        .get('admin') as { notify_security_anomaly: number };
      expect(userRow.notify_security_anomaly).toBe(0);

      // Insert 3 rows with maxRows = 2 -> atomic pruning leaves 2 latest
      db.insertSecurityAnomalyLog(
        {
          ts: 1000,
          kind: 'sysname_drift',
          severity: 'warn',
          node_id: 'switch:192.168.88.2',
          node_name: 'Old',
          ip: '192.168.88.2',
          mac: null,
          detail: 'first'
        },
        2
      );
      db.insertSecurityAnomalyLog(
        {
          ts: 2000,
          kind: 'managed_identity_mismatch',
          severity: 'crit',
          node_id: 'switch:192.168.88.3',
          node_name: 'SW-ITT',
          ip: '192.168.88.3',
          mac: 'AA:BB:CC:DD:EE:01',
          detail: 'second'
        },
        2
      );
      db.insertSecurityAnomalyLog(
        {
          ts: 3000,
          kind: 'mac_spoof_simultaneous',
          severity: 'crit',
          node_id: 'dev:00:11:22:33:44:55',
          node_name: '00:11:22:33:44:55',
          ip: '192.168.0.50',
          mac: '00:11:22:33:44:55',
          detail: 'third'
        },
        2
      );

      const queried = db.querySecurityAnomalyLogs({ severity: 'crit' }, 10);
      expect(queried.total).toBe(2);
      expect(queried.logs.map((l) => l.detail)).toEqual(['third', 'second']);

      // pruneTelegramDeliveryState preserves global:security_anomaly when enabled=1 & notify_security_anomaly=1
      upsertUserTelegramSettings(conn, {
        username_lower: 'admin',
        enabled: true,
        chat_id: '12345',
        thread_id: null,
        notify_new_intruder: true,
        notify_ip_conflict: true,
        notify_topology_move: true,
        notify_security_anomaly: true,
        cooldown_sec: 300,
        updated_at: 2000
      });
      conn
        .prepare(
          `INSERT INTO telegram_delivery_state (
            username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts
          ) VALUES ('admin', 'dev:00:11:22:33:44:55:00:11:22:33:44:55', 'global:security_anomaly', 'resolved', 2500, 2500, 2500)`
        )
        .run();
      pruneTelegramDeliveryState(conn, 2000);
      expect(
        conn
          .prepare(
            "SELECT count(*) as c FROM telegram_delivery_state WHERE alert_key='global:security_anomaly'"
          )
          .get() as { c: number }
      ).toEqual({ c: 1 });

      // Disable toggle -> pruned
      upsertUserTelegramSettings(conn, {
        username_lower: 'admin',
        enabled: true,
        chat_id: '12345',
        thread_id: null,
        notify_new_intruder: true,
        notify_ip_conflict: true,
        notify_topology_move: true,
        notify_security_anomaly: false,
        cooldown_sec: 300,
        updated_at: 3000
      });
      pruneTelegramDeliveryState(conn, 3000);
      expect(
        conn
          .prepare(
            "SELECT count(*) as c FROM telegram_delivery_state WHERE alert_key='global:security_anomaly'"
          )
          .get() as { c: number }
      ).toEqual({ c: 0 });

      expect(db.clearSecurityAnomalyLogs()).toBe(2);
    } finally {
      db.close();
    }
  });
});
