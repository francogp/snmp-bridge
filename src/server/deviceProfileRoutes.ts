/**
 * Admin-only HTTP routes for non-secret Device Profile Templates (`device_profiles`)
 * and per-node profile assignments (`node_overrides.device_profile_id`):
 *
 *   GET    /topology/admin/device-profiles
 *   POST   /topology/admin/device-profiles
 *   PUT    /topology/admin/device-profiles/:id
 *   DELETE /topology/admin/device-profiles/:id
 *   PUT    /topology/admin/nodes/:nodeId/device-profile
 *
 * Security model:
 * - Requires authenticated `role === 'admin'`, `Cache-Control: no-store`.
 * - Mutating requests (`POST`, `PUT`, `DELETE`) require CSRF JSON gates (`readCsrfJsonObject`).
 *   `DELETE` expects `{}` with `Content-Type: application/json`.
 * - Does NOT require vault step-up (100% non-secret metadata) and does NOT depend on `if (vault)`.
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import { isDeviceKind, type DeviceKind } from '../shared/deviceKinds.ts';
import {
  DEVICE_PROFILE_NAME_MAX_LEN,
  normalizeDeviceProfileProtocols,
  type AssignNodeProfileResponse,
  type CreateDeviceProfileInput,
  type DeviceProfileDeleteResponse,
  type DeviceProfileMutationResponse,
  type DeviceProfilesListResponse,
  type UpdateDeviceProfileInput
} from '../shared/deviceProfiles.ts';
import { hasControlChar } from '../shared/normalize.ts';
import type { NodeDeviceProtocol } from '../shared/vault.ts';
import type { ResolvedSession } from './auth.ts';
import type { MetricsDB } from './db.ts';
import { DeviceProfileMutationError } from './deviceProfilesDb.ts';
import { readCsrfJsonObject, type JsonRouteContext } from './httpJson.ts';
import { assertAllowedDeviceTarget } from './ssrfGuard.ts';
import { validateNodeId } from './vaultValidation.ts';

const PROFILES_BASE = '/topology/admin/device-profiles';
const PROFILES_ITEM_PREFIX = '/topology/admin/device-profiles/';
const NODES_BASE = '/topology/admin/nodes/';
const PROFILE_SUFFIX = '/device-profile';

const NO_STORE_HEADERS: OutgoingHttpHeaders = {
  'cache-control': 'no-store, no-cache, must-revalidate',
  pragma: 'no-cache',
  expires: '0'
};

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_METHOD_NOT_ALLOWED = 405;

export interface DeviceProfileRouteContext {
  readonly db: MetricsDB;
  readonly jsonCtx: JsonRouteContext;
  readonly getLanCidrs: () => readonly string[];
  readonly afterMutation: (reloadVault: boolean) => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...NO_STORE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function requireAdmin(
  res: ServerResponse,
  resolved: ResolvedSession | null
): ResolvedSession | null {
  if (!resolved) {
    sendJson(res, HTTP_UNAUTHORIZED, { error: 'authentication_required' });
    return null;
  }
  if (resolved.session.role !== 'admin') {
    sendJson(res, HTTP_FORBIDDEN, { error: 'admin_required' });
    return null;
  }
  return resolved;
}

function validateName(
  raw: unknown
): { status: 'ok'; value: string } | { status: 'error'; message: string } {
  if (typeof raw !== 'string') return { status: 'error', message: 'name must be a string' };
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > DEVICE_PROFILE_NAME_MAX_LEN) {
    return {
      status: 'error',
      message: `name must be 1..${String(DEVICE_PROFILE_NAME_MAX_LEN)} characters`
    };
  }
  if (hasControlChar(trimmed)) {
    return { status: 'error', message: 'name must not contain control characters' };
  }
  return { status: 'ok', value: trimmed };
}

function validateIconKind(
  raw: unknown
): { status: 'ok'; value: DeviceKind | null } | { status: 'error'; message: string } {
  if (raw === null || raw === '') return { status: 'ok', value: null };
  if (isDeviceKind(raw)) return { status: 'ok', value: raw };
  return { status: 'error', message: 'Invalid icon_kind' };
}

function parseCreateInput(
  body: Record<string, unknown>
): { status: 'ok'; value: CreateDeviceProfileInput } | { status: 'error'; message: string } {
  const nameRes = validateName(body.name);
  if (nameRes.status !== 'ok') return nameRes;
  const iconRes = validateIconKind(body.icon_kind ?? null);
  if (iconRes.status !== 'ok') return iconRes;
  const protocols = normalizeDeviceProfileProtocols(body.protocols ?? []);
  if (!protocols) return { status: 'error', message: 'Invalid protocols array' };
  return {
    status: 'ok',
    value: {
      name: nameRes.value,
      icon_kind: iconRes.value,
      protocols
    }
  };
}

function parseUpdateInput(
  body: Record<string, unknown>
): { status: 'ok'; value: UpdateDeviceProfileInput } | { status: 'error'; message: string } {
  const out: {
    name?: string;
    icon_kind?: DeviceKind | null;
    protocols?: NodeDeviceProtocol[];
  } = {};
  if (body.name !== undefined) {
    const nameRes = validateName(body.name);
    if (nameRes.status !== 'ok') return nameRes;
    out.name = nameRes.value;
  }
  if (body.icon_kind !== undefined) {
    const iconRes = validateIconKind(body.icon_kind);
    if (iconRes.status !== 'ok') return iconRes;
    out.icon_kind = iconRes.value;
  }
  if (body.protocols !== undefined) {
    const protocols = normalizeDeviceProfileProtocols(body.protocols);
    if (!protocols) return { status: 'error', message: 'Invalid protocols array' };
    out.protocols = protocols;
  }
  return { status: 'ok', value: out };
}

function sendMutationError(res: ServerResponse, err: unknown): void {
  if (err instanceof DeviceProfileMutationError) {
    if (err.code === 'duplicate_name') {
      sendJson(res, HTTP_CONFLICT, { error: 'duplicate_name', message: err.message });
      return;
    }
    if (err.code === 'not_found') {
      sendJson(res, HTTP_NOT_FOUND, { error: 'profile_not_found', message: err.message });
      return;
    }
    sendJson(res, HTTP_BAD_REQUEST, { error: 'invalid_profile', message: err.message });
    return;
  }
  throw err;
}

async function handleAssignNodeProfile(
  req: IncomingMessage,
  res: ServerResponse,
  rawNodeId: string,
  ctx: DeviceProfileRouteContext
): Promise<void> {
  if (req.method !== 'PUT') {
    sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'method_not_allowed' });
    return;
  }
  let nodeId: string;
  try {
    nodeId = validateNodeId(decodeURIComponent(rawNodeId));
  } catch (err) {
    sendJson(res, HTTP_BAD_REQUEST, {
      error: 'invalid_node_id',
      message: err instanceof Error ? err.message : 'Invalid node_id'
    });
    return;
  }
  const body = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'PUT');
  if (!body) return;
  const rawProfileId = body.profile_id;
  if (rawProfileId !== null && (typeof rawProfileId !== 'string' || !rawProfileId.trim())) {
    sendJson(res, HTTP_BAD_REQUEST, {
      error: 'invalid_profile_id',
      message: 'profile_id must be a non-empty string or null'
    });
    return;
  }
  let lastIp: string | null = null;
  if (body.last_ip !== undefined && body.last_ip !== null && typeof body.last_ip !== 'string') {
    sendJson(res, HTTP_BAD_REQUEST, {
      error: 'invalid_last_ip',
      message: 'last_ip must be a string or null'
    });
    return;
  }
  if (typeof body.last_ip === 'string' && body.last_ip.trim()) {
    try {
      lastIp = assertAllowedDeviceTarget(body.last_ip.trim(), {
        mode: 'ip',
        allowedCidrs: ctx.getLanCidrs(),
        allowOutsideLanCidrs: true,
        label: 'device_profile.last_ip'
      });
    } catch (err) {
      sendJson(res, HTTP_BAD_REQUEST, {
        error: 'invalid_last_ip',
        message: err instanceof Error ? err.message : 'Invalid last_ip'
      });
      return;
    }
  }
  try {
    const profile = ctx.db.setNodeDeviceProfile(
      nodeId,
      rawProfileId === null ? null : rawProfileId.trim(),
      lastIp
    );
    await ctx.afterMutation(true);
    const response: AssignNodeProfileResponse = {
      ok: true,
      node_id: nodeId,
      device_profile_id: profile?.id ?? null,
      device_profile_icon_kind: profile?.icon_kind ?? null,
      device_profile_protocols: profile?.protocols ?? []
    };
    sendJson(res, HTTP_OK, response);
  } catch (err) {
    sendMutationError(res, err);
  }
}

async function handleProfilesCollection(
  req: IncomingMessage,
  res: ServerResponse,
  username: string,
  ctx: DeviceProfileRouteContext
): Promise<void> {
  if (req.method === 'GET') {
    const body: DeviceProfilesListResponse = {
      profiles: ctx.db.listDeviceProfilesWithCounts()
    };
    sendJson(res, HTTP_OK, body);
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'method_not_allowed' });
    return;
  }
  const raw = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method, 'POST');
  if (!raw) return;
  const parsed = parseCreateInput(raw);
  if (parsed.status !== 'ok') {
    sendJson(res, HTTP_BAD_REQUEST, { error: 'invalid_profile', message: parsed.message });
    return;
  }
  try {
    const profile = ctx.db.createDeviceProfile(parsed.value, username);
    await ctx.afterMutation(false);
    const body: DeviceProfileMutationResponse = { ok: true, profile };
    sendJson(res, HTTP_CREATED, body);
  } catch (err) {
    sendMutationError(res, err);
  }
}

async function handleProfileItem(
  req: IncomingMessage,
  res: ServerResponse,
  rawIdEncoded: string,
  username: string,
  ctx: DeviceProfileRouteContext
): Promise<void> {
  let rawId: string;
  try {
    rawId = decodeURIComponent(rawIdEncoded);
  } catch {
    sendJson(res, HTTP_BAD_REQUEST, { error: 'invalid_profile_id' });
    return;
  }
  if (!rawId.trim() || rawId.includes('/')) {
    sendJson(res, HTTP_BAD_REQUEST, { error: 'invalid_profile_id' });
    return;
  }
  if (req.method === 'PUT') {
    const raw = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method, 'PUT');
    if (!raw) return;
    const parsed = parseUpdateInput(raw);
    if (parsed.status !== 'ok') {
      sendJson(res, HTTP_BAD_REQUEST, { error: 'invalid_profile', message: parsed.message });
      return;
    }
    try {
      const result = ctx.db.updateDeviceProfile(rawId, parsed.value, username);
      if (!result) {
        sendJson(res, HTTP_NOT_FOUND, { error: 'profile_not_found' });
        return;
      }
      await ctx.afterMutation(
        result.addedProtocols.length > 0 || result.removedProtocols.length > 0
      );
      const body: DeviceProfileMutationResponse = { ok: true, profile: result.profile };
      sendJson(res, HTTP_OK, body);
    } catch (err) {
      sendMutationError(res, err);
    }
    return;
  }
  if (req.method === 'DELETE') {
    const raw = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method, 'DELETE');
    if (!raw) return;
    const result = ctx.db.deleteDeviceProfile(rawId);
    if (!result.deleted) {
      sendJson(res, HTTP_NOT_FOUND, { error: 'profile_not_found' });
      return;
    }
    await ctx.afterMutation(false);
    const body: DeviceProfileDeleteResponse = {
      ok: true,
      unassigned_nodes: result.unassignedNodes
    };
    sendJson(res, HTTP_OK, body);
    return;
  }
  sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'method_not_allowed' });
}

export async function handleDeviceProfileRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  resolved: ResolvedSession | null,
  ctx: DeviceProfileRouteContext
): Promise<boolean> {
  const { pathname } = url;
  const isCollection = pathname === PROFILES_BASE;
  const isItem = pathname.startsWith(PROFILES_ITEM_PREFIX);
  const isNodeAssign = pathname.startsWith(NODES_BASE) && pathname.endsWith(PROFILE_SUFFIX);
  if (!isCollection && !isItem && !isNodeAssign) {
    return false;
  }
  const admin = requireAdmin(res, resolved);
  if (!admin) return true;

  if (isNodeAssign) {
    const rawNodeId = pathname.slice(NODES_BASE.length, -PROFILE_SUFFIX.length);
    await handleAssignNodeProfile(req, res, rawNodeId, ctx);
    return true;
  }
  if (isCollection) {
    await handleProfilesCollection(req, res, admin.session.username, ctx);
    return true;
  }
  await handleProfileItem(
    req,
    res,
    pathname.slice(PROFILES_ITEM_PREFIX.length),
    admin.session.username,
    ctx
  );
  return true;
}
