/**
 * Shared SQLite log-store helpers reused by `errorLogDb.ts`, `topologyMoveLogDb.ts`,
 * and `securityAnomalyLogDb.ts`.
 */
import type { Database } from 'node:sqlite';

export type PrunableLogTable = 'topology_move_logs' | 'security_anomaly_logs';

export function escapeLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function clampLogLimit(
  rawLimit: number | undefined,
  defaultLimit: number,
  maxLimit: number
): number {
  const value = rawLimit ?? defaultLimit;
  if (!Number.isFinite(value)) return defaultLimit;
  return Math.max(1, Math.min(maxLimit, Math.trunc(value)));
}

export function pruneLogTableByMaxRows(
  conn: Database,
  tableName: PrunableLogTable,
  maxRows: number
): void {
  const quota = Math.max(1, Math.trunc(maxRows));
  const table = tableName === 'topology_move_logs' ? 'topology_move_logs' : 'security_anomaly_logs';
  conn
    .prepare(
      `DELETE FROM ${table}
       WHERE id <= COALESCE(
         (SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?),
         -1
       )`
    )
    .run(quota);
}
