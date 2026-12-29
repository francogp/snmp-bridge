/**
 * Authenticated HTTP route handlers for per-user Telegram opt-in alerts (`/topology/me/telegram*`).
 * Mounted before the `role !== 'admin'` gate in `src/server/main.ts` so both `admin` and `viewer`
 * can manage their own account notifications.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  getApplicableTelegramAlerts,
  isRecoveryOnlyAllowed,
  isTelegramAlertSettingMode,
  isTelegramNodeAlertKey,
  TELEGRAM_NODE_ALERT_BY_KEY,
  type TelegramAlertSettingMode,
  type TelegramNodeAlertKey
} from '../shared/alertRegistry.ts';
import type { AuthRole } from '../shared/auth.ts';
import {
  isPositivePrivateChatId,
  resolveEffectiveCooldownSec,
  TELEGRAM_LIMITS,
  type TelegramMePayload
} from '../shared/telegram.ts';
import { isTopologyNodeType, type TopologyNode } from '../shared/types.ts';
import { runInImmediateTx } from './db.ts';
import {
  isPlainObject,
  type JsonRouteContext,
  nowUnixSec,
  parseOptionalChatId,
  readCsrfJsonObject
} from './httpJson.ts';
import type { BridgeState } from './poller.ts';
import {
  type BulkNodeAlertDelta,
  clearInvalidatedDeliveryState,
  getUserTelegramSettings,
  getUserTelegramSubscriptions,
  replaceUserNodeTelegramAlerts,
  saveBulkUserNodeTelegramAlerts,
  upsertUserTelegramSettings
} from './telegramDb.ts';
import { findChatIdOwnerInDb, getManagedUser, UserConflictError } from './usersDb.ts';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_BAD_GATEWAY = 502;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MS_PER_SECOND = 1000;

export type TelegramRouteContext = JsonRouteContext;

const PATCH_ALLOWED_KEYS = new Set([
  'enabled',
  'chat_id',
  'thread_id',
  'notify_new_intruder',
  'notify_ip_conflict',
  'notify_topology_move',
  'notify_security_anomaly',
  'cooldown_sec'
]);

const TEST_RATE_BUCKETS = new Map<string, number[]>();

export function clearTelegramTestRateBucket(usernameLower: string): void {
  TEST_RATE_BUCKETS.delete(usernameLower.trim().toLowerCase());
}

const VIEWER_DEST_FORBIDDEN_KEYS = ['chat_id', 'thread_id'] as const;

function hasViewerDestinationField(body: Record<string, unknown>): boolean {
  return VIEWER_DEST_FORBIDDEN_KEYS.some((k) => k in body);
}

function resolveUserNode(state: BridgeState, nodeId: string): TopologyNode | null {
  const live = state.topologyPayload.nodes.find((n) => n.id === nodeId);
  if (live) return live;
  const off = state.db.getOfflineNodes().get(nodeId);
  if (off) {
    if (!isTopologyNodeType(off.node_type)) {
      throw new Error(`Invalid offline node_type for ${off.node_id}: ${off.node_type}`);
    }
    return {
      id: off.node_id,
      name: off.name,
      type: off.node_type,
      ip: off.ip ?? undefined,
      mac: off.mac ?? undefined,
      status: 'down',
      source: 'offline_retained'
    };
  }
  return null;
}

async function buildMePayload(
  state: BridgeState,
  usernameLower: string,
  role: AuthRole
): Promise<TelegramMePayload> {
  const conn = state.db.getConnection();
  const row = getUserTelegramSettings(conn, usernameLower);
  const subs = getUserTelegramSubscriptions(conn, usernameLower);
  const botUsername = state.telegramClient ? await state.telegramClient.getBotUsername() : null;
  const minCooldown =
    role === 'admin' ? TELEGRAM_LIMITS.cooldownMinAdmin : TELEGRAM_LIMITS.cooldownMinViewer;
  const viewerChatId =
    role === 'viewer' ? (getManagedUser(conn, usernameLower)?.telegram_chat_id ?? null) : null;
  return {
    bot: {
      enabled: state.s.telegramEnabled,
      configured: Boolean(state.telegramClient?.isConfigured()),
      bot_username: botUsername,
      protect_content: state.s.telegramProtectContent,
      hold_down_sec: state.s.telegramHoldDownSeconds,
      default_cooldown_sec: state.s.telegramCooldownSeconds,
      last_error: state.telegramClient?.getLastError(usernameLower) ?? null
    },
    can_edit_chat_id: role === 'admin',
    min_cooldown_sec: minCooldown,
    settings: {
      enabled: row?.enabled ?? false,
      chat_id: role === 'viewer' ? viewerChatId : (row?.chat_id ?? null),
      thread_id: role === 'viewer' ? null : (row?.thread_id ?? null),
      notify_new_intruder: row?.notify_new_intruder ?? false,
      notify_ip_conflict: row?.notify_ip_conflict ?? false,
      notify_topology_move: row?.notify_topology_move ?? false,
      notify_security_anomaly: row?.notify_security_anomaly ?? false,
      cooldown_sec: resolveEffectiveCooldownSec(
        row?.cooldown_sec ?? null,
        state.s.telegramCooldownSeconds,
        role
      )
    },
    subscriptions: subs
  };
}

type ParseNumberResult = {
  readonly ok: boolean;
  readonly value: number | null;
  readonly error?: string;
};

function parseOptionalThreadId(raw: unknown): ParseNumberResult {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    return { ok: false, value: null, error: 'thread_id must be an integer or null' };
  }
  if (raw < TELEGRAM_LIMITS.threadIdMin || raw > TELEGRAM_LIMITS.threadIdMax) {
    return { ok: false, value: null, error: 'thread_id out of range' };
  }
  return { ok: true, value: raw };
}

function checkTestRateLimit(usernameLower: string): number | null {
  const now = Temporal.Now.instant().epochMilliseconds;
  const winMs = TELEGRAM_LIMITS.testRateLimitWindowSec * MS_PER_SECOND;
  for (const [k, entries] of TEST_RATE_BUCKETS) {
    if (entries.every((t) => now - t >= winMs)) TEST_RATE_BUCKETS.delete(k);
  }
  const list = (TEST_RATE_BUCKETS.get(usernameLower) ?? []).filter((t) => now - t < winMs);
  if (list.length >= TELEGRAM_LIMITS.testRateLimitMax) {
    TEST_RATE_BUCKETS.set(usernameLower, list);
    return Math.max(1, Math.ceil((winMs - (now - list[0]!)) / MS_PER_SECOND));
  }
  list.push(now);
  TEST_RATE_BUCKETS.set(usernameLower, list);
  return null;
}

interface ParsedTelegramSettingsPatch {
  readonly status: 'ok';
  readonly entry: {
    readonly username_lower: string;
    readonly enabled: boolean;
    readonly chat_id: string | null;
    readonly thread_id: number | null;
    readonly notify_new_intruder: boolean;
    readonly notify_ip_conflict: boolean;
    readonly notify_topology_move: boolean;
    readonly notify_security_anomaly: boolean;
    readonly cooldown_sec: number | null;
    readonly updated_at: number;
  };
  readonly destChat: string | null;
  readonly destThread: number | null;
}

interface SettingsPatchError {
  readonly status: 'error';
  readonly statusCode: number;
  readonly detail: string;
}

function parseOptionalCooldownField(
  patch: Record<string, unknown>,
  prevCooldown: number | null,
  role: AuthRole
): { readonly status: 'ok'; readonly value: number | null } | SettingsPatchError {
  if (!('cooldown_sec' in patch)) {
    return { status: 'ok', value: prevCooldown };
  }
  if (patch.cooldown_sec === null) {
    return { status: 'ok', value: null };
  }
  const minCooldown =
    role === 'admin' ? TELEGRAM_LIMITS.cooldownMinAdmin : TELEGRAM_LIMITS.cooldownMinViewer;
  if (
    typeof patch.cooldown_sec !== 'number' ||
    !Number.isInteger(patch.cooldown_sec) ||
    patch.cooldown_sec < minCooldown ||
    patch.cooldown_sec > TELEGRAM_LIMITS.cooldownMax
  ) {
    return {
      status: 'error',
      statusCode: HTTP_BAD_REQUEST,
      detail: `cooldown_sec must be between ${String(minCooldown)} and ${String(TELEGRAM_LIMITS.cooldownMax)}`
    };
  }
  return { status: 'ok', value: patch.cooldown_sec };
}

function validateDestinationConstraints(opts: {
  readonly effEnabled: boolean;
  readonly effChatId: string | null;
  readonly effThreadId: number | null;
}): SettingsPatchError | null {
  const { effEnabled, effChatId, effThreadId } = opts;
  if (effChatId && isPositivePrivateChatId(effChatId) && effThreadId !== null) {
    return {
      status: 'error',
      statusCode: HTTP_BAD_REQUEST,
      detail: 'thread_id no aplica a chats privados numéricos'
    };
  }
  if (effEnabled && !effChatId) {
    return {
      status: 'error',
      statusCode: HTTP_BAD_REQUEST,
      detail: 'Configurá un chat_id antes de activar las alertas'
    };
  }
  return null;
}

function resolveSettingsDestinationFields(
  patch: Record<string, unknown>,
  usernameLower: string,
  prev: ReturnType<typeof getUserTelegramSettings>,
  role: AuthRole,
  state: BridgeState
):
  | {
      readonly status: 'ok';
      readonly effChatId: string | null;
      readonly effThreadId: number | null;
    }
  | SettingsPatchError {
  if (role === 'viewer') {
    const viewerChatId =
      getManagedUser(state.db.getConnection(), usernameLower)?.telegram_chat_id ?? null;
    return { status: 'ok', effChatId: viewerChatId, effThreadId: null };
  }
  const hasChatOverride = 'chat_id' in patch;
  let effChatId = prev?.chat_id ?? null;
  if (hasChatOverride) {
    const parsedChat = parseOptionalChatId(patch.chat_id);
    if (parsedChat.status !== 'ok') {
      return { status: 'error', statusCode: HTTP_BAD_REQUEST, detail: parsedChat.error };
    }
    effChatId = parsedChat.value;
  }
  let effThreadId = prev?.thread_id ?? null;
  if ('thread_id' in patch) {
    const parsedThread = parseOptionalThreadId(patch.thread_id);
    if (!parsedThread.ok) {
      return {
        status: 'error',
        statusCode: HTTP_BAD_REQUEST,
        detail: parsedThread.error ?? 'Invalid thread_id'
      };
    }
    effThreadId = parsedThread.value;
  }
  return { status: 'ok', effChatId, effThreadId };
}

function parseTelegramSettingsPatch(
  patch: Record<string, unknown>,
  usernameLower: string,
  prev: ReturnType<typeof getUserTelegramSettings>,
  role: AuthRole,
  state: BridgeState
): ParsedTelegramSettingsPatch | SettingsPatchError {
  for (const k of Object.keys(patch)) {
    if (!PATCH_ALLOWED_KEYS.has(k)) {
      return { status: 'error', statusCode: HTTP_BAD_REQUEST, detail: `Unknown field: ${k}` };
    }
  }
  if (role === 'viewer' && hasViewerDestinationField(patch)) {
    return {
      status: 'error',
      statusCode: HTTP_FORBIDDEN,
      detail: 'Solo un administrador puede modificar el destino de Telegram'
    };
  }
  const destParsed = resolveSettingsDestinationFields(patch, usernameLower, prev, role, state);
  if (destParsed.status !== 'ok') return destParsed;
  const { effChatId, effThreadId } = destParsed;
  const effEnabled =
    patch.enabled !== undefined ? Boolean(patch.enabled) : (prev?.enabled ?? false);
  const cooldownParsed = parseOptionalCooldownField(patch, prev?.cooldown_sec ?? null, role);
  if (cooldownParsed.status !== 'ok') return cooldownParsed;
  const constraintErr = validateDestinationConstraints({
    effEnabled,
    effChatId,
    effThreadId
  });
  if (constraintErr !== null) return constraintErr;
  const destChat = effChatId;
  const destThread = effThreadId;
  return {
    status: 'ok',
    entry: {
      username_lower: usernameLower,
      enabled: effEnabled,
      chat_id: role === 'viewer' ? null : effChatId,
      thread_id: role === 'viewer' ? null : effThreadId,
      notify_new_intruder:
        patch.notify_new_intruder !== undefined
          ? Boolean(patch.notify_new_intruder)
          : (prev?.notify_new_intruder ?? false),
      notify_ip_conflict:
        patch.notify_ip_conflict !== undefined
          ? Boolean(patch.notify_ip_conflict)
          : (prev?.notify_ip_conflict ?? false),
      notify_topology_move:
        patch.notify_topology_move !== undefined
          ? Boolean(patch.notify_topology_move)
          : (prev?.notify_topology_move ?? false),
      notify_security_anomaly:
        patch.notify_security_anomaly !== undefined
          ? Boolean(patch.notify_security_anomaly)
          : (prev?.notify_security_anomaly ?? false),
      cooldown_sec: cooldownParsed.value,
      updated_at: nowUnixSec()
    },
    destChat,
    destThread
  };
}

function applyTelegramSettingsSideEffects(
  state: BridgeState,
  usernameLower: string,
  prev: ReturnType<typeof getUserTelegramSettings>,
  parsed: ParsedTelegramSettingsPatch,
  role: AuthRole
): void {
  const { entry: nextEntry, destChat, destThread } = parsed;
  const disabledGlobals = new Set<string>();
  if (!nextEntry.notify_new_intruder) disabledGlobals.add('global:new_intruder');
  if (!nextEntry.notify_ip_conflict) disabledGlobals.add('global:ip_conflict');
  if (!nextEntry.notify_topology_move) disabledGlobals.add('global:topology_move');
  if (!nextEntry.notify_security_anomaly) disabledGlobals.add('global:security_anomaly');

  const conn = state.db.getConnection();
  const superAdminLower = state.s.authAdminUser.trim().toLowerCase();
  runInImmediateTx(conn, () => {
    if (role === 'admin' && nextEntry.chat_id !== null) {
      const owner = findChatIdOwnerInDb(conn, nextEntry.chat_id, superAdminLower, usernameLower);
      if (owner !== null) {
        throw new UserConflictError('telegram_chat_id', `El Chat ID ya está asignado a ${owner}`);
      }
    }
    upsertUserTelegramSettings(conn, nextEntry);
    clearInvalidatedDeliveryState(conn, usernameLower, nextEntry.enabled, disabledGlobals);
  });

  const prevDestChat = prev?.chat_id ?? null;
  const prevDestThread = prev?.thread_id ?? null;
  if (!nextEntry.enabled || prevDestChat !== destChat || prevDestThread !== destThread) {
    state.telegramClient?.cancelUser(usernameLower);
  }
  for (const gKey of disabledGlobals) {
    state.telegramClient?.cancelUserAlertKey(usernameLower, gKey);
  }
  if (destChat) state.telegramClient?.clearDestinationBreaker(destChat, destThread ?? null);
  state.telegramEvaluator?.reloadUserSettings(usernameLower);
  state.telegramEvaluator?.reloadDeliveryStateFromDb();
}

async function handleTelegramSettingsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  usernameLower: string,
  role: AuthRole,
  ctx: TelegramRouteContext
): Promise<boolean> {
  if (method === 'GET') {
    ctx.sendJson(res, HTTP_OK, await buildMePayload(state, usernameLower, role));
    return true;
  }
  const patch = await readCsrfJsonObject(req, res, ctx, method, 'PUT');
  if (!patch) return true;
  const prev = getUserTelegramSettings(state.db.getConnection(), usernameLower);
  const parsed = parseTelegramSettingsPatch(patch, usernameLower, prev, role, state);
  if (parsed.status !== 'ok') {
    ctx.sendJson(res, parsed.statusCode, { detail: parsed.detail });
    return true;
  }
  try {
    applyTelegramSettingsSideEffects(state, usernameLower, prev, parsed, role);
  } catch (err: unknown) {
    if (err instanceof Error && err instanceof UserConflictError) {
      ctx.sendJson(res, HTTP_CONFLICT, { detail: err.message });
      return true;
    }
    throw err;
  }
  ctx.sendJson(res, HTTP_OK, await buildMePayload(state, usernameLower, role));
  return true;
}

function resolveTestDestination(
  body: Record<string, unknown>,
  state: BridgeState,
  usernameLower: string,
  role: AuthRole
):
  | {
      readonly status: 'ok';
      readonly targetChat: string;
      readonly targetThread: number | null;
    }
  | SettingsPatchError {
  if (role === 'viewer' && hasViewerDestinationField(body)) {
    return {
      status: 'error',
      statusCode: HTTP_FORBIDDEN,
      detail: 'Solo un administrador puede especificar el destino de prueba'
    };
  }
  const conn = state.db.getConnection();
  const saved = getUserTelegramSettings(conn, usernameLower);
  const destParsed = resolveSettingsDestinationFields(body, usernameLower, saved, role, state);
  if (destParsed.status !== 'ok') return destParsed;
  const targetChat = destParsed.effChatId;
  const targetThread = destParsed.effThreadId;
  if (!targetChat) {
    return {
      status: 'error',
      statusCode: HTTP_BAD_REQUEST,
      detail: 'Indicá un chat_id válido para probar'
    };
  }
  if (isPositivePrivateChatId(targetChat) && targetThread !== null) {
    return {
      status: 'error',
      statusCode: HTTP_BAD_REQUEST,
      detail: 'thread_id no aplica a chats privados numéricos'
    };
  }
  return { status: 'ok', targetChat, targetThread };
}

async function handleTelegramTestRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  usernameLower: string,
  role: AuthRole,
  ctx: TelegramRouteContext
): Promise<boolean> {
  const body = await readCsrfJsonObject(req, res, ctx, method, 'POST');
  if (!body) return true;
  const dest = resolveTestDestination(body, state, usernameLower, role);
  if (dest.status !== 'ok') {
    ctx.sendJson(res, dest.statusCode, { detail: dest.detail });
    return true;
  }
  if (!state.telegramClient?.isConfigured()) {
    ctx.sendJson(res, HTTP_SERVICE_UNAVAILABLE, {
      detail: 'Bot de Telegram no habilitado o sin token en .env'
    });
    return true;
  }
  const retryAfter = checkTestRateLimit(usernameLower);
  if (retryAfter !== null) {
    ctx.sendJson(
      res,
      HTTP_TOO_MANY_REQUESTS,
      { detail: 'Demasiados envíos de prueba. Esperá antes de reintentar.' },
      { 'Retry-After': String(retryAfter) }
    );
    return true;
  }
  const sendRes = await state.telegramClient.sendTestMessage(dest.targetChat, dest.targetThread);
  if (!sendRes.ok) {
    ctx.sendJson(res, sendRes.status ?? HTTP_BAD_GATEWAY, {
      detail: sendRes.error ?? 'Error de Telegram'
    });
    return true;
  }
  ctx.sendJson(res, HTTP_OK, { ok: true });
  return true;
}

function parseAlertModeRecord<M extends TelegramAlertSettingMode>(
  raw: unknown,
  fieldLabel: string,
  guard: (v: unknown) => v is M,
  allowEmpty: boolean
):
  | { readonly status: 'ok'; readonly map: Partial<Record<TelegramNodeAlertKey, M>> }
  | { readonly status: 'error'; readonly error: string } {
  if (!isPlainObject(raw)) {
    return {
      status: 'error',
      error: `${fieldLabel} must be a plain object mapping alert keys to modes`
    };
  }
  const map: Partial<Record<TelegramNodeAlertKey, M>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isTelegramNodeAlertKey(k)) {
      return { status: 'error', error: `Unknown alert key: ${k}` };
    }
    if (!guard(v)) {
      return { status: 'error', error: `Invalid alert mode for '${k}': ${String(v)}` };
    }
    if (v === 'recovery_only' && !isRecoveryOnlyAllowed(k)) {
      return { status: 'error', error: `Mode 'recovery_only' is not allowed for '${k}'` };
    }
    map[k] = v;
  }
  if (!allowEmpty && Object.keys(map).length === 0) {
    return { status: 'error', error: `${fieldLabel} cannot be empty` };
  }
  return { status: 'ok', map };
}

function applyTransitionSideEffects(
  state: BridgeState,
  usernameLower: string,
  nodeId: string,
  transition: {
    readonly resetDeliveryKeys: readonly TelegramNodeAlertKey[];
    readonly downgradedToAlertKeys: readonly TelegramNodeAlertKey[];
  }
): void {
  if (transition.resetDeliveryKeys.length > 0) {
    state.telegramClient?.cancelUserNodeAlertTypes(
      usernameLower,
      nodeId,
      new Set(transition.resetDeliveryKeys)
    );
  }
  if (transition.downgradedToAlertKeys.length > 0) {
    const downSet = new Set(transition.downgradedToAlertKeys);
    state.telegramClient?.cancelUserNodeAlertTypes(usernameLower, nodeId, downSet, 'recovery');
    state.telegramEvaluator?.clearPendingRecoveryForNodeAlertTypes(usernameLower, nodeId, downSet);
  }
}

async function handleTelegramNodeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  usernameLower: string,
  role: AuthRole,
  ctx: TelegramRouteContext
): Promise<boolean> {
  const body = await readCsrfJsonObject(req, res, ctx, method, 'PUT');
  if (!body) return true;
  if (typeof body.id !== 'string' || !isPlainObject(body.alerts)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Body must contain id (string) and alerts (object)'
    });
    return true;
  }
  const nodeId = body.id.trim();
  if (!nodeId || nodeId.startsWith('hub:')) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Invalid or unsupported node id' });
    return true;
  }
  const parsed = parseAlertModeRecord(body.alerts, 'alerts', isTelegramAlertSettingMode, true);
  if (parsed.status !== 'ok') {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: parsed.error });
    return true;
  }
  const parsedKeys = Object.keys(parsed.map) as TelegramNodeAlertKey[];
  const conn = state.db.getConnection();
  const existingSubs = getUserTelegramSubscriptions(conn, usernameLower)[nodeId] ?? {};
  const existingKeys = Object.keys(existingSubs) as TelegramNodeAlertKey[];
  const node = resolveUserNode(state, nodeId);
  if (!node && existingKeys.length === 0 && parsedKeys.length > 0) {
    ctx.sendJson(res, HTTP_NOT_FOUND, { detail: `Node not found: ${nodeId}` });
    return true;
  }
  if (node) {
    if (node.type === 'hub') {
      ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Hub nodes do not support Telegram alerts' });
      return true;
    }
    const allowed = new Set(getApplicableTelegramAlerts(node, existingKeys).map((d) => d.key));
    for (const key of parsedKeys) {
      if (!allowed.has(key)) {
        ctx.sendJson(res, HTTP_BAD_REQUEST, {
          detail: `Alert '${key}' does not apply to node ${nodeId}`
        });
        return true;
      }
    }
  }
  const normalizedAlerts: Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>> = {};
  for (const [k, mode] of Object.entries(parsed.map) as Array<
    [TelegramNodeAlertKey, TelegramAlertSettingMode]
  >) {
    if (mode === 'off') {
      const desc = TELEGRAM_NODE_ALERT_BY_KEY.get(k);
      if (desc?.defaultMode !== 'alert') continue;
    }
    normalizedAlerts[k] = mode;
  }
  try {
    const transition = replaceUserNodeTelegramAlerts(
      conn,
      usernameLower,
      nodeId,
      normalizedAlerts,
      nowUnixSec()
    );
    applyTransitionSideEffects(state, usernameLower, nodeId, transition);
    state.telegramEvaluator?.reloadUserSubscriptions(usernameLower);
    state.telegramEvaluator?.reloadDeliveryStateFromDb();
  } catch (err) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Subscription error'
    });
    return true;
  }
  ctx.sendJson(res, HTTP_OK, await buildMePayload(state, usernameLower, role));
  return true;
}

function partitionBulkSetEntries(
  setEntries: ReadonlyArray<readonly [TelegramNodeAlertKey, TelegramAlertSettingMode]>
): {
  readonly hasNonOffEntry: boolean;
  readonly removeKeys: TelegramNodeAlertKey[];
  readonly persistOffEntries: Array<[TelegramNodeAlertKey, TelegramAlertSettingMode]>;
  readonly enableEntries: Array<[TelegramNodeAlertKey, TelegramAlertSettingMode]>;
} {
  const removeKeys: TelegramNodeAlertKey[] = [];
  const persistOffEntries: Array<[TelegramNodeAlertKey, TelegramAlertSettingMode]> = [];
  const enableEntries: Array<[TelegramNodeAlertKey, TelegramAlertSettingMode]> = [];
  for (const [key, mode] of setEntries) {
    if (mode === 'off') {
      const desc = TELEGRAM_NODE_ALERT_BY_KEY.get(key);
      if (desc?.defaultMode === 'alert') persistOffEntries.push([key, 'off']);
      else removeKeys.push(key);
    } else {
      enableEntries.push([key, mode]);
    }
  }
  return {
    hasNonOffEntry: enableEntries.length > 0,
    removeKeys,
    persistOffEntries,
    enableEntries
  };
}

async function handleTelegramBulkRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  state: BridgeState,
  usernameLower: string,
  role: AuthRole,
  ctx: TelegramRouteContext
): Promise<boolean> {
  const body = await readCsrfJsonObject(req, res, ctx, method, 'POST');
  if (!body) return true;
  if (!Array.isArray(body.node_ids) || !isPlainObject(body.set)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, {
      detail: 'Body must contain node_ids (array) and set (object)'
    });
    return true;
  }
  const nodeIds = [
    ...new Set(
      body.node_ids
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .map((v) => v.trim())
    )
  ];
  if (nodeIds.length === 0 || nodeIds.length > TELEGRAM_LIMITS.maxBulkNodes) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, {
      detail: `node_ids must have 1-${String(TELEGRAM_LIMITS.maxBulkNodes)} items`
    });
    return true;
  }
  const setParsed = parseAlertModeRecord(body.set, 'set', isTelegramAlertSettingMode, false);
  if (setParsed.status !== 'ok') {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: setParsed.error });
    return true;
  }
  const setEntries = Object.entries(setParsed.map) as Array<
    [TelegramNodeAlertKey, TelegramAlertSettingMode]
  >;
  const { hasNonOffEntry, removeKeys, persistOffEntries, enableEntries } =
    partitionBulkSetEntries(setEntries);
  const deltas: BulkNodeAlertDelta[] = [];
  for (const nodeId of nodeIds) {
    if (nodeId.startsWith('hub:')) {
      ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Hub nodes do not support Telegram alerts' });
      return true;
    }
    const node = resolveUserNode(state, nodeId);
    if (!node && hasNonOffEntry) {
      ctx.sendJson(res, HTTP_NOT_FOUND, { detail: `Node not found: ${nodeId}` });
      return true;
    }
    if (node?.type === 'hub') {
      ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Hub nodes do not support Telegram alerts' });
      return true;
    }
    const applicable = node ? new Set(getApplicableTelegramAlerts(node).map((d) => d.key)) : null;
    const setForNode = applicable
      ? [...enableEntries, ...persistOffEntries].filter(([k]) => applicable.has(k))
      : ([] as Array<[TelegramNodeAlertKey, TelegramAlertSettingMode]>);
    deltas.push({ nodeId, set: setForNode, remove: removeKeys });
  }
  try {
    const transitionsByNode = saveBulkUserNodeTelegramAlerts(
      state.db.getConnection(),
      usernameLower,
      deltas,
      nowUnixSec()
    );
    for (const [nId, transition] of transitionsByNode) {
      applyTransitionSideEffects(state, usernameLower, nId, transition);
    }
    state.telegramEvaluator?.reloadUserSubscriptions(usernameLower);
    state.telegramEvaluator?.reloadDeliveryStateFromDb();
  } catch (err) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, {
      detail: err instanceof Error ? err.message : 'Bulk subscription error'
    });
    return true;
  }
  ctx.sendJson(res, HTTP_OK, await buildMePayload(state, usernameLower, role));
  return true;
}

export async function handleTelegramRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  state: BridgeState,
  auth: { readonly username: string; readonly role: AuthRole } | null,
  ctx: TelegramRouteContext
): Promise<boolean> {
  if (!pathname.startsWith('/topology/me/telegram')) return false;
  if (!auth) {
    ctx.sendJson(res, HTTP_UNAUTHORIZED, {
      detail: 'Autenticación requerida para configurar alertas de Telegram'
    });
    return true;
  }
  const usernameLower = auth.username.trim().toLowerCase();
  const role = auth.role;

  switch (pathname) {
    case '/topology/me/telegram':
      return handleTelegramSettingsRoute(req, res, method, state, usernameLower, role, ctx);
    case '/topology/me/telegram/test':
      return handleTelegramTestRoute(req, res, method, state, usernameLower, role, ctx);
    case '/topology/me/telegram/node':
      return handleTelegramNodeRoute(req, res, method, state, usernameLower, role, ctx);
    case '/topology/me/telegram/subscriptions/bulk':
      return handleTelegramBulkRoute(req, res, method, state, usernameLower, role, ctx);
    default:
      ctx.sendJson(res, HTTP_NOT_FOUND, { detail: 'Not found' });
      return true;
  }
}
