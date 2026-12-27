/**
 * Admin-only HTTP route handlers for managed SQLite users and per-user Telegram chat ID whitelist
 * (`/topology/admin/users`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type AuthRole, MAX_AUTH_PASSWORD_LEN, MIN_AUTH_PASSWORD_LEN } from '../shared/auth.ts';
import {
  isAuthRole,
  MANAGED_USERNAME_RE,
  type ManagedUserSummary,
  type UsersListPayload
} from '../shared/users.ts';
import { type AuthService, hashPasswordAsync } from './auth.ts';
import {
  type JsonRouteContext,
  nowUnixSec,
  parseOptionalChatId,
  readCsrfJsonObject
} from './httpJson.ts';
import type { BridgeState } from './poller.ts';
import { clearTelegramTestRateBucket } from './telegramRoutes.ts';
import {
  createManagedUser,
  deleteManagedUserCascade,
  getManagedUser,
  listManagedUsers,
  updateManagedUser,
  UserConflictError
} from './usersDb.ts';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_CONFLICT = 409;

const ADMIN_CHAT_ID_ERROR = 'Los administradores configuran su Chat ID en Opciones → Telegram';

function logUserAudit(line: string): void {
  process.stdout.write(`${line}\n`);
}

function handleConflictOrThrow(res: ServerResponse, ctx: JsonRouteContext, err: unknown): boolean {
  if (err instanceof Error && err instanceof UserConflictError) {
    ctx.sendJson(res, HTTP_CONFLICT, { detail: err.message });
    return true;
  }
  throw err;
}

function buildUsersListPayload(auth: AuthService, state: BridgeState): UsersListPayload {
  const superAdminSummary: ManagedUserSummary = {
    username: auth.getSuperAdminUsername(),
    role: 'admin',
    active: true,
    is_super_admin: true,
    telegram_chat_id: null,
    created_at: null,
    updated_at: null
  };
  const managed = listManagedUsers(state.db.getConnection()).map<ManagedUserSummary>((u) => ({
    username: u.username,
    role: u.role,
    active: u.active,
    is_super_admin: false,
    telegram_chat_id: u.telegram_chat_id,
    created_at: u.created_at,
    updated_at: u.updated_at
  }));
  return { users: [superAdminSummary, ...managed] };
}

function validatePassword(
  raw: unknown
):
  | { readonly status: 'ok'; readonly value: string }
  | { readonly status: 'error'; readonly detail: string } {
  if (typeof raw !== 'string') {
    return { status: 'error', detail: 'password must be a string' };
  }
  if (raw.length < MIN_AUTH_PASSWORD_LEN || raw.length > MAX_AUTH_PASSWORD_LEN) {
    return {
      status: 'error',
      detail: `password length must be between ${String(MIN_AUTH_PASSWORD_LEN)} and ${String(MAX_AUTH_PASSWORD_LEN)}`
    };
  }
  return { status: 'ok', value: raw };
}

function validateRoleAndChatId(
  role: AuthRole,
  chatId: string | null
): { readonly statusCode: number; readonly detail: string } | null {
  if (role === 'admin' && chatId !== null) {
    return { statusCode: HTTP_BAD_REQUEST, detail: ADMIN_CHAT_ID_ERROR };
  }
  return null;
}

async function handlePostUser(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState,
  auth: AuthService,
  callerLower: string,
  ctx: JsonRouteContext
): Promise<boolean> {
  const body = await readCsrfJsonObject(req, res, ctx, 'POST', 'POST');
  if (!body) return true;

  const username = typeof body.username === 'string' ? body.username.trim() : '';
  if (!MANAGED_USERNAME_RE.test(username)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid username format (3-32 chars)' });
    return true;
  }
  if (auth.isSuperAdmin(username)) {
    ctx.sendJson(res, HTTP_CONFLICT, { detail: 'Username already exists' });
    return true;
  }
  const passParsed = validatePassword(body.password);
  if (passParsed.status !== 'ok') {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: passParsed.detail });
    return true;
  }
  if (!isAuthRole(body.role)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: "role must be 'admin' or 'viewer'" });
    return true;
  }
  const chatParsed = parseOptionalChatId(body.telegram_chat_id);
  if (chatParsed.status !== 'ok') {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: chatParsed.error });
    return true;
  }
  const active = body.active !== undefined ? Boolean(body.active) : true;
  const roleChatErr = validateRoleAndChatId(body.role, chatParsed.value);
  if (roleChatErr !== null) {
    ctx.sendJson(res, roleChatErr.statusCode, { detail: roleChatErr.detail });
    return true;
  }

  const { saltHex, hashHex } = await hashPasswordAsync(passParsed.value);
  const superAdminLower = auth.getSuperAdminUsername().toLowerCase();
  try {
    createManagedUser(
      state.db.getConnection(),
      {
        username,
        role: body.role,
        password_salt: saltHex,
        password_hash: hashHex,
        active,
        telegram_chat_id: chatParsed.value,
        now_ts: nowUnixSec()
      },
      superAdminLower
    );
  } catch (err: unknown) {
    return handleConflictOrThrow(res, ctx, err);
  }

  logUserAudit(
    `[users] create actor=${callerLower} target=${username.toLowerCase()} role=${body.role} active=${String(active)} chatIdSet=${String(chatParsed.value !== null)}`
  );
  ctx.sendJson(res, HTTP_CREATED, buildUsersListPayload(auth, state));
  return true;
}

interface ParsedUpdatePayload {
  readonly role?: AuthRole;
  readonly active?: boolean;
  readonly telegramChatId?: string | null;
  readonly hasChatId: boolean;
  readonly password?: string;
}

function parseUpdatePayload(
  body: Record<string, unknown>
):
  | { readonly status: 'ok'; readonly data: ParsedUpdatePayload }
  | { readonly status: 'error'; readonly detail: string } {
  let role: AuthRole | undefined;
  if ('role' in body && body.role !== undefined) {
    if (!isAuthRole(body.role)) {
      return { status: 'error', detail: "role must be 'admin' or 'viewer'" };
    }
    role = body.role;
  }
  const active = 'active' in body && body.active !== undefined ? Boolean(body.active) : undefined;
  const hasChatId = 'telegram_chat_id' in body && body.telegram_chat_id !== undefined;
  let telegramChatId: string | null | undefined;
  if (hasChatId) {
    const parsed = parseOptionalChatId(body.telegram_chat_id);
    if (parsed.status !== 'ok') {
      return { status: 'error', detail: parsed.error };
    }
    telegramChatId = parsed.value;
  }
  let password: string | undefined;
  if ('password' in body && body.password !== undefined) {
    const parsed = validatePassword(body.password);
    if (parsed.status !== 'ok') {
      return { status: 'error', detail: parsed.detail };
    }
    password = parsed.value;
  }
  if (role === undefined && active === undefined && !hasChatId && password === undefined) {
    return { status: 'error', detail: 'No fields to update' };
  }
  return { status: 'ok', data: { role, active, telegramChatId, hasChatId, password } };
}

function applyPostUpdateEffects(
  state: BridgeState,
  auth: AuthService,
  targetLower: string,
  prev: {
    readonly role: AuthRole;
    readonly active: boolean;
    readonly telegram_chat_id: string | null;
  },
  next: {
    readonly role: AuthRole;
    readonly active: boolean;
    readonly telegram_chat_id: string | null;
  },
  passwordReset: boolean
): void {
  const roleChanged = next.role !== prev.role;
  const deactivated = !next.active && prev.active;
  const chatChanged = next.telegram_chat_id !== prev.telegram_chat_id;

  if (deactivated || roleChanged || passwordReset) {
    auth.revokeUserSessions(targetLower);
  }
  if (deactivated || roleChanged || chatChanged) {
    state.telegramEvaluator?.clearUserPendingRecoveries(targetLower);
    state.telegramClient?.cancelUser(targetLower);
  }
  if (roleChanged || chatChanged) {
    state.telegramEvaluator?.reloadDeliveryStateFromDb();
  }
}

function resolveEffectiveChatId(
  nextRole: AuthRole,
  hasChatId: boolean,
  reqChatId: string | null | undefined,
  prevChatId: string | null
): { readonly value: string | null | undefined; readonly error: string | null } {
  if (nextRole === 'admin') {
    if (hasChatId && reqChatId !== null) {
      return { value: null, error: ADMIN_CHAT_ID_ERROR };
    }
    // Clear any leftover viewer chat ID when promoting viewer -> admin.
    return { value: null, error: null };
  }
  return { value: hasChatId ? reqChatId : prevChatId, error: null };
}

function parseRequiredUsernameField(
  body: Record<string, unknown>,
  res: ServerResponse,
  ctx: JsonRouteContext
): string | null {
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  if (!username) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'username is required' });
    return null;
  }
  return username;
}

async function handlePutUser(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState,
  auth: AuthService,
  callerLower: string,
  ctx: JsonRouteContext
): Promise<boolean> {
  const body = await readCsrfJsonObject(req, res, ctx, 'PUT', 'PUT');
  if (!body) return true;

  const username = parseRequiredUsernameField(body, res, ctx);
  if (username === null) return true;
  const targetLower = username.toLowerCase();
  if (auth.isSuperAdmin(username)) {
    ctx.sendJson(res, HTTP_FORBIDDEN, { detail: 'Super-admin account cannot be modified' });
    return true;
  }
  const parsed = parseUpdatePayload(body);
  if (parsed.status !== 'ok') {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: parsed.detail });
    return true;
  }
  const { data } = parsed;
  if (targetLower === callerLower && (data.active === false || data.role === 'viewer')) {
    ctx.sendJson(res, HTTP_FORBIDDEN, { detail: 'Cannot deactivate or demote yourself' });
    return true;
  }
  const existing = getManagedUser(state.db.getConnection(), targetLower);
  if (!existing) {
    ctx.sendJson(res, HTTP_NOT_FOUND, { detail: `User not found: ${username}` });
    return true;
  }
  const nextRole = data.role ?? existing.role;
  const effChat = resolveEffectiveChatId(
    nextRole,
    data.hasChatId,
    data.telegramChatId,
    existing.telegram_chat_id
  );
  if (effChat.error !== null) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: effChat.error });
    return true;
  }
  const roleChatErr = validateRoleAndChatId(nextRole, effChat.value ?? null);
  if (roleChatErr !== null) {
    ctx.sendJson(res, roleChatErr.statusCode, { detail: roleChatErr.detail });
    return true;
  }

  let nextSalt: string | undefined;
  let nextHash: string | undefined;
  if (data.password !== undefined) {
    const hashed = await hashPasswordAsync(data.password);
    nextSalt = hashed.saltHex;
    nextHash = hashed.hashHex;
  }

  let result: ReturnType<typeof updateManagedUser>;
  try {
    result = updateManagedUser(
      state.db.getConnection(),
      {
        username_lower: targetLower,
        role: data.role,
        active: data.active,
        telegram_chat_id: nextRole === 'admin' ? null : data.hasChatId ? effChat.value : undefined,
        password_salt: nextSalt,
        password_hash: nextHash,
        now_ts: nowUnixSec()
      },
      auth.getSuperAdminUsername().toLowerCase()
    );
  } catch (err: unknown) {
    return handleConflictOrThrow(res, ctx, err);
  }
  if (!result) {
    ctx.sendJson(res, HTTP_NOT_FOUND, { detail: `User not found: ${username}` });
    return true;
  }
  applyPostUpdateEffects(
    state,
    auth,
    targetLower,
    result.prev,
    result.next,
    data.password !== undefined
  );
  logUserAudit(
    `[users] update actor=${callerLower} target=${targetLower} role=${result.next.role} active=${String(result.next.active)} chatIdChanged=${String(result.next.telegram_chat_id !== result.prev.telegram_chat_id)} passwordReset=${String(data.password !== undefined)}`
  );
  ctx.sendJson(res, HTTP_OK, buildUsersListPayload(auth, state));
  return true;
}

async function handleDeleteUser(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeState,
  auth: AuthService,
  callerLower: string,
  ctx: JsonRouteContext
): Promise<boolean> {
  const body = await readCsrfJsonObject(req, res, ctx, 'DELETE', 'DELETE');
  if (!body) return true;

  const username = parseRequiredUsernameField(body, res, ctx);
  if (username === null) return true;
  const targetLower = username.toLowerCase();
  if (auth.isSuperAdmin(username) || targetLower === callerLower) {
    ctx.sendJson(res, HTTP_FORBIDDEN, { detail: 'Cannot delete super-admin or yourself' });
    return true;
  }
  const deleted = deleteManagedUserCascade(state.db.getConnection(), targetLower);
  if (!deleted) {
    ctx.sendJson(res, HTTP_NOT_FOUND, { detail: `User not found: ${username}` });
    return true;
  }
  auth.revokeUserSessions(targetLower);
  state.telegramEvaluator?.evictUser(targetLower);
  state.telegramClient?.cancelUser(targetLower);
  clearTelegramTestRateBucket(targetLower);
  logUserAudit(`[users] delete actor=${callerLower} target=${targetLower}`);
  ctx.sendJson(res, HTTP_OK, buildUsersListPayload(auth, state));
  return true;
}

export async function handleUserRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  state: BridgeState,
  auth: AuthService,
  resolvedUser: { readonly username: string; readonly role: AuthRole } | null,
  ctx: JsonRouteContext
): Promise<boolean> {
  if (pathname !== '/topology/admin/users') return false;
  if (!resolvedUser) {
    ctx.sendJson(res, HTTP_UNAUTHORIZED, { detail: 'Authentication required' });
    return true;
  }
  if (resolvedUser.role !== 'admin') {
    ctx.sendJson(res, HTTP_FORBIDDEN, { detail: 'Admin role required' });
    return true;
  }
  const callerLower = resolvedUser.username.trim().toLowerCase();
  switch (method) {
    case 'GET':
      ctx.sendJson(res, HTTP_OK, buildUsersListPayload(auth, state));
      return true;
    case 'POST':
      return handlePostUser(req, res, state, auth, callerLower, ctx);
    case 'PUT':
      return handlePutUser(req, res, state, auth, callerLower, ctx);
    case 'DELETE':
      return handleDeleteUser(req, res, state, auth, callerLower, ctx);
    default:
      ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
      return true;
  }
}
