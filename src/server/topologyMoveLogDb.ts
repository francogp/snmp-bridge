/**
 * SQLite persistence for topology-move diagnostic logs (schema v13) with a
 * configurable max row cap and atomic scalar-cutoff pruning via `runInImmediateTx`.
 */
import type { Database } from 'node:sqlite';

import {
  isTopologyMoveOutcome,
  TOPOLOGY_MOVE_LOG_DEFAULT_LIMIT,
  TOPOLOGY_MOVE_LOG_MAX_ROWS,
  type TopologyMoveLogEntry,
  type TopologyMoveLogListPayload,
  type TopologyMoveOutcome
} from '../shared/topologyMoveLog.ts';
import { clampLogLimit, escapeLikePattern } from './logDbHelpers.ts';
import { runInImmediateTx } from './usersDb.ts';

export const TOPOLOGY_MOVE_LOGS_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS topology_move_logs;
`;

export const TOPOLOGY_MOVE_LOGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS topology_move_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  from_attachment TEXT NOT NULL,
  to_attachment TEXT NOT NULL,
  from_parent_id TEXT,
  to_parent_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('alert', 'batch', 'grace', 'frozen'))
);
CREATE INDEX IF NOT EXISTS idx_topology_move_logs_outcome_id ON topology_move_logs(outcome, id DESC);
`;

export interface InsertTopologyMoveLogInput {
  readonly ts?: number;
  readonly node_id: string;
  readonly node_name: string;
  readonly from_attachment: string;
  readonly to_attachment: string;
  readonly from_parent_id: string | null;
  readonly to_parent_id: string | null;
  readonly outcome: TopologyMoveOutcome;
}

export interface QueryTopologyMoveLogsFilter {
  readonly outcome?: TopologyMoveOutcome;
  readonly q?: string;
  readonly limit?: number;
}

function mapTopologyMoveLogRow(row: Record<string, unknown>): TopologyMoveLogEntry {
  if (typeof row.id !== 'number' || typeof row.ts !== 'number') {
    throw new Error('Corrupt topology_move_logs row: invalid numeric id or ts');
  }
  if (!isTopologyMoveOutcome(row.outcome)) {
    throw new Error('Corrupt topology_move_logs row: invalid outcome');
  }
  if (
    typeof row.node_id !== 'string' ||
    typeof row.node_name !== 'string' ||
    typeof row.from_attachment !== 'string' ||
    typeof row.to_attachment !== 'string'
  ) {
    throw new Error('Corrupt topology_move_logs row: invalid string fields');
  }
  if (row.from_parent_id !== null && typeof row.from_parent_id !== 'string') {
    throw new Error('Corrupt topology_move_logs row: invalid from_parent_id');
  }
  if (row.to_parent_id !== null && typeof row.to_parent_id !== 'string') {
    throw new Error('Corrupt topology_move_logs row: invalid to_parent_id');
  }
  return {
    id: row.id,
    ts: row.ts,
    node_id: row.node_id,
    node_name: row.node_name,
    from_attachment: row.from_attachment,
    to_attachment: row.to_attachment,
    from_parent_id: row.from_parent_id,
    to_parent_id: row.to_parent_id,
    outcome: row.outcome
  };
}

export function insertTopologyMoveLog(
  conn: Database,
  entry: InsertTopologyMoveLogInput,
  maxRows: number = TOPOLOGY_MOVE_LOG_MAX_ROWS
): number {
  const ts = entry.ts ?? Temporal.Now.instant().epochMilliseconds;
  const quota = Math.max(1, Math.trunc(maxRows));
  return runInImmediateTx(conn, () => {
    const info = conn
      .prepare(
        `INSERT INTO topology_move_logs (
          ts, node_id, node_name, from_attachment, to_attachment, from_parent_id, to_parent_id, outcome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ts,
        entry.node_id,
        entry.node_name,
        entry.from_attachment,
        entry.to_attachment,
        entry.from_parent_id,
        entry.to_parent_id,
        entry.outcome
      );
    conn
      .prepare(
        `DELETE FROM topology_move_logs
         WHERE id <= COALESCE(
           (SELECT id FROM topology_move_logs ORDER BY id DESC LIMIT 1 OFFSET ?),
           -1
         )`
      )
      .run(quota);
    return Number(info.lastInsertRowid);
  });
}

export function queryTopologyMoveLogs(
  conn: Database,
  filter: QueryTopologyMoveLogsFilter = {},
  maxRows: number = TOPOLOGY_MOVE_LOG_MAX_ROWS
): TopologyMoveLogListPayload {
  const limit = clampLogLimit(filter.limit, TOPOLOGY_MOVE_LOG_DEFAULT_LIMIT, Math.max(1, maxRows));
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (filter.outcome) {
    where.push('outcome = ?');
    params.push(filter.outcome);
  }
  const q = filter.q?.trim();
  if (q && q.length > 0) {
    const pattern = `%${escapeLikePattern(q.toLowerCase())}%`;
    where.push(
      `(LOWER(node_id) LIKE ? ESCAPE '\\' OR LOWER(node_name) LIKE ? ESCAPE '\\' OR LOWER(from_attachment) LIKE ? ESCAPE '\\' OR LOWER(to_attachment) LIKE ? ESCAPE '\\')`
    );
    params.push(pattern, pattern, pattern, pattern);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = conn
    .prepare(
      `SELECT id, ts, node_id, node_name, from_attachment, to_attachment, from_parent_id, to_parent_id, outcome
       FROM topology_move_logs ${whereSql}
       ORDER BY id DESC LIMIT ?`
    )
    .all(...params, limit) as Array<Record<string, unknown>>;

  const countRows = conn
    .prepare('SELECT outcome, COUNT(*) AS cnt FROM topology_move_logs GROUP BY outcome')
    .all() as Array<{ outcome?: unknown; cnt?: unknown }>;

  const counts: Record<TopologyMoveOutcome, number> = {
    alert: 0,
    batch: 0,
    grace: 0,
    frozen: 0
  };
  for (const r of countRows) {
    if (!isTopologyMoveOutcome(r.outcome)) {
      throw new Error(`Corrupt topology_move_logs outcome count row: ${String(r.outcome)}`);
    }
    counts[r.outcome] = Number(r.cnt ?? 0);
  }
  const total = counts.alert + counts.batch + counts.grace + counts.frozen;

  return {
    moves: rows.map(mapTopologyMoveLogRow),
    total,
    max_rows: Math.max(1, Math.trunc(maxRows)),
    counts
  };
}

export function clearTopologyMoveLogs(conn: Database): number {
  const info = conn.prepare('DELETE FROM topology_move_logs').run();
  return Number(info.changes ?? 0);
}
