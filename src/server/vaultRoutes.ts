/**
 * Admin-only HTTP routes for the v23 protocol-based encrypted credential vault:
 *   GET    /topology/admin/vault/profiles?q=&level=&protocol=
 *   POST   /topology/admin/vault/profiles
 *   PUT    /topology/admin/vault/profiles/:id
 *   DELETE /topology/admin/vault/profiles/:id
 *   GET    /topology/admin/vault/node/:nodeId
 *   PUT    /topology/admin/vault/node/:nodeId/protocol
 *   GET    /topology/admin/vault/sensor-dhcp
 *   PUT    /topology/admin/vault/sensor-dhcp
 *   POST   /topology/admin/vault/test
 *   POST   /topology/admin/vault/step-up
 *   POST   /topology/admin/vault/sensor-tokens
 *   DELETE /topology/admin/vault/sensor-tokens
 *   GET    /topology/admin/vault/audit
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import {
  isNodeDeviceProtocol,
  isVaultBindingLevel,
  isVaultProtocol,
  isVaultSecretKey,
  VAULT_TEST_RATE_LIMIT,
  VAULT_TEST_TIMEOUT_MS,
  type NodeBindingsResponse,
  type VaultAuditResponse,
  type VaultJsonMap,
  type VaultMutableStringMap,
  type VaultProfileMutationResult,
  type VaultProfilesResponse,
  type VaultProtocol,
  type VaultSensorTokenCreated,
  type VaultStringMap,
  type VaultTestResult
} from '../shared/vault.ts';
import type { AuthService, ResolvedSession } from './auth.ts';
import { VaultConflictError, type CredentialVault } from './credentialVault.ts';
import type { MetricsDB } from './db.ts';
import { httpGetText, httpPostJson } from './httpClient.ts';
import { nowUnixSec, readCsrfJsonObject, type JsonRouteContext } from './httpJson.ts';
import { setLruEntry } from './lruMap.ts';
import { parseSensorConfig } from './sensorConfig.ts';
import { assertAllowedDeviceTarget, createSsrfSafeLookup } from './ssrfGuard.ts';
import {
  validateAndMergeVaultProfile,
  validateNodeId,
  validateSensorId
} from './vaultValidation.ts';

export type VaultReloadTrigger = VaultProtocol | 'sensor_tokens' | 'sensor_dhcp' | 'all';

const NO_STORE_HEADERS: OutgoingHttpHeaders = {
  'cache-control': 'no-store, no-cache, must-revalidate',
  pragma: 'no-cache',
  expires: '0'
};
const MAX_RATE_LIMIT_USERS = 1024;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_REDIRECT_MIN = 300;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const DEFAULT_AUDIT_LIMIT = 50;
const PROFILES_PREFIX = '/topology/admin/vault/profiles/';
const NODE_PREFIX = '/topology/admin/vault/node/';

const testHitsByAuth = new WeakMap<AuthService, Map<string, number[]>>();

function getTestHitsMap(auth: AuthService): Map<string, number[]> {
  let map = testHitsByAuth.get(auth);
  if (!map) {
    map = new Map<string, number[]>();
    testHitsByAuth.set(auth, map);
  }
  return map;
}

export interface VaultRouteContext {
  readonly auth: AuthService;
  readonly db: MetricsDB;
  readonly vault: CredentialVault;
  readonly jsonCtx: JsonRouteContext;
  readonly getLanCidrs: () => readonly string[];
  readonly reloadAfterMutation: (trigger: VaultReloadTrigger) => Promise<void>;
}

interface AuditParams {
  readonly actor: string;
  readonly ip: string;
  readonly action: Parameters<MetricsDB['insertCredentialAuditLog']>[0]['action'];
  readonly scope: string;
  readonly target_key?: string;
  readonly fields?: readonly string[];
  readonly result: 'ok' | 'error';
}

function sendVaultJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: OutgoingHttpHeaders
): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    ...NO_STORE_HEADERS,
    ...extraHeaders
  });
  res.end(payload);
}

function isPlainRecord(val: unknown): val is VaultJsonMap {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function asStringMap(val: unknown): VaultStringMap {
  if (!isPlainRecord(val)) return {};
  const out: VaultMutableStringMap = {};
  for (const [k, v] of Object.entries(val)) {
    if (isVaultSecretKey(k) && typeof v === 'string') out[k] = v;
  }
  return out;
}

function checkTestRateLimit(auth: AuthService, username: string, nowSec: number): boolean {
  const testHitsByUser = getTestHitsMap(auth);
  const cutoff = nowSec - VAULT_TEST_RATE_LIMIT.windowSec;
  const active = (testHitsByUser.get(username) ?? []).filter((ts) => ts > cutoff);
  if (active.length >= VAULT_TEST_RATE_LIMIT.max) {
    setLruEntry(testHitsByUser, username, active, MAX_RATE_LIMIT_USERS);
    return false;
  }
  active.push(nowSec);
  setLruEntry(testHitsByUser, username, active, MAX_RATE_LIMIT_USERS);
  return true;
}

function recordAudit(db: MetricsDB, params: AuditParams): void {
  db.insertCredentialAuditLog({
    ts: nowUnixSec(),
    actor: params.actor,
    ip: params.ip,
    action: params.action,
    scope: params.scope,
    target_key: params.target_key ?? '',
    fields: params.fields ?? [],
    result: params.result
  });
}

function firstString(arr: unknown): string {
  return Array.isArray(arr) && typeof arr[0] === 'string' ? arr[0] : '';
}

async function probeTelegram(
  secrets: VaultStringMap,
  elapsed: () => number
): Promise<VaultTestResult> {
  const token = secrets.bot_token ?? '';
  if (!token) return { ok: false, latency_ms: elapsed(), message: 'Falta bot_token' };
  const resp = await httpPostJson(
    `https://api.telegram.org/bot${token}/getMe`,
    {},
    {
      verifyTls: true,
      timeoutMs: VAULT_TEST_TIMEOUT_MS,
      lookup: createSsrfSafeLookup('api.telegram.org')
    }
  );
  const ok = resp.status >= HTTP_OK && resp.status < HTTP_REDIRECT_MIN;
  return {
    ok,
    latency_ms: elapsed(),
    message: ok
      ? 'Conexión verificada con api.telegram.org'
      : `Telegram respondió HTTP ${String(resp.status)}`
  };
}

async function probeExporterEndpoint(
  protocol: 'windows_exporter' | 'node_exporter',
  meta: VaultJsonMap,
  secrets: VaultStringMap,
  testHost: string | undefined,
  elapsed: () => number
): Promise<VaultTestResult> {
  const host = (testHost || (typeof meta.host === 'string' ? meta.host : '')).trim();
  if (!host) {
    return {
      ok: false,
      latency_ms: elapsed(),
      message: 'Indicá una IP de prueba (test_host) para validar este exporter'
    };
  }
  const scheme = meta.scheme === 'https' ? 'https' : 'http';
  const defaultPort = protocol === 'windows_exporter' ? 9182 : 9100;
  const port =
    typeof meta.port === 'number' && Number.isFinite(meta.port)
      ? Math.trunc(meta.port)
      : defaultPort;
  const url = `${scheme}://${host}:${String(port)}/metrics`;
  const headers = new Headers({ 'accept-encoding': 'gzip' });
  if (secrets.user && secrets.pass) {
    headers.set(
      'authorization',
      `Basic ${Buffer.from(`${secrets.user}:${secrets.pass}`).toString('base64')}`
    );
  }
  const resp = await httpGetText(
    url,
    {
      verifyTls: Boolean(meta.verify_tls),
      timeoutMs: VAULT_TEST_TIMEOUT_MS,
      lookup: createSsrfSafeLookup(new URL(url).hostname)
    },
    headers
  );
  if (resp.status === HTTP_UNAUTHORIZED) {
    return {
      ok: false,
      latency_ms: elapsed(),
      message: 'HTTP 401: credenciales Basic Auth inválidas o faltantes'
    };
  }
  if (resp.status !== HTTP_OK) {
    return {
      ok: false,
      latency_ms: elapsed(),
      message: `HTTP ${String(resp.status)} al consultar ${url}`
    };
  }
  const prefix = protocol === 'windows_exporter' ? 'windows_' : 'node_';
  const sampleCount = resp.text.split(/\r?\n/).filter((l) => l.startsWith(prefix)).length;
  if (sampleCount === 0) {
    return {
      ok: false,
      latency_ms: elapsed(),
      message: `HTTP 200 pero no se encontraron métricas con prefijo ${prefix}`
    };
  }
  return {
    ok: true,
    latency_ms: elapsed(),
    message: `Endpoint válido (${String(sampleCount)} métricas ${prefix}*)`
  };
}

async function probeReachableHttp(
  url: string,
  verifyTls: boolean,
  okLabel: string,
  elapsed: () => number
): Promise<VaultTestResult> {
  const resp = await httpGetText(url, {
    verifyTls,
    timeoutMs: VAULT_TEST_TIMEOUT_MS,
    lookup: createSsrfSafeLookup(new URL(url).hostname)
  });
  const reachable = resp.status >= HTTP_OK && resp.status < HTTP_SERVER_ERROR;
  return {
    ok: reachable,
    latency_ms: elapsed(),
    message: reachable ? `${okLabel} (HTTP ${String(resp.status)})` : `HTTP ${String(resp.status)}`
  };
}

async function runVaultTestProbe(
  protocol: VaultProtocol,
  meta: VaultJsonMap,
  secrets: VaultStringMap,
  testHost?: string
): Promise<VaultTestResult> {
  const started = Temporal.Now.instant().epochMilliseconds;
  const elapsed = (): number => Temporal.Now.instant().epochMilliseconds - started;
  try {
    if (protocol === 'telegram') return await probeTelegram(secrets, elapsed);
    if (protocol === 'nvr_isapi') {
      const host = testHost || (typeof meta.host === 'string' ? meta.host : '');
      if (!host) return { ok: false, latency_ms: elapsed(), message: 'Falta host del NVR' };
      return await probeReachableHttp(
        `${host}/ISAPI/System/deviceInfo`,
        Boolean(meta.verify_tls),
        'Equipo accesible',
        elapsed
      );
    }
    if (protocol === 'tplink') {
      const target = testHost || firstString(meta.hosts);
      if (!target) return { ok: false, latency_ms: elapsed(), message: 'Falta host TP-Link' };
      return await probeReachableHttp(target, !meta.tls_insecure, 'Controlador accesible', elapsed);
    }
    if (protocol === 'router_rest') {
      const target = testHost || firstString(meta.urls);
      if (!target) return { ok: false, latency_ms: elapsed(), message: 'Falta URL RouterOS REST' };
      const auth = Buffer.from(`${secrets.user ?? ''}:${secrets.pass ?? ''}`).toString('base64');
      const resp = await httpGetText(
        `${target}/rest/system/identity`,
        {
          verifyTls: Boolean(meta.verify_tls),
          timeoutMs: VAULT_TEST_TIMEOUT_MS,
          lookup: createSsrfSafeLookup(new URL(target).hostname)
        },
        { authorization: `Basic ${auth}` }
      );
      return {
        ok: resp.status === HTTP_OK,
        latency_ms: elapsed(),
        message:
          resp.status === HTTP_OK ? 'Autenticación RouterOS REST OK' : `HTTP ${String(resp.status)}`
      };
    }
    if (protocol === 'windows_exporter' || protocol === 'node_exporter') {
      return await probeExporterEndpoint(protocol, meta, secrets, testHost, elapsed);
    }
    const host = testHost || (typeof meta.host === 'string' ? meta.host : '');
    if (!host) {
      return {
        ok: false,
        latency_ms: elapsed(),
        message: 'Indicá una IP de prueba (test_host) para validar este perfil'
      };
    }
    return {
      ok: true,
      latency_ms: elapsed(),
      message: `Sintaxis y formato de credenciales validados para ${host} (sin prueba de red)`
    };
  } catch {
    return { ok: false, latency_ms: elapsed(), message: 'Fallo de conexión o timeout' };
  }
}

function handleProfilesGet(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  tokenHash: string,
  ctx: VaultRouteContext
): void {
  if (req.method !== 'GET') {
    sendVaultJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'Method not allowed' });
    return;
  }
  const rawLevel = url.searchParams.get('level')?.trim() || null;
  const rawProtocol = url.searchParams.get('protocol')?.trim() || null;
  if (rawLevel !== null && !isVaultBindingLevel(rawLevel)) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'Invalid level filter' });
    return;
  }
  if (rawProtocol !== null && !isVaultProtocol(rawProtocol)) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'Invalid protocol filter' });
    return;
  }
  const expiresAt = ctx.auth.getStepUpExpiresAt(tokenHash);
  const body: VaultProfilesResponse = {
    profiles: ctx.vault.listProfiles({
      q: url.searchParams.get('q'),
      level: rawLevel,
      protocol: rawProtocol
    }),
    status: ctx.vault.getStatus(),
    sensor_tokens: ctx.vault.listSensorTokens(),
    sensor_dhcp_allowlist: ctx.db.getSensorDhcpAllowlist(),
    step_up_active: expiresAt !== null,
    step_up_expires_at: expiresAt
  };
  sendVaultJson(res, HTTP_OK, body);
}

function validateCommonProfileBodyFields(
  parsed: Record<string, unknown>,
  res: ServerResponse
): {
  readonly enabled: boolean | undefined;
  readonly meta: Record<string, unknown> | undefined;
  readonly lastIp: string | null | undefined;
} | null {
  if (parsed.enabled !== undefined && typeof parsed.enabled !== 'boolean') {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'enabled must be a boolean' });
    return null;
  }
  if (parsed.meta !== undefined && !isPlainRecord(parsed.meta)) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'meta must be an object' });
    return null;
  }
  if (
    parsed.last_ip !== undefined &&
    parsed.last_ip !== null &&
    typeof parsed.last_ip !== 'string'
  ) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'last_ip must be a string or null' });
    return null;
  }
  return {
    enabled: parsed.enabled,
    meta: parsed.meta,
    lastIp: parsed.last_ip
  };
}

async function readCsrfProtocolBody(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: VaultRouteContext
): Promise<{ readonly parsed: Record<string, unknown>; readonly protocol: VaultProtocol } | null> {
  const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'POST');
  if (!parsed) return null;
  if (!isVaultProtocol(parsed.protocol)) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'Invalid protocol' });
    return null;
  }
  return { parsed, protocol: parsed.protocol };
}

async function handleProfileCreate(
  req: IncomingMessage,
  res: ServerResponse,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  const body = await readCsrfProtocolBody(req, res, ctx);
  if (!body) return;
  const { parsed, protocol } = body;
  if (!isVaultBindingLevel(parsed.binding_level)) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'Invalid binding_level' });
    return;
  }
  const common = validateCommonProfileBodyFields(parsed, res);
  if (!common) return;
  try {
    const validated = validateAndMergeVaultProfile({
      protocol,
      binding_level: parsed.binding_level,
      rawNodeId: typeof parsed.node_id === 'string' ? parsed.node_id : null,
      rawLastIp: typeof common.lastIp === 'string' ? common.lastIp : null,
      enabled: common.enabled ?? true,
      rawMeta: common.meta ?? {},
      secretUpdates: asStringMap(parsed.secrets),
      existingMeta: null,
      existingSecrets: null,
      lanCidrs: ctx.getLanCidrs()
    });
    const profile = ctx.vault.createProfile({ ...validated, actor });
    if (
      validated.binding_level === 'node' &&
      validated.node_id &&
      isNodeDeviceProtocol(validated.protocol)
    ) {
      ctx.vault.setNodeProtocolEnabled(
        validated.node_id,
        validated.protocol,
        validated.enabled,
        validated.last_ip,
        actor
      );
    }
    await ctx.reloadAfterMutation(validated.protocol);
    recordAudit(ctx.db, {
      actor,
      ip: remoteIp,
      action: 'create',
      scope: validated.protocol,
      target_key: validated.node_id ?? 'template',
      fields: validated.changedFields,
      result: 'ok'
    });
    const resp: VaultProfileMutationResult = { ok: true, profile };
    sendVaultJson(res, HTTP_CREATED, resp);
  } catch (err) {
    if (err instanceof VaultConflictError) {
      sendVaultJson(res, HTTP_CONFLICT, { error: err.message });
      return;
    }
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: err instanceof Error ? err.message : 'Invalid profile'
    });
  }
}

async function handleProfileUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  profileId: string,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'PUT');
  if (!parsed) return;
  const existing = ctx.vault.getProfileById(profileId);
  if (!existing) {
    sendVaultJson(res, HTTP_NOT_FOUND, { error: 'Profile not found' });
    return;
  }
  const common = validateCommonProfileBodyFields(parsed, res);
  if (!common) return;
  try {
    const validated = validateAndMergeVaultProfile({
      protocol: existing.protocol,
      binding_level: existing.binding_level,
      rawNodeId: existing.node_id,
      rawLastIp: common.lastIp === undefined ? existing.last_ip : common.lastIp,
      enabled: common.enabled ?? existing.enabled,
      rawMeta: common.meta ?? {},
      secretUpdates: asStringMap(parsed.secrets),
      existingMeta: existing.meta,
      existingSecrets: existing.secrets,
      lanCidrs: ctx.getLanCidrs()
    });
    const profile = ctx.vault.updateProfile(profileId, {
      last_ip: validated.last_ip,
      enabled: validated.enabled,
      meta: validated.meta,
      secrets: validated.secrets,
      actor
    });
    if (!profile) {
      sendVaultJson(res, HTTP_NOT_FOUND, { error: 'Profile not found' });
      return;
    }
    if (
      profile.binding_level === 'node' &&
      profile.node_id &&
      isNodeDeviceProtocol(profile.protocol)
    ) {
      ctx.vault.setNodeProtocolEnabled(
        profile.node_id,
        profile.protocol,
        profile.enabled,
        profile.last_ip,
        actor
      );
    }
    await ctx.reloadAfterMutation(profile.protocol);
    recordAudit(ctx.db, {
      actor,
      ip: remoteIp,
      action: 'update',
      scope: profile.protocol,
      target_key: profile.node_id ?? 'template',
      fields: validated.changedFields,
      result: 'ok'
    });
    const resp: VaultProfileMutationResult = { ok: true, profile };
    sendVaultJson(res, HTTP_OK, resp);
  } catch (err) {
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: err instanceof Error ? err.message : 'Invalid profile update'
    });
  }
}

async function handleProfileDelete(
  req: IncomingMessage,
  res: ServerResponse,
  profileId: string,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  if (!ctx.jsonCtx.passesJsonCsrfGates(req, res)) return;
  const existing = ctx.vault.getProfileById(profileId);
  if (!existing) {
    sendVaultJson(res, HTTP_NOT_FOUND, { error: 'Profile not found' });
    return;
  }
  ctx.vault.deleteProfile(profileId);
  if (
    existing.binding_level === 'node' &&
    existing.node_id &&
    isNodeDeviceProtocol(existing.protocol)
  ) {
    ctx.vault.setNodeProtocolEnabled(
      existing.node_id,
      existing.protocol,
      true,
      existing.last_ip,
      actor
    );
  }
  await ctx.reloadAfterMutation(existing.protocol);
  recordAudit(ctx.db, {
    actor,
    ip: remoteIp,
    action: 'delete',
    scope: existing.protocol,
    target_key: existing.node_id ?? 'template',
    result: 'ok'
  });
  sendVaultJson(res, HTTP_OK, { ok: true });
}

async function handleNodeProtocolRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  const rest = url.pathname.slice(NODE_PREFIX.length);
  const isToggle = rest.endsWith('/protocol');
  const rawNodeId = isToggle ? rest.slice(0, -'/protocol'.length) : rest;
  let nodeId: string;
  try {
    nodeId = validateNodeId(decodeURIComponent(rawNodeId));
  } catch (err) {
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: err instanceof Error ? err.message : 'Invalid node_id'
    });
    return;
  }
  const ipParam = url.searchParams.get('ip')?.trim() || null;

  if (!isToggle) {
    if (req.method !== 'GET') {
      sendVaultJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'Method not allowed' });
      return;
    }
    const body = buildNodeBindingsResponse(ctx, nodeId, ipParam);
    sendVaultJson(res, HTTP_OK, body);
    return;
  }

  const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'PUT');
  if (!parsed) return;
  if (!isNodeDeviceProtocol(parsed.protocol) || typeof parsed.enabled !== 'boolean') {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'Invalid protocol or enabled flag' });
    return;
  }
  if (
    parsed.last_ip !== undefined &&
    parsed.last_ip !== null &&
    typeof parsed.last_ip !== 'string'
  ) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'last_ip must be a string or null' });
    return;
  }
  let lastIp: string | null = null;
  if (typeof parsed.last_ip === 'string' && parsed.last_ip.trim()) {
    try {
      lastIp = assertAllowedDeviceTarget(parsed.last_ip.trim(), {
        mode: 'ip',
        allowedCidrs: ctx.getLanCidrs(),
        allowOutsideLanCidrs: true,
        label: 'node_protocol.last_ip'
      });
    } catch (err) {
      sendVaultJson(res, HTTP_BAD_REQUEST, {
        error: err instanceof Error ? err.message : 'Invalid last_ip'
      });
      return;
    }
  }
  ctx.vault.setNodeProtocolEnabled(nodeId, parsed.protocol, parsed.enabled, lastIp, actor);
  await ctx.reloadAfterMutation(parsed.protocol);
  recordAudit(ctx.db, {
    actor,
    ip: remoteIp,
    action: 'update',
    scope: parsed.protocol,
    target_key: nodeId,
    fields: ['binding_enabled'],
    result: 'ok'
  });
  sendVaultJson(res, HTTP_OK, {
    ok: true,
    ...buildNodeBindingsResponse(ctx, nodeId, lastIp)
  });
}

function buildNodeBindingsResponse(
  ctx: VaultRouteContext,
  nodeId: string,
  ipParam: string | null
): NodeBindingsResponse {
  const ov = ctx.db.getNodeOverrides().get(nodeId);
  const profileId = ov?.device_profile_id ?? null;
  const profile = profileId ? ctx.db.getDeviceProfileById(profileId) : null;
  return {
    node_id: nodeId,
    device_profile_id: profile?.id ?? null,
    device_profile_protocols: profile?.protocols ?? [],
    bindings: ctx.vault.listNodeProtocolBindings(nodeId, ipParam)
  };
}

async function handleSensorDhcpPut(
  req: IncomingMessage,
  res: ServerResponse,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'PUT');
  if (!parsed) return;
  if (!Array.isArray(parsed.allowed_dhcp_servers)) {
    sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'allowed_dhcp_servers must be an array' });
    return;
  }
  const list = parsed.allowed_dhcp_servers
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
  try {
    // Fail-loud validation via canonical parser
    parseSensorConfig({ ALLOWED_DHCP_SERVERS: list.join(',') });
  } catch (err) {
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: err instanceof Error ? err.message : 'Invalid DHCP allowlist'
    });
    return;
  }
  ctx.db.setSensorDhcpAllowlist(list);
  await ctx.reloadAfterMutation('sensor_dhcp');
  recordAudit(ctx.db, {
    actor,
    ip: remoteIp,
    action: 'update',
    scope: 'sensor_dhcp',
    target_key: 'allowlist',
    fields: ['allowed_dhcp_servers'],
    result: 'ok'
  });
  sendVaultJson(res, HTTP_OK, { ok: true, allowed_dhcp_servers: list });
}

async function handleStepUpPost(
  req: IncomingMessage,
  res: ServerResponse,
  actor: string,
  remoteIp: string,
  tokenHash: string,
  ctx: VaultRouteContext
): Promise<void> {
  const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'POST');
  if (!parsed) return;
  const password = typeof parsed.password === 'string' ? parsed.password : '';
  const result = await ctx.auth.grantStepUp(tokenHash, password, actor, remoteIp);
  if (result.status === 'session_revoked') {
    recordAudit(ctx.db, {
      actor,
      ip: remoteIp,
      action: 'step_up_failed',
      scope: 'vault',
      fields: ['session_revoked'],
      result: 'error'
    });
    sendVaultJson(
      res,
      HTTP_UNAUTHORIZED,
      { error: 'Session revoked after repeated failed confirmations' },
      { 'set-cookie': ctx.auth.buildClearCookie(req) }
    );
    return;
  }
  if (result.status === 'invalid_password') {
    recordAudit(ctx.db, {
      actor,
      ip: remoteIp,
      action: 'step_up_failed',
      scope: 'vault',
      result: 'error'
    });
    sendVaultJson(res, HTTP_FORBIDDEN, { error: 'Contraseña incorrecta' });
    return;
  }
  sendVaultJson(res, HTTP_OK, { ok: true, step_up_expires_at: result.expiresAt });
}

function resolveTestTargetPolicy(
  protocol: VaultProtocol,
  allowedCidrs: readonly string[]
): Parameters<typeof assertAllowedDeviceTarget>[1] {
  if (protocol === 'telegram') {
    return { mode: 'telegram', allowedCidrs, label: 'vault.test_host' };
  }
  if (protocol === 'router_rest' || protocol === 'nvr_isapi') {
    return { mode: 'http', defaultScheme: 'https', allowedCidrs, label: 'vault.test_host' };
  }
  if (protocol === 'tplink') {
    return { mode: 'http', defaultScheme: 'http', allowedCidrs, label: 'vault.test_host' };
  }
  return { mode: 'ip', allowedCidrs, allowOutsideLanCidrs: true, label: 'vault.test_host' };
}

function resolveExistingForTest(
  ctx: VaultRouteContext,
  parsed: Record<string, unknown>,
  protocol: VaultProtocol
): ReturnType<CredentialVault['getProfileById']> {
  if (typeof parsed.profile_id === 'string') return ctx.vault.getProfileById(parsed.profile_id);
  if (typeof parsed.node_id === 'string') {
    return ctx.vault.resolveProtocolCredential(protocol, parsed.node_id)?.profile ?? null;
  }
  return ctx.vault.getTemplateProfile(protocol);
}

async function handleTestPost(
  req: IncomingMessage,
  res: ServerResponse,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  const body = await readCsrfProtocolBody(req, res, ctx);
  if (!body) return;
  const { parsed, protocol } = body;
  if (!checkTestRateLimit(ctx.auth, actor, nowUnixSec())) {
    sendVaultJson(res, HTTP_TOO_MANY_REQUESTS, {
      error: 'Demasiadas pruebas seguidas; esperá un momento'
    });
    return;
  }
  const existing = resolveExistingForTest(ctx, parsed, protocol);
  if (typeof parsed.profile_id === 'string' && existing && existing.protocol !== protocol) {
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: 'profile_id does not match requested protocol'
    });
    return;
  }
  try {
    const validated = validateAndMergeVaultProfile({
      protocol,
      binding_level:
        existing?.binding_level ?? (typeof parsed.node_id === 'string' ? 'node' : 'template'),
      rawNodeId: existing?.node_id ?? (typeof parsed.node_id === 'string' ? parsed.node_id : null),
      rawLastIp: existing?.last_ip ?? null,
      enabled: true,
      rawMeta: {
        ...existing?.meta,
        ...(isPlainRecord(parsed.draft_meta) ? parsed.draft_meta : {})
      },
      secretUpdates: asStringMap(parsed.draft_secrets),
      existingMeta: existing?.meta ?? null,
      existingSecrets: existing?.secrets ?? null,
      lanCidrs: ctx.getLanCidrs()
    });
    const rawTestHost =
      typeof parsed.test_host === 'string' && parsed.test_host.trim()
        ? parsed.test_host.trim()
        : undefined;
    const testHost = rawTestHost
      ? assertAllowedDeviceTarget(
          rawTestHost,
          resolveTestTargetPolicy(validated.protocol, ctx.getLanCidrs())
        )
      : undefined;
    const result = await runVaultTestProbe(
      validated.protocol,
      validated.meta,
      validated.secrets,
      testHost
    );
    recordAudit(ctx.db, {
      actor,
      ip: remoteIp,
      action: 'test',
      scope: validated.protocol,
      target_key: validated.node_id ?? 'template',
      result: result.ok ? 'ok' : 'error'
    });
    sendVaultJson(res, HTTP_OK, result);
  } catch (err) {
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: err instanceof Error ? err.message : 'Validation failed'
    });
  }
}

async function handleSensorTokenMutation(
  req: IncomingMessage,
  res: ServerResponse,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  if (req.method === 'POST') {
    const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method, 'POST');
    if (!parsed) return;
    try {
      const sensorId = validateSensorId(parsed.sensor_id);
      const created = ctx.vault.createSensorToken(sensorId, actor);
      await ctx.reloadAfterMutation('sensor_tokens');
      recordAudit(ctx.db, {
        actor,
        ip: remoteIp,
        action: 'sensor_token_create',
        scope: 'sensor_tokens',
        target_key: sensorId,
        result: 'ok'
      });
      const body: VaultSensorTokenCreated = { ok: true, ...created };
      sendVaultJson(res, HTTP_CREATED, body);
    } catch (err) {
      sendVaultJson(res, HTTP_BAD_REQUEST, {
        error: err instanceof Error ? err.message : 'Invalid sensor_id'
      });
    }
    return;
  }
  const parsed = await readCsrfJsonObject(req, res, ctx.jsonCtx, req.method ?? '', 'DELETE');
  if (!parsed) return;
  try {
    const sensorId = validateSensorId(parsed.sensor_id);
    if (!ctx.vault.revokeSensorToken(sensorId)) {
      sendVaultJson(res, HTTP_NOT_FOUND, { error: 'Sensor token not found' });
      return;
    }
    await ctx.reloadAfterMutation('sensor_tokens');
    recordAudit(ctx.db, {
      actor,
      ip: remoteIp,
      action: 'sensor_token_revoke',
      scope: 'sensor_tokens',
      target_key: sensorId,
      result: 'ok'
    });
    sendVaultJson(res, HTTP_OK, { ok: true });
  } catch (err) {
    sendVaultJson(res, HTTP_BAD_REQUEST, {
      error: err instanceof Error ? err.message : 'Invalid sensor_id'
    });
  }
}

async function handleVaultReadRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  actor: string,
  remoteIp: string,
  tokenHash: string,
  ctx: VaultRouteContext
): Promise<boolean> {
  const path = url.pathname;
  if (req.method !== 'GET') return false;
  if (path === '/topology/admin/vault/profiles') {
    handleProfilesGet(req, res, url, tokenHash, ctx);
    return true;
  }
  if (path === '/topology/admin/vault/audit') {
    const limit =
      Number.parseInt(url.searchParams.get('limit') ?? String(DEFAULT_AUDIT_LIMIT), 10) ||
      DEFAULT_AUDIT_LIMIT;
    const beforeIdRaw = url.searchParams.get('before_id');
    const beforeId = beforeIdRaw ? Number.parseInt(beforeIdRaw, 10) : null;
    const body: VaultAuditResponse = ctx.db.queryCredentialAuditLogs({
      limit,
      beforeId: beforeId && Number.isFinite(beforeId) ? beforeId : null,
      scope: url.searchParams.get('scope')?.trim() || null,
      action: url.searchParams.get('action')?.trim() || null
    });
    sendVaultJson(res, HTTP_OK, body);
    return true;
  }
  if (path === '/topology/admin/vault/sensor-dhcp') {
    sendVaultJson(res, HTTP_OK, { allowed_dhcp_servers: ctx.db.getSensorDhcpAllowlist() });
    return true;
  }
  if (path.startsWith(NODE_PREFIX)) {
    await handleNodeProtocolRoute(req, res, url, actor, remoteIp, ctx);
    return true;
  }
  return false;
}

async function handleVaultStepUpProtectedRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  actor: string,
  remoteIp: string,
  ctx: VaultRouteContext
): Promise<void> {
  const path = url.pathname;
  if (path === '/topology/admin/vault/profiles' && req.method === 'POST') {
    await handleProfileCreate(req, res, actor, remoteIp, ctx);
    return;
  }
  if (path.startsWith(PROFILES_PREFIX)) {
    let profileId: string;
    try {
      profileId = decodeURIComponent(path.slice(PROFILES_PREFIX.length));
    } catch {
      sendVaultJson(res, HTTP_BAD_REQUEST, { error: 'Malformed profile ID encoding' });
      return;
    }
    if (req.method === 'PUT') {
      await handleProfileUpdate(req, res, profileId, actor, remoteIp, ctx);
      return;
    }
    if (req.method === 'DELETE') {
      await handleProfileDelete(req, res, profileId, actor, remoteIp, ctx);
      return;
    }
  }
  if (path.startsWith(NODE_PREFIX) && req.method === 'PUT') {
    await handleNodeProtocolRoute(req, res, url, actor, remoteIp, ctx);
    return;
  }
  if (path === '/topology/admin/vault/sensor-dhcp' && req.method === 'PUT') {
    await handleSensorDhcpPut(req, res, actor, remoteIp, ctx);
    return;
  }
  if (path === '/topology/admin/vault/test') {
    await handleTestPost(req, res, actor, remoteIp, ctx);
    return;
  }
  if (
    path === '/topology/admin/vault/sensor-tokens' &&
    (req.method === 'POST' || req.method === 'DELETE')
  ) {
    await handleSensorTokenMutation(req, res, actor, remoteIp, ctx);
    return;
  }
  sendVaultJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'Method not allowed' });
}

export async function handleVaultRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  remoteIp: string,
  resolved: ResolvedSession | null,
  ctx: VaultRouteContext
): Promise<boolean> {
  const path = url.pathname;
  if (!path.startsWith('/topology/admin/vault')) return false;
  if (!resolved) {
    sendVaultJson(res, HTTP_UNAUTHORIZED, { error: 'Authentication required' });
    return true;
  }
  if (resolved.session.role !== 'admin') {
    sendVaultJson(res, HTTP_FORBIDDEN, { error: 'Admin role required' });
    return true;
  }
  const actor = resolved.session.username;
  const tokenHash = resolved.tokenHash;

  if (await handleVaultReadRoute(req, res, url, actor, remoteIp, tokenHash, ctx)) return true;
  if (path === '/topology/admin/vault/step-up') {
    await handleStepUpPost(req, res, actor, remoteIp, tokenHash, ctx);
    return true;
  }
  if (!ctx.auth.hasValidStepUp(tokenHash)) {
    sendVaultJson(res, HTTP_FORBIDDEN, {
      error: 'Se requiere confirmación de contraseña (step-up)',
      code: 'step_up_required'
    });
    return true;
  }
  await handleVaultStepUpProtectedRoute(req, res, url, actor, remoteIp, ctx);
  return true;
}
