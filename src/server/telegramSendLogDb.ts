/**
 * SQLite persistence for the general Telegram send history log (schema v16).
 * Stores confirmed sends (`alert`, `recovery`, `online`) with `ts` in Unix milliseconds.
 */
import type { Database } from 'node:sqlite';

import type { TelegramNotificationKind } from '../shared/telegram.ts';
import {
  isTelegramSendKind,
  TELEGRAM_SEND_LOG_DEFAULT_LIMIT,
  TELEGRAM_SEND_LOG_MAX_ROWS,
  type TelegramSendLogEntry,
  type TelegramSendLogListPayload
} from '../shared/telegramSendLog.ts';
import { clampLogLimit, escapeLikePattern, pruneLogTableByMaxRows } from './logDbHelpers.ts';
import { runInImmediateTx } from './usersDb.ts';

export const TELEGRAM_SEND_LOGS_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS telegram_send_logs;
`;

export const TELEGRAM_SEND_LOGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS telegram_send_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  username_lower TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('alert', 'recovery', 'online')),
  summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telegram_send_logs_id
  ON telegram_send_logs(id DESC);
CREATE INDEX IF NOT EXISTS idx_telegram_send_logs_user_id
  ON telegram_send_logs(username_lower, id DESC);
`;

export interface InsertTelegramSendLogInput {
  /** Unix epoch milliseconds (use `sentTs * 1000` when coming from Unix seconds). */
  readonly ts: number;
  readonly username_lower: string;
  readonly node_id: string;
  readonly node_name: string;
  readonly alert_key: string;
  readonly kind: TelegramNotificationKind;
  readonly summary: string;
}

export interface QueryTelegramSendLogsFilter {
  readonly usernameLower?: string;
  readonly kind?: TelegramNotificationKind;
  readonly q?: string;
  readonly limit?: number;
}

function mapTelegramSendLogRow(row: Record<string, unknown>): TelegramSendLogEntry {
  if (typeof row.id !== 'number' || typeof row.ts !== 'number') {
    throw new Error('Corrupt telegram_send_logs row: invalid numeric id or ts');
  }
  if (!isTelegramSendKind(row.kind)) {
    throw new Error('Corrupt telegram_send_logs row: invalid kind');
  }
  if (
    typeof row.username_lower !== 'string' ||
    typeof row.node_id !== 'string' ||
    typeof row.node_name !== 'string' ||
    typeof row.alert_key !== 'string' ||
    typeof row.summary !== 'string'
  ) {
    throw new Error('Corrupt telegram_send_logs row: invalid string fields');
  }
  return {
    id: row.id,
    ts: row.ts,
    username_lower: row.username_lower,
    node_id: row.node_id,
    node_name: row.node_name,
    alert_key: row.alert_key,
    kind: row.kind,
    summary: row.summary
  };
}

export function insertTelegramSendLog(
  conn: Database,
  entry: InsertTelegramSendLogInput,
  maxRows: number = TELEGRAM_SEND_LOG_MAX_ROWS
): number {
  return runInImmediateTx(conn, () => {
    const info = conn
      .prepare(
        `INSERT INTO telegram_send_logs (
          ts, username_lower, node_id, node_name, alert_key, kind, summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.ts,
        entry.username_lower.trim().toLowerCase(),
        entry.node_id,
        entry.node_name,
        entry.alert_key,
        entry.kind,
        entry.summary
      );
    pruneLogTableByMaxRows(conn, 'telegram_send_logs', maxRows);
    return Number(info.lastInsertRowid);
  });
}

export function queryTelegramSendLogs(
  conn: Database,
  filter: QueryTelegramSendLogsFilter,
  isAdmin: boolean,
  maxRows: number = TELEGRAM_SEND_LOG_MAX_ROWS
): TelegramSendLogListPayload {
  const limit = clampLogLimit(filter.limit, TELEGRAM_SEND_LOG_DEFAULT_LIMIT, maxRows);
  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.usernameLower !== undefined) {
    whereClauses.push('username_lower = ?');
    params.push(filter.usernameLower.trim().toLowerCase());
  }
  if (filter.kind !== undefined) {
    whereClauses.push('kind = ?');
    params.push(filter.kind);
  }
  const q = filter.q?.trim() ?? '';
  if (q.length > 0) {
    const like = `%${escapeLikePattern(q)}%`;
    whereClauses.push(
      "(node_name LIKE ? ESCAPE '\\' OR node_id LIKE ? ESCAPE '\\' OR alert_key LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like, like);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const rawRows = conn
    .prepare(
      `SELECT id, ts, username_lower, node_id, node_name, alert_key, kind, summary
       FROM telegram_send_logs ${whereSql}
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(...params, limit);
  const rows: Array<Record<string, unknown>> = [];
  for (const r of rawRows) {
    if (typeof r === 'object' && r !== null) {
      rows.push(r);
    }
  }

  const countWhereSql = filter.usernameLower !== undefined ? 'WHERE username_lower = ?' : '';
  const countParams =
    filter.usernameLower !== undefined ? [filter.usernameLower.trim().toLowerCase()] : [];
  const countRows = conn
    .prepare(`SELECT kind, COUNT(*) AS cnt FROM telegram_send_logs ${countWhereSql} GROUP BY kind`)
    .all(...countParams) as Array<{ kind?: unknown; cnt?: unknown }>;

  const counts: { alert: number; recovery: number; online: number } = {
    alert: 0,
    recovery: 0,
    online: 0
  };
  let total = 0;
  for (const r of countRows) {
    if (!isTelegramSendKind(r.kind) || typeof r.cnt !== 'number') {
      throw new Error(`Corrupt telegram_send_logs count row: ${String(r.kind)}`);
    }
    counts[r.kind] = r.cnt;
    total += r.cnt;
  }

  return {
    logs: rows.map(mapTelegramSendLogRow),
    total,
    counts: counts,
    max_rows: maxRows,
    is_admin: isAdmin
  };
}

export function clearTelegramSendLogs(conn: Database): number {
  const info = conn.prepare('DELETE FROM telegram_send_logs').run();
  return Number(info.changes);
}
