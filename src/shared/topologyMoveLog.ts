/**
 * Shared topology-move diagnostic log DTOs and strict domain validators used by
 * the server SQLite store, admin API routes, and Opciones -> Cambios tab.
 */

export type TopologyMoveOutcome = 'alert' | 'batch' | 'grace' | 'frozen';

export interface TopologyMoveLogEntry {
  readonly id: number;
  readonly ts: number;
  readonly node_id: string;
  readonly node_name: string;
  readonly from_attachment: string;
  readonly to_attachment: string;
  readonly from_parent_id: string | null;
  readonly to_parent_id: string | null;
  readonly outcome: TopologyMoveOutcome;
}

export interface TopologyMoveLogListPayload {
  readonly moves: readonly TopologyMoveLogEntry[];
  readonly total: number;
  readonly max_rows: number;
  readonly counts: Readonly<Record<TopologyMoveOutcome, number>>;
}

export const TOPOLOGY_MOVE_LOG_MAX_ROWS = 1_000;
export const TOPOLOGY_MOVE_LOG_DEFAULT_LIMIT = 200;

export function isTopologyMoveOutcome(value: unknown): value is TopologyMoveOutcome {
  return value === 'alert' || value === 'batch' || value === 'grace' || value === 'frozen';
}
