/**
 * SQLite persistence helpers for managed multi-user accounts (`auth_users`).
 */
import type { Database } from 'node:sqlite';

import type { AuthRole } from '../shared/auth.ts';
import { asText } from '../shared/normalize.ts';
import { normalizeTelegramChatId } from '../shared/telegram.ts';
import { clearInvalidatedDeliveryState } from './telegramDb.ts';

export const USERS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS auth_users (
  username_lower TEXT PRIMARY KEY,
  username TEXT NOT NULL CHECK (LENGTH(TRIM(username)) BETWEEN 3 AND 32),
  role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  telegram_chat_id TEXT UNIQUE CHECK (
    telegram_chat_id IS NULL OR
    (LENGTH(telegram_chat_id) > 0 AND telegram_chat_id = LOWER(telegram_chat_id))
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (username_lower = LOWER(username))
);
CREATE INDEX IF NOT EXISTS idx_auth_users_active ON auth_users(active);
`;

export const USERS_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS auth_users;
`;

export interface DbManagedUser {
  readonly username_lower: string;
  readonly username: string;
  readonly role: AuthRole;
  readonly password_salt: string;
  readonly password_hash: string;
  readonly active: boolean;
  readonly telegram_chat_id: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface DbManagedUserInsert {
  readonly username: string;
  readonly role: AuthRole;
  readonly password_salt: string;
  readonly password_hash: string;
  readonly active: boolean;
  readonly telegram_chat_id: string | null;
  readonly now_ts: number;
}

export interface DbManagedUserUpdate {
  readonly username_lower: string;
  readonly role?: AuthRole;
  readonly active?: boolean;
  readonly telegram_chat_id?: string | null;
  readonly password_salt?: string;
  readonly password_hash?: string;
  readonly now_ts: number;
}

export type UserConflictField = 'username' | 'telegram_chat_id';

export class UserConflictError extends Error {
  public readonly field: UserConflictField;

  public constructor(field: UserConflictField, message: string) {
    super(message);
    this.name = 'UserConflictError';
    this.field = field;
  }
}

export function runInImmediateTx<T>(db: Database, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function mapManagedUserRow(row: Record<string, unknown>): DbManagedUser {
  const roleRaw = asText(row.role);
  if (roleRaw !== 'admin' && roleRaw !== 'viewer') {
    throw new Error(`Invalid auth_users.role in SQLite: ${roleRaw}`);
  }
  const chatRaw = row.telegram_chat_id;
  return {
    username_lower: asText(row.username_lower),
    username: asText(row.username),
    role: roleRaw,
    password_salt: asText(row.password_salt),
    password_hash: asText(row.password_hash),
    active: Number(row.active ?? 0) === 1,
    telegram_chat_id: typeof chatRaw === 'string' && chatRaw.length > 0 ? chatRaw : null,
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0)
  };
}

function normalizeOptionalChat(chatId: string | null): string | null {
  if (chatId === null) return null;
  const trimmed = normalizeTelegramChatId(chatId);
  return trimmed.length > 0 ? trimmed : null;
}

function mapConstraintError(err: unknown): never {
  if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
    if (err.message.includes('telegram_chat_id')) {
      throw new UserConflictError('telegram_chat_id', 'El Chat ID ya está asignado a otro usuario');
    }
    throw new UserConflictError('username', 'El nombre de usuario ya existe');
  }
  throw err;
}

export function listManagedUsers(conn: Database): DbManagedUser[] {
  const rows = conn
    .prepare(
      `SELECT username_lower, username, role, password_salt, password_hash,
              active, telegram_chat_id, created_at, updated_at
       FROM auth_users
       ORDER BY username_lower ASC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapManagedUserRow);
}

export function getManagedUser(conn: Database, usernameLower: string): DbManagedUser | null {
  const row = conn
    .prepare(
      `SELECT username_lower, username, role, password_salt, password_hash,
              active, telegram_chat_id, created_at, updated_at
       FROM auth_users
       WHERE username_lower = ?`
    )
    .get(usernameLower.trim().toLowerCase()) as Record<string, unknown> | undefined;
  return row ? mapManagedUserRow(row) : null;
}

export function findChatIdOwnerInDb(
  conn: Database,
  normalizedChatId: string,
  superAdminLower: string,
  excludeUsernameLower?: string
): string | null {
  const exclude = excludeUsernameLower?.trim().toLowerCase() ?? '';
  const authRow = conn
    .prepare(
      `SELECT username_lower
       FROM auth_users
       WHERE telegram_chat_id = ?
         AND username_lower != ?
       LIMIT 1`
    )
    .get(normalizedChatId, exclude) as { username_lower?: string } | undefined;
  if (typeof authRow?.username_lower === 'string') {
    return authRow.username_lower;
  }

  const tgRow = conn
    .prepare(
      `SELECT username_lower
       FROM user_telegram_settings
       WHERE LOWER(chat_id) = ?
         AND username_lower != ?
         AND (
           username_lower = ?
           OR username_lower IN (SELECT username_lower FROM auth_users WHERE role = 'admin' AND active = 1)
         )
       LIMIT 1`
    )
    .get(normalizedChatId, exclude, superAdminLower.trim().toLowerCase()) as
    | { username_lower?: string }
    | undefined;
  return typeof tgRow?.username_lower === 'string' ? tgRow.username_lower : null;
}

export function createManagedUser(
  conn: Database,
  row: DbManagedUserInsert,
  superAdminLower: string
): void {
  const usernameLower = row.username.trim().toLowerCase();
  const chatId = normalizeOptionalChat(row.telegram_chat_id);
  runInImmediateTx(conn, () => {
    assertChatIdAvailable(conn, chatId, superAdminLower, '');
    try {
      conn
        .prepare(
          `INSERT INTO auth_users
             (username_lower, username, role, password_salt, password_hash, active, telegram_chat_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          usernameLower,
          row.username.trim(),
          row.role,
          row.password_salt,
          row.password_hash,
          row.active ? 1 : 0,
          chatId,
          row.now_ts,
          row.now_ts
        );
    } catch (err) {
      mapConstraintError(err);
    }
  });
}

