/**
 * Shared DTOs, constants, and guards for the general Telegram send history log.
 */
import type { TelegramNotificationKind } from './telegram.ts';

export const TELEGRAM_SEND_LOG_MAX_ROWS = 1_000;
export const TELEGRAM_SEND_LOG_DEFAULT_LIMIT = 200;
export const TELEGRAM_SEND_LOG_MIN_ROWS = 50;
export const TELEGRAM_SEND_LOG_MAX_CAP = 50_000;

export function isTelegramSendKind(value: unknown): value is TelegramNotificationKind {
  return value === 'alert' || value === 'recovery' || value === 'online';
}

export interface TelegramSendLogEntry {
  readonly id: number;
  /** Unix epoch milliseconds (compatible with formatErrorTimestamp). */
  readonly ts: number;
  readonly username_lower: string;
  readonly node_id: string;
  readonly node_name: string;
  readonly alert_key: string;
  readonly kind: TelegramNotificationKind;
  readonly summary: string;
}

export interface TelegramSendLogCounts {
  readonly alert: number;
  readonly recovery: number;
  readonly online: number;
}

export interface TelegramSendLogListPayload {
  readonly logs: readonly TelegramSendLogEntry[];
  readonly total: number;
  readonly counts: TelegramSendLogCounts;
  readonly max_rows: number;
  readonly is_admin: boolean;
}
