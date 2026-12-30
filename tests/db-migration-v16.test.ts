import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SQLite schema v15 -> v16 additive migration', () => {
  it('adds node_activity_intervals and telegram_send_logs without wiping existing meta rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v16-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('schema_version', '15');
      INSERT INTO meta (key, value) VALUES ('keep_me', 'yes');
    `);
    legacy.close();

    const db = new MetricsDB(dbPath, 30);
    db.open();
    try {
      expect(SCHEMA_VERSION).toBe(16);
      const conn = db.getConnection();
      const ver = conn.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as {
        value: string;
      };
      const kept = conn.prepare('SELECT value FROM meta WHERE key = ?').get('keep_me') as {
        value: string;
      };
      expect(ver.value).toBe('16');
      expect(kept.value).toBe('yes');
      expect(db.loadOpenActivityIntervals().size).toBe(0);
      expect(db.queryTelegramSendLogs({}, true, 100).total).toBe(0);

      expect(() => {
        conn
          .prepare(
            "INSERT INTO telegram_send_logs (ts, username_lower, node_id, node_name, alert_key, kind, summary) VALUES (1, 'a', 'n', 'N', 'k', 'invalid', 's')"
          )
          .run();
      }).toThrow(/CHECK constraint failed/i);

      conn
        .prepare(
          "INSERT INTO node_activity_intervals (node_id, state, start_ts, end_ts) VALUES ('dev:1', 'up', 100, NULL)"
        )
        .run();
      expect(() => {
        conn
          .prepare(
            "INSERT INTO node_activity_intervals (node_id, state, start_ts, end_ts) VALUES ('dev:1', 'down', 200, NULL)"
          )
          .run();
      }).toThrow(/UNIQUE constraint failed/i);
    } finally {
      db.close();
    }

    const reopened = new MetricsDB(dbPath, 30);
    reopened.open();
    try {
      expect(reopened.loadOpenActivityIntervals().get('dev:1')).toEqual({
        node_id: 'dev:1',
        state: 'up',
        start_ts: 100
      });
    } finally {
      reopened.close();
    }
  });
});
