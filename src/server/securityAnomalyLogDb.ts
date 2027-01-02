/**
 * SQLite persistence for security anomaly logs (schema v14) with a configurable
 * max row cap and atomic scalar-cutoff pruning via `runInImmediateTx`.
 */
import type { Database } from 'node:sqlite';

import {
  isSecurityAnomalyKind,
  isSecurityAnomalySeverity,
  SECURITY_ANOMALY_KINDS,
  SECURITY_LOG_DEFAULT_LIMIT,
  SECURITY_LOG_MAX_ROWS,
  type SecurityAnomalyKind,
  type SecurityAnomalyLogEntry,
  type SecurityAnomalyLogListPayload,
  type SecurityAnomalySeverity
} from '../shared/securityAnomalies.ts';
import { clampLogLimit, escapeLikePattern, pruneLogTableByMaxRows } from './logDbHelpers.ts';
import { runInImmediateTx } from './usersDb.ts';

export const SECURITY_ANOMALY_LOGS_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS security_anomaly_logs;
`;

export const SECURITY_ANOMALY_LOGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS security_anomaly_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sysname_drift', 'managed_identity_mismatch', 'mac_spoof_simultaneous', 'mac_spoof_flapping', 'rogue_dhcp', 'sensor_arp_spoof', 'host_description_changed')),
  severity TEXT NOT NULL CHECK (severity IN ('warn', 'crit')),
  node_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  ip TEXT,
  mac TEXT,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_anomaly_logs_kind_id ON security_anomaly_logs(kind, id DESC);
`;

export interface InsertSecurityAnomalyLogInput {
  readonly ts?: number;
  readonly kind: SecurityAnomalyKind;
  readonly severity: SecurityAnomalySeverity;
  readonly node_id: string;
  readonly node_name: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly detail: string;
}

export interface QuerySecurityAnomalyLogsFilter {
  readonly kind?: SecurityAnomalyKind;
  readonly severity?: SecurityAnomalySeverity;
  readonly q?: string;
  readonly limit?: number;
}

function mapSecurityAnomalyLogRow(row: Record<string, unknown>): SecurityAnomalyLogEntry {
  if (typeof row.id !== 'number' || typeof row.ts !== 'number') {
    throw new Error('Corrupt security_anomaly_logs row: invalid numeric id or ts');
  }
  if (!isSecurityAnomalyKind(row.kind) || !isSecurityAnomalySeverity(row.severity)) {
    throw new Error('Corrupt security_anomaly_logs row: invalid kind or severity');
  }
  if (
    typeof row.node_id !== 'string' ||
    typeof row.node_name !== 'string' ||
    typeof row.detail !== 'string'
  ) {
    throw new Error('Corrupt security_anomaly_logs row: invalid string fields');
  }
  if (row.ip !== null && typeof row.ip !== 'string') {
    throw new Error('Corrupt security_anomaly_logs row: invalid ip');
  }
  if (row.mac !== null && typeof row.mac !== 'string') {
    throw new Error('Corrupt security_anomaly_logs row: invalid mac');
  }
  return {
    id: row.id,
    ts: row.ts,
    kind: row.kind,
    severity: row.severity,
    node_id: row.node_id,
    node_name: row.node_name,
    ip: row.ip,
    mac: row.mac,
    detail: row.detail
  };
}

export function insertSecurityAnomalyLog(
  conn: Database,
  entry: InsertSecurityAnomalyLogInput,
  maxRows: number = SECURITY_LOG_MAX_ROWS
): number {
  const ts = entry.ts ?? Temporal.Now.instant().epochMilliseconds;
  return runInImmediateTx(conn, () => {
    const info = conn
      .prepare(
        `INSERT INTO security_anomaly_logs (
          ts, kind, severity, node_id, node_name, ip, mac, detail
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ts,
        entry.kind,
        entry.severity,
        entry.node_id,
        entry.node_name,
        entry.ip,
        entry.mac,
        entry.detail
      );
    pruneLogTableByMaxRows(conn, 'security_anomaly_logs', maxRows);
    return Number(info.lastInsertRowid);
  });
}

export function querySecurityAnomalyLogs(
  conn: Database,
  filter: QuerySecurityAnomalyLogsFilter = {},
  maxRows: number = SECURITY_LOG_MAX_ROWS
): SecurityAnomalyLogListPayload {
  const limit = clampLogLimit(filter.limit, SECURITY_LOG_DEFAULT_LIMIT, Math.max(1, maxRows));
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (filter.kind) {
    where.push('kind = ?');
    params.push(filter.kind);
  }
  if (filter.severity) {
    where.push('severity = ?');
    params.push(filter.severity);
  }
  const q = filter.q?.trim();
  if (q && q.length > 0) {
    const pattern = `%${escapeLikePattern(q.toLowerCase())}%`;
    where.push(
      `(LOWER(node_id) LIKE ? ESCAPE '\\' OR LOWER(node_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(ip, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(mac, '')) LIKE ? ESCAPE '\\' OR LOWER(detail) LIKE ? ESCAPE '\\')`
    );
    params.push(pattern, pattern, pattern, pattern, pattern);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = conn
    .prepare(
      `SELECT id, ts, kind, severity, node_id, node_name, ip, mac, detail
       FROM security_anomaly_logs
       ${whereSql}
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(...params, limit) as Array<Record<string, unknown>>;

  const countRow = conn
    .prepare(`SELECT COUNT(*) AS total FROM security_anomaly_logs ${whereSql}`)
    .get(...params) as { total?: number } | undefined;

  const grouped = conn
    .prepare(`SELECT kind, COUNT(*) AS cnt FROM security_anomaly_logs GROUP BY kind`)
    .all() as Array<{ kind?: string; cnt?: number }>;

  const counts = Object.fromEntries(SECURITY_ANOMALY_KINDS.map((k) => [k, 0])) as Record<
    SecurityAnomalyKind,
    number
  >;
  for (const g of grouped) {
    if (isSecurityAnomalyKind(g.kind)) {
      counts[g.kind] = Number(g.cnt ?? 0);
    }
  }

  return {
    logs: rows.map(mapSecurityAnomalyLogRow),
    total: Number(countRow?.total ?? 0),
    counts
  };
}

export function clearSecurityAnomalyLogs(conn: Database): number {
  const res = conn.prepare('DELETE FROM security_anomaly_logs').run();
  return Number(res.changes);
}
