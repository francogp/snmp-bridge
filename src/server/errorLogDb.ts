/**
 * SQLite persistence for application error logs (schema v12) with per-source quotas
 * (700 server + 300 client = 1,000 total), pre-truncation secret redaction, and
 * atomic scalar-cutoff pruning via shared `runInImmediateTx`.
 */
import type { Database } from 'node:sqlite';

import {
  ERROR_LOG_DEFAULT_LIMIT,
  ERROR_LOG_MAX_CLIENT,
  ERROR_LOG_MAX_SERVER,
  type ErrorLogEntry,
  type ErrorLogLevel,
  type ErrorLogListPayload,
  type ErrorLogSource,
  isErrorLogLevel,
  isErrorLogSource,
  normalizeErrorMessage,
  normalizeErrorScope,
  normalizeErrorStack,
  sanitizeErrorContext
} from '../shared/errorLog.ts';
import { clampLogLimit, escapeLikePattern } from './logDbHelpers.ts';
import { runInImmediateTx } from './usersDb.ts';

let configuredMaxServer = ERROR_LOG_MAX_SERVER;
let configuredMaxClient = ERROR_LOG_MAX_CLIENT;

export function setErrorLogQuotas(maxServer: number, maxClient: number): void {
  configuredMaxServer = Math.max(1, Math.trunc(maxServer));
  configuredMaxClient = Math.max(1, Math.trunc(maxClient));
}

function getErrorLogMaxTotal(): number {
  return configuredMaxServer + configuredMaxClient;
}

export const ERROR_LOGS_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS error_logs;
`;

export const ERROR_LOGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('server', 'client')),
  level TEXT NOT NULL CHECK (level IN ('error', 'warn')),
  scope TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT,
  context TEXT
);
CREATE INDEX IF NOT EXISTS idx_error_logs_source_id ON error_logs(source, id DESC);
`;

export interface InsertErrorLogInput {
  readonly ts?: number;
  readonly source: ErrorLogSource;
  readonly level: ErrorLogLevel;
  readonly scope: string;
  readonly message: string;
  readonly stack: string | null;
  readonly context: string | null;
}

export interface QueryErrorLogsFilter {
  readonly source?: ErrorLogSource;
  readonly level?: ErrorLogLevel;
  readonly q?: string;
  readonly limit?: number;
}

function mapErrorLogRow(row: Record<string, unknown>): ErrorLogEntry {
  if (typeof row.id !== 'number' || typeof row.ts !== 'number') {
    throw new Error('Corrupt error_logs row: invalid numeric id or ts');
  }
  if (!isErrorLogSource(row.source) || !isErrorLogLevel(row.level)) {
    throw new Error('Corrupt error_logs row: invalid source or level');
  }
  if (typeof row.scope !== 'string' || typeof row.message !== 'string') {
    throw new Error('Corrupt error_logs row: invalid scope or message');
  }
  return {
    id: row.id,
    ts: row.ts,
    source: row.source,
    level: row.level,
    scope: row.scope,
    message: row.message,
    stack: typeof row.stack === 'string' ? row.stack : null,
    context: typeof row.context === 'string' ? row.context : null
  };
}

export function insertErrorLog(conn: Database, entry: InsertErrorLogInput): number {
  const ts = entry.ts ?? Temporal.Now.instant().epochMilliseconds;
  const scope = normalizeErrorScope(entry.scope);
  const message = normalizeErrorMessage(entry.message);
  const stack = normalizeErrorStack(entry.stack);
  const context = sanitizeErrorContext(entry.context);
  const quota = entry.source === 'server' ? configuredMaxServer : configuredMaxClient;

  return runInImmediateTx(conn, () => {
    const info = conn
      .prepare(
        `INSERT INTO error_logs (ts, source, level, scope, message, stack, context)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(ts, entry.source, entry.level, scope, message, stack, context);
    conn
      .prepare(
        `DELETE FROM error_logs
         WHERE source = ?
           AND id <= COALESCE(
             (SELECT id FROM error_logs WHERE source = ? ORDER BY id DESC LIMIT 1 OFFSET ?),
             -1
           )`
      )
      .run(entry.source, entry.source, quota);
    return Number(info.lastInsertRowid);
  });
}

export function queryErrorLogs(
  conn: Database,
  filter: QueryErrorLogsFilter = {}
): ErrorLogListPayload {
  const limit = clampLogLimit(filter.limit, ERROR_LOG_DEFAULT_LIMIT, getErrorLogMaxTotal());

  const where: string[] = [];
  const params: Array<string | number> = [];

  if (filter.source) {
    where.push('source = ?');
    params.push(filter.source);
  }
  if (filter.level) {
    where.push('level = ?');
    params.push(filter.level);
  }
  const q = filter.q?.trim();
  if (q && q.length > 0) {
    const pattern = `%${escapeLikePattern(q.toLowerCase())}%`;
    where.push(
      `(LOWER(scope) LIKE ? ESCAPE '\\' OR LOWER(message) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(stack, '')) LIKE ? ESCAPE '\\')`
    );
    params.push(pattern, pattern, pattern);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = conn
    .prepare(
      `SELECT id, ts, source, level, scope, message, stack, context
       FROM error_logs ${whereSql}
       ORDER BY id DESC LIMIT ?`
    )
    .all(...params, limit) as Array<Record<string, unknown>>;

  const countRows = conn
    .prepare('SELECT source, COUNT(*) AS cnt FROM error_logs GROUP BY source')
    .all() as Array<{ source?: unknown; cnt?: unknown }>;

  let serverCount = 0;
  let clientCount = 0;
  for (const r of countRows) {
    if (r.source === 'server') serverCount = Number(r.cnt ?? 0);
    else if (r.source === 'client') clientCount = Number(r.cnt ?? 0);
  }

  return {
    errors: rows.map(mapErrorLogRow),
    total: serverCount + clientCount,
    counts: { server: serverCount, client: clientCount }
  };
}

export function clearErrorLogs(conn: Database): number {
  const info = conn.prepare('DELETE FROM error_logs').run();
  return Number(info.changes ?? 0);
}

export function recordServerError(
  conn: Database | null,
  scope: string,
  err: unknown,
  context?: Record<string, unknown>,
  level: ErrorLogLevel = 'error'
): number | null {
  if (!conn) return null;
  try {
    const message = normalizeErrorMessage(err);
    const stack = err instanceof Error ? (err.stack ?? null) : null;
    const contextJson = context ? JSON.stringify(context) : null;
    return insertErrorLog(conn, {
      source: 'server',
      level,
      scope,
      message,
      stack,
      context: contextJson
    });
  } catch (logErr) {
    console.error('[errorLogDb] Failed to record server error:', logErr);
    return null;
  }
}
