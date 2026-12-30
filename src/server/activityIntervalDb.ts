/**
 * SQLite persistence for compact RLE node online/offline activity intervals (schema v16).
 * All timestamps (`start_ts`, `end_ts`) are strictly Unix epoch seconds.
 */
import type { Database } from 'node:sqlite';

import type { ActivityInterval, ActivityState } from '../shared/activityIntervals.ts';
import { runInImmediateTx } from './usersDb.ts';

export const ACTIVITY_INTERVALS_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS node_activity_intervals;
`;

export const ACTIVITY_INTERVALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS node_activity_intervals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('up', 'down')),
  start_ts INTEGER NOT NULL,
  end_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_node_activity_node_range
  ON node_activity_intervals(node_id, end_ts, start_ts);
CREATE UNIQUE INDEX IF NOT EXISTS idx_node_activity_open_unique
  ON node_activity_intervals(node_id) WHERE end_ts IS NULL;
`;

export interface OpenActivityInterval {
  readonly node_id: string;
  readonly state: ActivityState;
  readonly start_ts: number;
}

function isActivityState(value: unknown): value is ActivityState {
  return value === 'up' || value === 'down';
}

export function loadOpenActivityIntervals(conn: Database): Map<string, OpenActivityInterval> {
  const rows = conn
    .prepare('SELECT node_id, state, start_ts FROM node_activity_intervals WHERE end_ts IS NULL')
    .all() as Array<Record<string, unknown>>;
  const out = new Map<string, OpenActivityInterval>();
  for (const row of rows) {
    if (
      typeof row.node_id !== 'string' ||
      !isActivityState(row.state) ||
      typeof row.start_ts !== 'number'
    ) {
      throw new Error('Corrupt node_activity_intervals open row');
    }
    out.set(row.node_id, {
      node_id: row.node_id,
      state: row.state,
      start_ts: row.start_ts
    });
  }
  return out;
}

export function recordActivityTransition(
  conn: Database,
  nodeId: string,
  state: ActivityState,
  nowTs: number
): void {
  runInImmediateTx(conn, () => {
    const open = conn
      .prepare(
        'SELECT state, start_ts FROM node_activity_intervals WHERE node_id = ? AND end_ts IS NULL'
      )
      .get(nodeId) as { state?: unknown; start_ts?: unknown } | undefined;
    if (open) {
      if (!isActivityState(open.state) || typeof open.start_ts !== 'number') {
        throw new Error('Corrupt node_activity_intervals open row');
      }
      if (nowTs < open.start_ts) {
        throw new Error(
          `Activity transition clock skew for '${nodeId}': nowTs (${String(nowTs)}) is earlier than open start_ts (${String(open.start_ts)})`
        );
      }
      if (open.state === state) return;
      if (open.start_ts === nowTs) {
        conn
          .prepare(
            'UPDATE node_activity_intervals SET state = ? WHERE node_id = ? AND end_ts IS NULL'
          )
          .run(state, nodeId);
        return;
      }
      conn
        .prepare(
          'UPDATE node_activity_intervals SET end_ts = ? WHERE node_id = ? AND end_ts IS NULL'
        )
        .run(nowTs, nodeId);
    }
    conn
      .prepare(
        'INSERT INTO node_activity_intervals (node_id, state, start_ts, end_ts) VALUES (?, ?, ?, NULL)'
      )
      .run(nodeId, state, nowTs);
  });
}

export function closeOpenActivityInterval(conn: Database, nodeId: string, nowTs: number): number {
  const info = conn
    .prepare('UPDATE node_activity_intervals SET end_ts = ? WHERE node_id = ? AND end_ts IS NULL')
    .run(nowTs, nodeId);
  return Number(info.changes);
}

export function queryActivityIntervals(
  conn: Database,
  nodeId: string,
  fromTs: number,
  toTs: number
): ActivityInterval[] {
  const rows = conn
    .prepare(
      `SELECT start_ts, end_ts, state
       FROM node_activity_intervals
       WHERE node_id = ?
         AND (end_ts IS NULL OR end_ts > ?)
         AND start_ts < ?
       ORDER BY start_ts ASC, id ASC`
    )
    .all(nodeId, fromTs, toTs) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    if (
      typeof row.start_ts !== 'number' ||
      (row.end_ts !== null && typeof row.end_ts !== 'number') ||
      !isActivityState(row.state)
    ) {
      throw new Error('Corrupt node_activity_intervals row');
    }
    return {
      start_ts: row.start_ts,
      end_ts: row.end_ts,
      state: row.state
    };
  });
}

export function pruneClosedActivityIntervals(conn: Database, cutoffTs: number): number {
  const info = conn
    .prepare('DELETE FROM node_activity_intervals WHERE end_ts IS NOT NULL AND end_ts < ?')
    .run(cutoffTs);
  return Number(info.changes);
}
