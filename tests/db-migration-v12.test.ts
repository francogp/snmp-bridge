import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { clearErrorLogs, insertErrorLog, queryErrorLogs } from '../src/server/errorLogDb.ts';
import {
  ERROR_LOG_MAX_CLIENT,
  ERROR_LOG_MAX_SERVER,
  formatErrorLogMarkdown,
  redactErrorSecrets,
  sanitizeErrorContext
} from '../src/shared/errorLog.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function openTempMetricsDb(dbPath?: string): MetricsDB {
  const target = dbPath ?? join(mkdtempSync(join(tmpdir(), 'sb-db-v12-')), 'metrics.db');
  if (!dbPath) tempDirs.push(join(target, '..'));
  const db = new MetricsDB(target, 30);
  openedDbs.push(db);
  return db;
}

afterEach(() => {
  while (openedDbs.length > 0) {
    openedDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite schema v11 -> v12 migration & error_logs', () => {
  it('migrates v11 DB to v12 additively without re-running v10->v11 or wiping telegram_delivery_state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-db-v12-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const first = openTempMetricsDb(dbPath);
    first.open();
    try {
      const raw = first.getConnection();
      raw.prepare("UPDATE meta SET value = '11' WHERE key = 'schema_version'").run();
      raw.exec('DROP TABLE IF EXISTS error_logs;');
      raw
        .prepare(
          `INSERT INTO telegram_delivery_state
            (username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts)
           VALUES ('franco', 'global:ip_conflict:192.168.88.10', 'global:ip_conflict', 'sent', 90, 100, 100)`
        )
        .run();
    } finally {
      first.close();
    }

    const upgraded = openTempMetricsDb(dbPath);
    upgraded.open();
    const conn = upgraded.getConnection();
    expect(SCHEMA_VERSION).toBe(21);
    const ver = conn.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value?: string;
    };
    expect(ver.value).toBe('21');

    const delivery = conn
      .prepare(
        "SELECT state FROM telegram_delivery_state WHERE node_id = 'global:ip_conflict:192.168.88.10'"
      )
      .get() as { state?: string } | undefined;
    expect(delivery?.state).toBe('sent');
    upgraded.close();
  });

  it('enforces independent 700 server / 300 client quotas and escapes LIKE wildcards', () => {
    const db = openTempMetricsDb();
    db.open();
    const conn = db.getConnection();

    for (let i = 1; i <= ERROR_LOG_MAX_SERVER + 20; i += 1) {
      insertErrorLog(conn, {
        source: 'server',
        level: 'error',
        scope: 'snmp',
        message: `srv-${String(i)}`,
        stack: null,
        context: null
      });
    }
    for (let i = 1; i <= ERROR_LOG_MAX_CLIENT + 20; i += 1) {
      insertErrorLog(conn, {
        source: 'client',
        level: i % 2 === 0 ? 'warn' : 'error',
        scope: 'ui:toast',
        message: `cli-${String(i)}`,
        stack: null,
        context: null
      });
    }
    insertErrorLog(conn, {
      source: 'server',
      level: 'error',
      scope: 'http',
      message: 'literal 100% _match_',
      stack: null,
      context: null
    });

    const all = queryErrorLogs(conn, { limit: 1000 });
    expect(all.counts.server).toBe(ERROR_LOG_MAX_SERVER);
    expect(all.counts.client).toBe(ERROR_LOG_MAX_CLIENT);
    expect(all.total).toBe(1000);
    expect(all.errors[0]?.message).toBe('literal 100% _match_');

    const escaped = queryErrorLogs(conn, { q: '100% _match_' });
    expect(escaped.errors).toHaveLength(1);
    expect(clearErrorLogs(conn)).toBe(1000);
    expect(queryErrorLogs(conn).total).toBe(0);
    db.close();
  });

  it('redacts Telegram URLs, SNMPv3 flags, cookies, and KV secrets before truncating context JSON', () => {
    const raw =
      'POST https://api.telegram.org/bot123456:ABCDEF_secret/sendMessage snmpwalk -v3 -A "myAuthPass" -X myPrivPass sb_session=deadbeef password=supersecret';
    const redacted = redactErrorSecrets(raw);
    expect(redacted).not.toContain('123456:ABCDEF_secret');
    expect(redacted).not.toContain('myAuthPass');
    expect(redacted).not.toContain('myPrivPass');
    expect(redacted).not.toContain('deadbeef');
    expect(redacted).not.toContain('supersecret');
    expect(redacted).toContain('[REDACTED]');

    const longCtx = JSON.stringify({
      detail: 'x'.repeat(4500),
      url: 'https://api.telegram.org/bot999:SECRET999/sendMessage'
    });
    const sanitized = sanitizeErrorContext(longCtx);
    expect(sanitized).not.toBeNull();
    expect(sanitized).not.toContain('SECRET999');
    const parsed = JSON.parse(sanitized ?? '{}') as { truncated?: boolean };
    expect(parsed.truncated).toBe(true);

    const md = formatErrorLogMarkdown({
      id: 7,
      ts: 1798386000000,
      source: 'server',
      level: 'error',
      scope: 'wol',
      message: 'Failed UDP',
      stack: 'Error: EACCES',
      context: '{"node":"nas"}'
    });
    expect(md).toContain('### [ERROR] wol (server)');
    expect(md).toContain('**ID:** #7');
    expect(md).toContain('Error: EACCES');
  });

  it('rejects downgrading future schema_version > 13', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-db-v12-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '99');
    `);
    raw.close();
    const futureDb = openTempMetricsDb(dbPath);
    expect(() => futureDb.open()).toThrow(/Unsupported database schema_version=99/);
  });
});
