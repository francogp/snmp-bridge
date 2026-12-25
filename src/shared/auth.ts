/**
 * Shared authentication role, session payload, and history range contracts.
 * Intentionally free of server or browser imports.
 */

const AUTH_ROLES = ['admin', 'viewer'] as const;
export type AuthRole = (typeof AUTH_ROLES)[number];

export interface AuthSessionPayload {
  readonly authenticated: boolean;
  readonly username: string | null;
  readonly role: AuthRole | null;
  readonly expires_at: number | null;
  readonly public_viewer_enabled: boolean;
}

export interface LoginRequestPayload {
  readonly username: string;
  readonly password: string;
}

export const MAX_AUTH_USERNAME_LEN = 64;
export const MAX_AUTH_PASSWORD_LEN = 256;
export const MIN_AUTH_PASSWORD_LEN = 8;
export const MIN_AUTH_SESSION_SECRET_LEN = 32;

const HOURS_DAY = 24;
const HOURS_WEEK = 168;
const HOURS_MONTH = 720;
const HOURS_QUARTER = 2160;

export const HISTORY_RANGE_OPTIONS_HOURS = [
  HOURS_DAY,
  HOURS_WEEK,
  HOURS_MONTH,
  HOURS_QUARTER
] as const;
export type HistoryRangeHours = (typeof HISTORY_RANGE_OPTIONS_HOURS)[number];

export function isHistoryRangeHours(value: number): value is HistoryRangeHours {
  return (
    value === HOURS_DAY || value === HOURS_WEEK || value === HOURS_MONTH || value === HOURS_QUARTER
  );
}

export function formatRangeLabel(hours: number): string {
  if (hours === HOURS_DAY) return '24h';
  if (hours === HOURS_WEEK) return '7d';
  if (hours === HOURS_MONTH) return '30d';
  if (hours === HOURS_QUARTER) return '90d';
  return `${String(hours)}h`;
}
