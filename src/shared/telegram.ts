/**
 * Shared Telegram opt-in alert DTOs, validation bounds, role-clamped cooldown helpers,
 * and runtime type guards. Intentionally free of DOM and Node.js imports.
 */
import {
  isRecoveryOnlyAllowed,
  isTelegramAlertSettingMode,
  isTelegramNodeAlertKey,
  type TelegramAlertSettingMode,
  type TelegramGlobalEventKey,
  type TelegramNodeAlertKey
} from './alertRegistry.ts';
import type { AuthRole } from './auth.ts';
import { isNullableString } from './normalize.ts';

export const TELEGRAM_CHAT_ID_RE =
  /^-?[1-9][0-9]{4,19}$|^@[A-Za-z](?!.*__)[A-Za-z0-9_]{3,30}[A-Za-z0-9]$/;

export const TELEGRAM_LIMITS = {
  cooldownMinViewer: 60,
  cooldownMinAdmin: 0,
  cooldownMax: 86_400,
  threadIdMin: 1,
  threadIdMax: 2_147_483_647,
  maxBulkNodes: 500,
  maxSubsPerUser: 5_000,
  maxQueueGlobal: 200,
  maxQueuePerUser: 50,
  testRateLimitMax: 5,
  testRateLimitWindowSec: 60,
  maxFieldChars: 256,
  maxMessageChars: 4096
} as const;

export function resolveEffectiveCooldownSec(
  dbCooldownSec: number | null,
  envDefaultSec: number,
  role: AuthRole
): number {
  const minCooldown =
    role === 'admin' ? TELEGRAM_LIMITS.cooldownMinAdmin : TELEGRAM_LIMITS.cooldownMinViewer;
  return Math.max(minCooldown, dbCooldownSec ?? envDefaultSec);
}

export function isPositivePrivateChatId(chatId: string): boolean {
  return /^[1-9][0-9]{4,19}$/.test(chatId);
}

export function normalizeTelegramChatId(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('@') ? trimmed.toLowerCase() : trimmed;
}

export interface TelegramBotPublicStatus {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly bot_username: string | null;
  readonly protect_content: boolean;
  readonly hold_down_sec: number;
  readonly default_cooldown_sec: number;
  readonly last_error: string | null;
}

export interface UserTelegramSettings {
  readonly enabled: boolean;
  readonly chat_id: string | null;
  readonly thread_id: number | null;
  readonly notify_new_intruder: boolean;
  readonly notify_ip_conflict: boolean;
  readonly notify_topology_move: boolean;
  readonly notify_security_anomaly: boolean;
  readonly cooldown_sec: number;
}

export type TelegramNodeId = string & { readonly __telegramNodeIdBrand?: 'TelegramNodeId' };

export type TelegramNodeAlertModeMap = Readonly<
  Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>>
>;

export type TelegramNotificationKind = 'alert' | 'recovery' | 'online';

export interface TelegramMePayload {
  readonly bot: TelegramBotPublicStatus;
  readonly can_edit_chat_id: boolean;
  readonly min_cooldown_sec: number;
  readonly settings: UserTelegramSettings;
  readonly subscriptions: Readonly<Record<TelegramNodeId, TelegramNodeAlertModeMap>>;
}

export interface UserTelegramSettingsPatch {
  readonly enabled?: boolean;
  readonly chat_id?: string | null;
  readonly thread_id?: number | null;
  readonly notify_new_intruder?: boolean;
  readonly notify_ip_conflict?: boolean;
  readonly notify_topology_move?: boolean;
  readonly notify_security_anomaly?: boolean;
  readonly cooldown_sec?: number | null;
}

export interface TelegramTestBody {
  readonly chat_id?: string | null;
  readonly thread_id?: number | null;
}

export interface TelegramTestResult {
  readonly ok: boolean;
}

export interface BulkTelegramBody {
  readonly node_ids: readonly string[];
  readonly set: Readonly<Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>>>;
}

export interface TelegramNotificationEvent {
  readonly deliverySeq: number;
  readonly usernameLower: string;
  readonly role: AuthRole;
  readonly chatId: string;
  readonly threadId: number | null;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly alertKey: string;
  readonly iconKey: TelegramNodeAlertKey | TelegramGlobalEventKey;
  readonly kind: TelegramNotificationKind;
  readonly reason: string;
  readonly location?: string | null;
  readonly ts: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableFiniteNumber(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

type FieldValidatorKind = 'bool' | 'num' | 'str|null' | 'num|null';
type ShapeEntry = readonly [string, FieldValidatorKind];

function matchesShape(raw: unknown, shape: readonly ShapeEntry[]): boolean {
  if (!isPlainRecord(raw)) return false;
  for (const [key, kind] of shape) {
    const val = raw[key];
    if (kind === 'bool' && typeof val !== 'boolean') return false;
    if (kind === 'num' && (typeof val !== 'number' || !Number.isFinite(val))) return false;
    if (kind === 'str|null' && !isNullableString(val)) return false;
    if (kind === 'num|null' && !isNullableFiniteNumber(val)) return false;
  }
  return true;
}

const BOT_STATUS_SHAPE: readonly ShapeEntry[] = [
  ['enabled', 'bool'],
  ['configured', 'bool'],
  ['bot_username', 'str|null'],
  ['protect_content', 'bool'],
  ['hold_down_sec', 'num'],
  ['default_cooldown_sec', 'num'],
  ['last_error', 'str|null']
];

const USER_SETTINGS_SHAPE: readonly ShapeEntry[] = [
  ['enabled', 'bool'],
  ['chat_id', 'str|null'],
  ['thread_id', 'num|null'],
  ['notify_new_intruder', 'bool'],
  ['notify_ip_conflict', 'bool'],
  ['notify_topology_move', 'bool'],
  ['notify_security_anomaly', 'bool'],
  ['cooldown_sec', 'num']
];

function isTelegramBotPublicStatus(raw: unknown): raw is TelegramBotPublicStatus {
  return matchesShape(raw, BOT_STATUS_SHAPE);
}

function isUserTelegramSettings(raw: unknown): raw is UserTelegramSettings {
  return matchesShape(raw, USER_SETTINGS_SHAPE);
}

export function isTelegramMePayload(raw: unknown): raw is TelegramMePayload {
  if (!isPlainRecord(raw)) return false;
  if (!isTelegramBotPublicStatus(raw.bot)) return false;
  if (typeof raw.can_edit_chat_id !== 'boolean') return false;
  if (typeof raw.min_cooldown_sec !== 'number' || !Number.isFinite(raw.min_cooldown_sec)) {
    return false;
  }
  if (!isUserTelegramSettings(raw.settings)) return false;
  if (!isPlainRecord(raw.subscriptions)) return false;
  for (const val of Object.values(raw.subscriptions)) {
    if (!isPlainRecord(val)) return false;
    for (const [k, v] of Object.entries(val)) {
      if (!isTelegramNodeAlertKey(k) || !isTelegramAlertSettingMode(v)) return false;
      if (v === 'recovery_only' && !isRecoveryOnlyAllowed(k)) return false;
    }
  }
  return true;
}