function assertChatIdAvailable(
  conn: Database,
  nextChatId: string | null,
  superAdminLower: string,
  excludeLower: string
): void {
  if (nextChatId === null) return;
  const owner = findChatIdOwnerInDb(conn, nextChatId, superAdminLower, excludeLower);
  if (owner !== null) {
    throw new UserConflictError('telegram_chat_id', `El Chat ID ya está asignado a ${owner}`);
  }
}

export function updateManagedUser(
  conn: Database,
  input: DbManagedUserUpdate,
  superAdminLower: string
): { readonly prev: DbManagedUser; readonly next: DbManagedUser } | null {
  const usernameLower = input.username_lower.trim().toLowerCase();
  return runInImmediateTx(conn, () => {
    const prev = getManagedUser(conn, usernameLower);
    if (!prev) return null;

    const nextRole = input.role ?? prev.role;
    const nextActive = input.active ?? prev.active;
    const nextChatId =
      input.telegram_chat_id === undefined
        ? prev.telegram_chat_id
        : normalizeOptionalChat(input.telegram_chat_id);
    const nextSalt = input.password_salt ?? prev.password_salt;
    const nextHash = input.password_hash ?? prev.password_hash;

    if (nextChatId !== prev.telegram_chat_id) {
      assertChatIdAvailable(conn, nextChatId, superAdminLower, usernameLower);
    }

    try {
      conn
        .prepare(
          `UPDATE auth_users
           SET role = ?, active = ?, telegram_chat_id = ?,
               password_salt = ?, password_hash = ?, updated_at = ?
           WHERE username_lower = ?`
        )
        .run(
          nextRole,
          nextActive ? 1 : 0,
          nextChatId,
          nextSalt,
          nextHash,
          input.now_ts,
          usernameLower
        );
    } catch (err) {
      mapConstraintError(err);
    }

    const roleChanged = nextRole !== prev.role;
    const passwordChanged = nextHash !== prev.password_hash;
    const chatChanged = nextChatId !== prev.telegram_chat_id;

    if (!nextActive || roleChanged || passwordChanged) {
      conn.prepare('DELETE FROM auth_sessions WHERE LOWER(username) = ?').run(usernameLower);
    }
    if (chatChanged || roleChanged) {
      clearInvalidatedDeliveryState(conn, usernameLower, false, new Set());
    }

    const next: DbManagedUser = {
      ...prev,
      role: nextRole,
      active: nextActive,
      telegram_chat_id: nextChatId,
      password_salt: nextSalt,
      password_hash: nextHash,
      updated_at: input.now_ts
    };
    return { prev, next };
  });
}

export function deleteManagedUserCascade(conn: Database, usernameLower: string): boolean {
  const norm = usernameLower.trim().toLowerCase();
  return runInImmediateTx(conn, () => {
    conn.prepare('DELETE FROM telegram_delivery_state WHERE username_lower = ?').run(norm);
    conn.prepare('DELETE FROM user_node_telegram_alerts WHERE username_lower = ?').run(norm);
    conn.prepare('DELETE FROM user_telegram_settings WHERE username_lower = ?').run(norm);
    conn.prepare('DELETE FROM auth_sessions WHERE LOWER(username) = ?').run(norm);
    const res = conn.prepare('DELETE FROM auth_users WHERE username_lower = ?').run(norm);
    return Number(res.changes) > 0;
  });
}
