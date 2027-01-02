/**
 * Strict per-protocol validation, SSRF policy enforcement, SNMP safety checks,
 * and partial-secret merge for the protocol-based CredentialVault (v23).
 */
import {
  NODE_DEVICE_PROTOCOLS,
  type VaultBindingLevel,
  type VaultJsonMap,
  type VaultMutableJsonMap,
  type VaultMutableStringMap,
  type VaultProtocol,
  type VaultSecretKey,
  type VaultStringMap
} from '../shared/vault.ts';
import { assertSafeSnmpConfValue, VALID_AUTH_PROTOS, VALID_PRIV_PROTOS } from './printerConfig.ts';
import { assertAllowedDeviceTarget } from './ssrfGuard.ts';

const TELEGRAM_TOKEN_RE = /^[0-9]{6,15}:[A-Za-z0-9_-]{20,80}$/;
const SENSOR_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const MIN_PORT = 1;
const MAX_PORT = 65535;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 120;
const DEFAULT_TIMEOUT_SEC = 10;
const DEFAULT_HOLD_DOWN_SEC = 60;
const MAX_HOLD_DOWN_SEC = 3_600;
const DEFAULT_COOLDOWN_SEC = 300;
const MAX_COOLDOWN_SEC = 86_400;
const DEFAULT_WIN_EXPORTER_PORT = 9182;
const DEFAULT_NODE_EXPORTER_PORT = 9100;
const DEFAULT_EXPORTER_TIMEOUT_SEC = 3;
const MAX_EXPORTER_TIMEOUT_SEC = 30;
const NODE_PROTOCOL_SET: ReadonlySet<string> = new Set<string>(NODE_DEVICE_PROTOCOLS);

export interface ValidatedVaultProfileInput {
  readonly protocol: VaultProtocol;
  readonly binding_level: VaultBindingLevel;
  readonly node_id: string | null;
  readonly last_ip: string | null;
  readonly enabled: boolean;
  readonly meta: VaultJsonMap;
  readonly secrets: VaultStringMap;
  readonly changedFields: string[];
}

export interface ValidateVaultProfileParams {
  readonly protocol: VaultProtocol;
  readonly binding_level: VaultBindingLevel;
  readonly rawNodeId: string | null;
  readonly rawLastIp?: string | null;
  readonly enabled: boolean;
  readonly rawMeta: VaultJsonMap;
  readonly secretUpdates: VaultStringMap;
  readonly existingMeta: VaultJsonMap | null;
  readonly existingSecrets: VaultStringMap | null;
  readonly lanCidrs: readonly string[];
  readonly skipSsrfOnDisabled?: boolean;
}

export function validateSensorId(raw: unknown): string {
  if (typeof raw !== 'string' || !SENSOR_ID_RE.test(raw.trim())) {
    throw new Error('Invalid sensor_id (allowed: 1-64 chars of a-z, A-Z, 0-9, ., _, -)');
  }
  return raw.trim();
}

const MAX_NODE_ID_LENGTH = 256;

export function validateNodeId(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('node_id must be a non-empty string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NODE_ID_LENGTH) {
    throw new Error(`node_id must be between 1 and ${String(MAX_NODE_ID_LENGTH)} characters`);
  }
  return trimmed;
}

function asOptionalPort(raw: unknown, label: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n =
    typeof raw === 'number'
      ? Math.trunc(raw)
      : typeof raw === 'string'
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isInteger(n) || n < MIN_PORT || n > MAX_PORT) {
    throw new Error(`Invalid port in ${label} (must be 1-65535)`);
  }
  return n;
}

function asBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid integer value (expected ${String(min)}-${String(max)})`);
  }
  const trunc = Math.trunc(n);
  if (trunc < min || trunc > max) {
    throw new Error(`Integer value out of range (${String(min)}-${String(max)})`);
  }
  return trunc;
}

function asBool(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'boolean') {
    throw new Error('Invalid boolean value (expected true or false)');
  }
  return raw;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function asCleanStr(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function mergeSecrets(
  existing: VaultStringMap,
  updates: VaultStringMap,
  allowedKeys: readonly VaultSecretKey[]
): { merged: VaultStringMap; changed: string[] } {
  const merged: VaultMutableStringMap = {};
  const changed: string[] = [];
  for (const key of allowedKeys) {
    const incoming = updates[key];
    if (typeof incoming === 'string' && incoming.length > 0) {
      merged[key] = incoming;
      changed.push(key);
    } else if (existing[key]) {
      merged[key] = existing[key];
    }
  }
  return { merged, changed };
}

function assertSnmpProto(
  raw: unknown,
  allowed: ReadonlySet<string>,
  fallback: string,
  label: string
): string {
  const val =
    typeof raw === 'string' && raw.trim().length > 0 ? raw.trim().toUpperCase() : fallback;
  if (!allowed.has(val)) throw new Error(`Invalid protocol "${val}" in ${label}`);
  return val;
}

function validateSnmpV3Secrets(merged: VaultStringMap, required: boolean, label: string): void {
  for (const k of ['user', 'auth_pass', 'priv_pass'] as const) {
    const v = merged[k] ?? '';
    if (!v) {
      if (required) throw new Error(`Missing required SNMPv3 field "${k}" in ${label}`);
      continue;
    }
    assertSafeSnmpConfValue(v, `${label}.${k}`);
  }
}

interface ProtocolValidationCtx {
  readonly effectiveMeta: VaultJsonMap;
  readonly existing: VaultStringMap;
  readonly updates: VaultStringMap;
  readonly enabled: boolean;
  readonly shouldCheckTargets: boolean;
  readonly lanCidrs: readonly string[];
}

function validateSnmpMetaAndSecrets(
  protocol: 'snmp_v3' | 'snmp_v2c' | 'snmp_v1',
  ctx: ProtocolValidationCtx
): { meta: VaultJsonMap; secrets: VaultStringMap; changed: string[] } {
  const { effectiveMeta, existing, updates, enabled, shouldCheckTargets, lanCidrs } = ctx;
  const rawHost = asCleanStr(effectiveMeta.host);
  const host =
    rawHost && shouldCheckTargets
      ? assertAllowedDeviceTarget(rawHost, {
          mode: 'ip',
          allowedCidrs: lanCidrs,
          allowOutsideLanCidrs: true,
          label: `${protocol}.host`
        })
      : rawHost;
  const port = asOptionalPort(effectiveMeta.port, `${protocol}.port`);
  const meta: VaultMutableJsonMap = {
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {})
  };

  if (protocol === 'snmp_v3') {
    meta.auth_proto = assertSnmpProto(
      effectiveMeta.auth_proto,
      VALID_AUTH_PROTOS,
      'SHA',
      'snmp_v3.auth_proto'
    );
    meta.priv_proto = assertSnmpProto(
      effectiveMeta.priv_proto,
      VALID_PRIV_PROTOS,
      'AES',
      'snmp_v3.priv_proto'
    );
    const { merged, changed } = mergeSecrets(existing, updates, ['user', 'auth_pass', 'priv_pass']);
    validateSnmpV3Secrets(merged, enabled, 'snmp_v3');
    return { meta, secrets: merged, changed };
  }

  const { merged, changed } = mergeSecrets(existing, updates, ['community']);
  const comm = merged.community ?? '';
  if (enabled && !comm) throw new Error(`Missing required field "community" in ${protocol}`);
  if (comm) assertSafeSnmpConfValue(comm, `${protocol}.community`);
  return { meta, secrets: merged, changed };
}

function validateExporterMetaAndSecrets(
  protocol: 'windows_exporter' | 'node_exporter',
  ctx: ProtocolValidationCtx
): { meta: VaultJsonMap; secrets: VaultStringMap; changed: string[] } {
  const { effectiveMeta, existing, updates, enabled, shouldCheckTargets, lanCidrs } = ctx;
  const rawScheme = asCleanStr(effectiveMeta.scheme).toLowerCase() || 'http';
  if (rawScheme !== 'http' && rawScheme !== 'https') {
    throw new Error(`Invalid scheme "${rawScheme}" in ${protocol} (expected "http" or "https")`);
  }
  const defaultPort =
    protocol === 'windows_exporter' ? DEFAULT_WIN_EXPORTER_PORT : DEFAULT_NODE_EXPORTER_PORT;
  const port = asOptionalPort(effectiveMeta.port, `${protocol}.port`) ?? defaultPort;
  const timeoutSec = asBoundedInt(
    effectiveMeta.timeout_sec,
    DEFAULT_EXPORTER_TIMEOUT_SEC,
    MIN_TIMEOUT_SEC,
    MAX_EXPORTER_TIMEOUT_SEC
  );
  const rawHost = asCleanStr(effectiveMeta.host);
  const host =
    rawHost && shouldCheckTargets
      ? assertAllowedDeviceTarget(rawHost, {
          mode: 'ip',
          allowedCidrs: lanCidrs,
          allowOutsideLanCidrs: true,
          label: `${protocol}.host`
        })
      : rawHost;
  const { merged, changed } = mergeSecrets(existing, updates, ['user', 'pass']);
  if (enabled && Boolean(merged.user) !== Boolean(merged.pass)) {
    throw new Error(`${protocol} Basic Auth "user" and "pass" must both be set together`);
  }
  return {
    meta: {
      ...(host ? { host } : {}),
      scheme: rawScheme,
      port,
      verify_tls: asBool(effectiveMeta.verify_tls, false),
      timeout_sec: timeoutSec
    },
    secrets: merged,
    changed
  };
}

function assertRequiredUserPass(
  merged: VaultStringMap,
  enabled: boolean,
  protocol: string,
  requirePairedEvenWhenDisabled = false
): void {
  if (requirePairedEvenWhenDisabled && Boolean(merged.user) !== Boolean(merged.pass)) {
    throw new Error(`${protocol} "user" and "pass" must both be set together`);
  }
  if (enabled && (!merged.user || !merged.pass)) {
    throw new Error(`Both "user" and "pass" are required in ${protocol} when enabled`);
  }
}

function validateSwosHttp(ctx: ProtocolValidationCtx): {
  meta: VaultJsonMap;
  secrets: VaultStringMap;
  changed: string[];
} {
  const rawHost = asCleanStr(ctx.effectiveMeta.host);
  const host =
    rawHost && ctx.shouldCheckTargets
      ? assertAllowedDeviceTarget(rawHost, {
          mode: 'ip',
          allowedCidrs: ctx.lanCidrs,
          allowOutsideLanCidrs: true,
          label: 'swos_http.host'
        })
      : rawHost;
  const { merged, changed } = mergeSecrets(ctx.existing, ctx.updates, ['user', 'pass']);
  assertRequiredUserPass(merged, ctx.enabled, 'swos_http', true);
  return { meta: host ? { host } : {}, secrets: merged, changed };
}

function validateRouterRest(
  ctx: ProtocolValidationCtx,
  timeoutSec: number
): { meta: VaultJsonMap; secrets: VaultStringMap; changed: string[] } {
  const rawUrls = asStringArray(ctx.effectiveMeta.urls);
  const urls = ctx.shouldCheckTargets
    ? rawUrls.map((u) =>
        assertAllowedDeviceTarget(u, {
          mode: 'http',
          defaultScheme: 'https',
          allowedCidrs: ctx.lanCidrs,
          label: 'router_rest.urls'
        })
      )
    : rawUrls;
  const { merged, changed } = mergeSecrets(ctx.existing, ctx.updates, ['user', 'pass']);
  assertRequiredUserPass(merged, ctx.enabled, 'router_rest');
  return {
    meta: {
      urls,
      verify_tls: asBool(ctx.effectiveMeta.verify_tls, false),
      timeout_sec: timeoutSec
    },
    secrets: merged,
    changed
  };
}

function validateTplink(
  ctx: ProtocolValidationCtx,
  timeoutSec: number
): { meta: VaultJsonMap; secrets: VaultStringMap; changed: string[] } {
  const rawHosts = asStringArray(ctx.effectiveMeta.hosts);
  const normalized = ctx.shouldCheckTargets
    ? rawHosts.map((h) =>
        assertAllowedDeviceTarget(h, {
          mode: 'http',
          defaultScheme: 'http',
          allowedCidrs: ctx.lanCidrs,
          label: 'tplink.hosts'
        })
      )
    : rawHosts;
  const { merged, changed } = mergeSecrets(ctx.existing, ctx.updates, ['password']);
  if (ctx.enabled && !merged.password) {
    throw new Error('Missing required field "password" in tplink');
  }
  return {
    meta: {
      hosts: [...new Set(normalized)],
      tls_insecure: asBool(ctx.effectiveMeta.tls_insecure, false),
      timeout_sec: timeoutSec
    },
    secrets: merged,
    changed
  };
}

function validateNvrIsapi(
  ctx: ProtocolValidationCtx,
  timeoutSec: number
): { meta: VaultJsonMap; secrets: VaultStringMap; changed: string[] } {
  const rawHost = asCleanStr(ctx.effectiveMeta.host);
  const host =
    rawHost && ctx.shouldCheckTargets
      ? assertAllowedDeviceTarget(rawHost, {
          mode: 'http',
          defaultScheme: 'https',
          allowedCidrs: ctx.lanCidrs,
          label: 'nvr_isapi.host'
        })
      : rawHost;
  const { merged, changed } = mergeSecrets(ctx.existing, ctx.updates, ['user', 'pass']);
  assertRequiredUserPass(merged, ctx.enabled, 'nvr_isapi');
  return {
    meta: {
      host,
      verify_tls: asBool(ctx.effectiveMeta.verify_tls, false),
      timeout_sec: timeoutSec
    },
    secrets: merged,
    changed
  };
}

function validateHttpMetaAndSecrets(
  protocol: 'router_rest' | 'swos_http' | 'nvr_isapi' | 'tplink',
  ctx: ProtocolValidationCtx
): { meta: VaultJsonMap; secrets: VaultStringMap; changed: string[] } {
  if (protocol === 'swos_http') return validateSwosHttp(ctx);
  const timeoutSec = asBoundedInt(
    ctx.effectiveMeta.timeout_sec,
    DEFAULT_TIMEOUT_SEC,
    MIN_TIMEOUT_SEC,
    MAX_TIMEOUT_SEC
  );
  if (protocol === 'router_rest') return validateRouterRest(ctx, timeoutSec);
  if (protocol === 'tplink') return validateTplink(ctx, timeoutSec);
  return validateNvrIsapi(ctx, timeoutSec);
}

function validateTelegramProfile(
  effectiveMeta: VaultJsonMap,
  existingSecrets: VaultStringMap,
  secretUpdates: VaultStringMap,
  enabled: boolean
): ValidatedVaultProfileInput {
  const { merged, changed } = mergeSecrets(existingSecrets, secretUpdates, ['bot_token']);
  const token = merged.bot_token ?? '';
  if (enabled && !token) throw new Error('Missing required field "bot_token" in telegram');
  if (token && !TELEGRAM_TOKEN_RE.test(token)) {
    throw new Error('Invalid Telegram bot_token format');
  }
  return {
    protocol: 'telegram',
    binding_level: 'template',
    node_id: null,
    last_ip: null,
    enabled,
    meta: {
      protect_content: asBool(effectiveMeta.protect_content, true),
      timeout_sec: asBoundedInt(
        effectiveMeta.timeout_sec,
        DEFAULT_TIMEOUT_SEC,
        MIN_TIMEOUT_SEC,
        MAX_TIMEOUT_SEC
      ),
      hold_down_sec: asBoundedInt(
        effectiveMeta.hold_down_sec,
        DEFAULT_HOLD_DOWN_SEC,
        0,
        MAX_HOLD_DOWN_SEC
      ),
      cooldown_sec: asBoundedInt(
        effectiveMeta.cooldown_sec,
        DEFAULT_COOLDOWN_SEC,
        0,
        MAX_COOLDOWN_SEC
      )
    },
    secrets: merged,
    changedFields: [...changed, 'meta']
  };
}

function resolveValidatedLastIp(
  params: ValidateVaultProfileParams,
  effectiveMeta: VaultJsonMap,
  shouldCheckTargets: boolean
): string | null {
  if (params.binding_level !== 'node') return null;
  const rawLastIp = asCleanStr(params.rawLastIp ?? '') || asCleanStr(effectiveMeta.host);
  if (!rawLastIp) return null;
  if (!shouldCheckTargets) return rawLastIp;
  return assertAllowedDeviceTarget(rawLastIp, {
    mode: rawLastIp.includes('://') ? 'http' : 'ip',
    allowedCidrs: params.lanCidrs,
    allowOutsideLanCidrs: true,
    label: `${params.protocol}.last_ip`
  });
}

export function validateAndMergeVaultProfile(
  params: ValidateVaultProfileParams
): ValidatedVaultProfileInput {
  const { protocol, binding_level, enabled, lanCidrs } = params;
  if (binding_level === 'node' && !NODE_PROTOCOL_SET.has(protocol)) {
    throw new Error(`Protocol "${protocol}" cannot be bound at node level`);
  }
  const nodeId = binding_level === 'node' ? validateNodeId(params.rawNodeId) : null;
  const effectiveMeta: VaultJsonMap = { ...params.existingMeta, ...params.rawMeta };
  const existingSecrets = params.existingSecrets ?? {};
  const shouldCheckTargets = enabled || !params.skipSsrfOnDisabled;
  const lastIp = resolveValidatedLastIp(params, effectiveMeta, shouldCheckTargets);

  if (protocol === 'telegram') {
    return validateTelegramProfile(effectiveMeta, existingSecrets, params.secretUpdates, enabled);
  }

  const hasAnyIncomingSecret = Object.values(params.secretUpdates).some(
    (v) => typeof v === 'string' && v.length > 0
  );
  const secretsRequired =
    enabled &&
    (binding_level === 'template' ||
      hasAnyIncomingSecret ||
      Object.keys(existingSecrets).length > 0);
  const pCtx: ProtocolValidationCtx = {
    effectiveMeta,
    existing: existingSecrets,
    updates: params.secretUpdates,
    enabled: secretsRequired,
    shouldCheckTargets,
    lanCidrs
  };
  const result =
    protocol === 'snmp_v3' || protocol === 'snmp_v2c' || protocol === 'snmp_v1'
      ? validateSnmpMetaAndSecrets(protocol, pCtx)
      : protocol === 'windows_exporter' || protocol === 'node_exporter'
        ? validateExporterMetaAndSecrets(protocol, { ...pCtx, enabled })
        : validateHttpMetaAndSecrets(protocol, pCtx);

  const finalMeta: VaultMutableJsonMap = { ...result.meta };
  if (binding_level === 'template') {
    // Global templates must never store device-specific targets (host, hosts, urls).
    delete finalMeta.host;
    delete finalMeta.hosts;
    delete finalMeta.urls;
  }

  return {
    protocol,
    binding_level,
    node_id: nodeId,
    last_ip: lastIp,
    enabled,
    meta: finalMeta,
    secrets: result.secrets,
    changedFields: [...result.changed, 'meta']
  };
}
