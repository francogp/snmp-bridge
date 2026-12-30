/**
 * Shared SQLite log-store helpers reused by `errorLogDb.ts`, `topologyMoveLogDb.ts`,
 * and `securityAnomalyLogDb.ts`.
 */
import type { Database } from 'node:sqlite';

export type PrunableLogTable =
  | 'topology_move_logs'
  | 'security_anomaly_logs'
  | 'telegram_send_logs';

function resolvePrunableTableName(tableName: PrunableLogTable): PrunableLogTable {
  switch (tableName) {
    case 'topology_move_logs':
      return 'topology_move_logs';
    case 'security_anomaly_logs':
      return 'security_anomaly_logs';
    case 'telegram_send_logs':
      return 'telegram_send_logs';
    default: {
      const exhaustive: never = tableName;
      throw new Error(`Unsupported prunable log table: ${String(exhaustive)}`);
    }
  }
}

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
  const table = resolvePrunableTableName(tableName);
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
