/**
 * Shared SQLite log-store helpers reused by `errorLogDb.ts` and `topologyMoveLogDb.ts`.
 */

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
