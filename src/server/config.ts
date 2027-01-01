/**
 * Environment-driven configuration loader and CIDR/IP helpers.
 */
import { hkdfSync } from 'node:crypto';
import { isIP } from 'node:net';

import {
  DEFAULT_ACTIVITY_RETENTION_DAYS,
  MAX_ACTIVITY_RETENTION_DAYS
} from '../shared/activityIntervals.ts';
import {
  MAX_AUTH_PASSWORD_LEN,
  MAX_AUTH_USERNAME_LEN,
  MIN_AUTH_PASSWORD_LEN,
  MIN_AUTH_SESSION_SECRET_LEN
} from '../shared/auth.ts';
import { ERROR_LOG_MAX_CLIENT, ERROR_LOG_MAX_SERVER } from '../shared/errorLog.ts';
import { hasControlChar } from '../shared/normalize.ts';
import { SECURITY_LOG_MAX_ROWS } from '../shared/securityAnomalies.ts';
import { TELEGRAM_LIMITS } from '../shared/telegram.ts';
import {
  TELEGRAM_SEND_LOG_MAX_CAP,
  TELEGRAM_SEND_LOG_MAX_ROWS,
  TELEGRAM_SEND_LOG_MIN_ROWS
} from '../shared/telegramSendLog.ts';
import { RUNTIME_SETTING_BOUNDS, type RuntimeSettingKey } from '../shared/thresholds.ts';
import { TOPOLOGY_MOVE_LOG_MAX_ROWS } from '../shared/topologyMoveLog.ts';
import {
  assertSafeSnmpConfValue,
  normalizePrinterIp,
  parseOptionalStrictBool,
  parsePrinterCredentials,
  parsePrinterHosts,
  parseSnmpCredentialMap,
  type PrinterSnmpCredential,
  type PrinterSnmpTarget
} from './printerConfig.ts';
import { parseRouterRestTargets, type RouterRestTarget } from './routerRestConfig.ts';
import { parseSensorConfig, type SensorConfig } from './sensorConfig.ts';

export type { PrinterSnmpTarget } from './printerConfig.ts';

export type { RouterRestTarget };

const PLACEHOLDER_KEYS = new Set([
  '',
  '<generar-token-hex-32-obligatorio>',
  'change-me',
  'changeme'
]);

const DEFAULT_PORT = 8010;
const IPV4_FAMILY = 4;
const IPV6_FAMILY = 6;
const MIN_TOPO_INTERVAL_SEC = 30;
const MIN_TPLINK_INTERVAL_SEC = 15;
const MIN_TPLINK_STALE_TTL_SEC = 30;
const MIN_NVR_INTERVAL_SEC = 30;
const MIN_PORT = 1;
const MAX_PORT = 65535;
const DEFAULT_METRICS_INTERVAL = 30;
const DEFAULT_TOPO_INTERVAL = 180;
const DEFAULT_TPLINK_INTERVAL = 60;
const DEFAULT_UI_REFRESH = 30;
const DEFAULT_SNMP_TIMEOUT = 5;
const DEFAULT_SNMP_RETRIES = 1;
const DEFAULT_SNMP_DISCOVERY_RETRIES = 1;
const DEFAULT_BULK_MAX_REP = 15;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_OFFLINE_RETENTION_HOURS = 336;
const DEFAULT_DB_CLEANUP_HOUR = 0;
const MAX_CLEANUP_HOUR = 23;
const DEFAULT_DB_CLEANUP_INTERVAL = 3600;
const DEFAULT_TPLINK_TIMEOUT = 10;
const DEFAULT_TPLINK_BACKOFF = 120;
const DEFAULT_TPLINK_STALE_TTL = 300;
const DEFAULT_NVR_INTERVAL = 300;
const DEFAULT_NVR_TIMEOUT = 5;
const DEFAULT_PRINTER_POLL_INTERVAL = 300;
const MIN_PRINTER_POLL_INTERVAL_SEC = 60;
const DEFAULT_PRINTER_TIMEOUT = 5;
const MAX_PRINTER_TIMEOUT_SEC = 30;
const DEFAULT_REST_TIMEOUT = 5;
const DEFAULT_WIN_EXP_PORT = 9182;
const DEFAULT_DISCOVERY_INTERVAL = 300;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_DISCOVERY_TIMEOUT = 2;
const DEFAULT_OUI_TTL_DAYS = 30;
const DEFAULT_OUI_TIMEOUT = 15;
const DEFAULT_SNMP_PORT = 161;
const DEFAULT_OUI_URL = 'https://standards-oui.ieee.org/oui/oui.txt';
const DEFAULT_AUTH_SESSION_TTL_DAYS = 7;
const MIN_AUTH_SESSION_TTL_DAYS = 1;
const MAX_AUTH_SESSION_TTL_DAYS = 90;
const SECONDS_PER_DAY = 86_400;
const AUTH_HKDF_KEY_LEN = 32;
const AUTH_HKDF_SALT = 'snmp-bridge-auth-salt-v1';
const AUTH_HKDF_INFO = 'snmp-bridge-session-secret-v1';
const FORBIDDEN_PASSWORDS = new Set([
  'password',
  'admin123',
  'viewer123',
  '12345678',
  'qwerty123',
  'changeme'
]);
const WEAK_SECRET_SUBSTRINGS = ['change-me', 'changeme', 'your-'] as const;

export type AuthCookieSecureMode = 'auto' | 'true' | 'false';

export interface ParsedCidr {
  readonly raw: string;
  readonly family: 4 | 6;
  readonly network: bigint;
  readonly prefix: number;
}

export interface Settings {
  readonly bindHost: string;
  readonly port: number;
  readonly apiKey: string;
  readonly lanCidr: ParsedCidr;
  readonly lanCidrs: readonly ParsedCidr[];
  readonly allowedCidrs: readonly ParsedCidr[];
  readonly frameAncestors: string;
  readonly rdnsEnabled: boolean;
  readonly logLevel: string;
  readonly siteName: string;
  readonly runtimeSources: Record<RuntimeSettingKey, 'default' | 'env'>;

  readonly snmpMetricsInterval: number;
  readonly snmpTopoInterval: number;
  readonly tplinkPollInterval: number;
  readonly topologyUiRefresh: number;

  readonly snmpTimeout: number;
  readonly snmpRetries: number;
  readonly snmpBulkMaxRep: number;
  readonly switchUseGetbulk: boolean;
  readonly snmpDefaultPort: number;
  readonly snmpPortOverrides: ReadonlyMap<string, number>;
  readonly snmpCredentialOverrides: ReadonlyMap<string, PrinterSnmpCredential>;

  readonly dbPath: string;
  readonly retentionDays: number;
  readonly offlineRetentionHours: number;
  readonly dbCleanupHour: number;
  readonly dbCleanupInterval: number;

  readonly routerEnabled: boolean;
  readonly routerName: string;
  readonly routerHost: string;
  readonly routerSnmpUser: string;
  readonly routerSnmpAuthProto: string;
  readonly routerSnmpAuthPass: string;
  readonly routerSnmpPrivProto: string;
  readonly routerSnmpPrivPass: string;

  readonly switchEnabled: boolean;
  readonly switchName: string;
  readonly switchHost: string;
  readonly switchSnmpCommunity: string;
  readonly swosHttpUser: string | null;
  readonly swosHttpPass: string | null;

  readonly tplinkEnabled: boolean;
  readonly tplinkHosts: readonly string[];
  readonly tplinkPassword: string;
  readonly tplinkTlsInsecure: boolean;
  readonly tplinkTimeout: number;
  readonly tplinkBackoff: number;
  readonly tplinkStaleTtl: number;

  readonly nvrEnabled: boolean;
  readonly nvrHost: string;
  readonly nvrPollInterval: number;
  readonly nvrTimeout: number;
  readonly nvrIsapiUser: string;
  readonly nvrIsapiPass: string;
  readonly nvrIsapiVerifyTls: boolean;

  readonly routerRestEnabled: boolean;
  readonly routerRestTargets: readonly RouterRestTarget[];

  readonly printerEnabled: boolean;
  readonly printerPollInterval: number;
  readonly printerHosts: readonly string[];
  readonly printerSnmpCommunity: string;
  readonly printerTargets: readonly PrinterSnmpTarget[];
  readonly printerTimeout: number;

  readonly winExporterEnabled: boolean;
  readonly winExporterPort: number;
  readonly errorLogMaxServer: number;
  readonly errorLogMaxClient: number;
  readonly topologyMoveLogMaxRows: number;
  readonly securityLogMaxRows: number;
  readonly telegramLogMaxRows: number;
  readonly activityRetentionDays: number;

  readonly snmpDiscoveryEnabled: boolean;
  readonly snmpDiscoveryInterval: number;
  readonly snmpDiscoveryConcurrency: number;
  readonly snmpDiscoveryTimeout: number;
  readonly snmpDiscoveryRetries: number;
  readonly snmpPollConcurrency: number;
  readonly ouiLookupEnabled: boolean;
  readonly ouiCacheTtlDays: number;
  readonly ouiSourceUrl: string;
  readonly ouiFetchTimeout: number;
  readonly wolBroadcastAddr: string | null;
  readonly wolCooldownSeconds: number;

  readonly authPublicViewer: boolean;
  readonly authAdminUser: string;
  readonly authAdminPass: string;
  readonly authSessionSecret: string;
  readonly authSessionTtlSec: number;
  readonly authCookieSecure: AuthCookieSecureMode;

  readonly telegramEnabled: boolean;
  readonly telegramBotToken: string | null;
  readonly telegramProtectContent: boolean;
  readonly telegramTimeoutSeconds: number;
  readonly telegramHoldDownSeconds: number;
  readonly telegramCooldownSeconds: number;
  readonly sensor: SensorConfig;
}

const TELEGRAM_BOT_TOKEN_RE = /^[0-9]{6,15}:[A-Za-z0-9_-]{20,80}$/;
const DEFAULT_TELEGRAM_TIMEOUT_SEC = 10;
const MIN_TELEGRAM_TIMEOUT_SEC = 2;
const MAX_TELEGRAM_TIMEOUT_SEC = 60;
const DEFAULT_TELEGRAM_HOLD_DOWN_SEC = 60;
const MAX_TELEGRAM_HOLD_DOWN_SEC = 3600;
const DEFAULT_TELEGRAM_COOLDOWN_SEC = 300;

export function resolveTelegramSettings(
  env: NodeJS.ProcessEnv
): Pick<
  Settings,
  | 'telegramEnabled'
  | 'telegramBotToken'
  | 'telegramProtectContent'
  | 'telegramTimeoutSeconds'
  | 'telegramHoldDownSeconds'
  | 'telegramCooldownSeconds'
> {
  const telegramEnabled = readBool(env, 'TELEGRAM_ENABLED', false);
  const rawToken = readStr(env, 'TELEGRAM_BOT_TOKEN');
  if (rawToken && !TELEGRAM_BOT_TOKEN_RE.test(rawToken)) {
    throw new Error('TELEGRAM_BOT_TOKEN format is invalid');
  }
  if (telegramEnabled && !rawToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is required when TELEGRAM_ENABLED=true');
  }

  const telegramTimeoutSeconds = readInt(
    env,
    'TELEGRAM_TIMEOUT_SECONDS',
    DEFAULT_TELEGRAM_TIMEOUT_SEC,
    MIN_TELEGRAM_TIMEOUT_SEC
  );
  if (telegramTimeoutSeconds > MAX_TELEGRAM_TIMEOUT_SEC) {
    throw new Error(
      `TELEGRAM_TIMEOUT_SECONDS must be <= ${String(MAX_TELEGRAM_TIMEOUT_SEC)}, got ${String(telegramTimeoutSeconds)}`
    );
  }
  const telegramHoldDownSeconds = readInt(
    env,
    'TELEGRAM_HOLD_DOWN_SECONDS',
    DEFAULT_TELEGRAM_HOLD_DOWN_SEC,
    0
  );
  if (telegramHoldDownSeconds > MAX_TELEGRAM_HOLD_DOWN_SEC) {
    throw new Error(
      `TELEGRAM_HOLD_DOWN_SECONDS must be <= ${String(MAX_TELEGRAM_HOLD_DOWN_SEC)}, got ${String(telegramHoldDownSeconds)}`
    );
  }
  const telegramCooldownSeconds = readInt(
    env,
    'TELEGRAM_COOLDOWN_SECONDS',
    DEFAULT_TELEGRAM_COOLDOWN_SEC,
    0
  );
  if (telegramCooldownSeconds > TELEGRAM_LIMITS.cooldownMax) {
    throw new Error(
      `TELEGRAM_COOLDOWN_SECONDS must be <= ${String(TELEGRAM_LIMITS.cooldownMax)}, got ${String(telegramCooldownSeconds)}`
    );
  }

  const telegramProtectContent = readBool(env, 'TELEGRAM_PROTECT_CONTENT', false);

  return {
    telegramEnabled,
    telegramBotToken: rawToken || null,
    telegramProtectContent,
    telegramTimeoutSeconds,
    telegramHoldDownSeconds,
    telegramCooldownSeconds
  };
}

const DEFAULT_WOL_COOLDOWN_SEC = 20;
const MIN_WOL_COOLDOWN_SEC = 5;
const MAX_WOL_COOLDOWN_SEC = 300;

const IPV4_BITS = 32n;
const IPV6_BITS = 128n;
const BYTE_SHIFT = 8n;
const HEXTET_SHIFT = 16n;
const IPV4_MAPPED_PREFIX = '::ffff:';

export function stripIpv4Mapped(addr: string): string {
  const lower = addr.trim().toLowerCase();
  if (lower.startsWith(IPV4_MAPPED_PREFIX)) {
    const tail = lower.slice(IPV4_MAPPED_PREFIX.length);
    if (isIP(tail) === 4) return tail;
  }
  return lower;
}

function ipToBigInt(addr: string): { family: 4 | 6; value: bigint } | null {
  const cleaned = stripIpv4Mapped(addr);
  const fam = isIP(cleaned);
  if (fam === IPV4_FAMILY) {
    let val = 0n;
    for (const part of cleaned.split('.')) {
      val = (val << BYTE_SHIFT) | BigInt(Number.parseInt(part, 10));
    }
    return { family: IPV4_FAMILY, value: val };
  }
  if (fam === IPV6_FAMILY) {
    const zoneIdx = cleaned.indexOf('%');
    const bare = zoneIdx >= 0 ? cleaned.slice(0, zoneIdx) : cleaned;
    const halves = bare.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
    const groups = [
      ...left,
      ...Array.from<string>({ length: Math.max(0, missing) }).fill('0'),
      ...right
    ];
    let val = 0n;
    for (const g of groups) {
      val = (val << HEXTET_SHIFT) | BigInt(Number.parseInt(g || '0', 16));
    }
    return { family: IPV6_FAMILY, value: val };
  }
  return null;
}

export function parseCidr(raw: string): ParsedCidr {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf('/');
  const addrPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const parsed = ipToBigInt(addrPart);
  if (!parsed) {
    throw new Error(`Invalid CIDR/IP address: ${raw}`);
  }
  const maxBits = parsed.family === 4 ? Number(IPV4_BITS) : Number(IPV6_BITS);
  const prefix = slashIdx >= 0 ? Number.parseInt(trimmed.slice(slashIdx + 1), 10) : maxBits;
  if (!Number.isFinite(prefix) || prefix < 0 || prefix > maxBits) {
    throw new Error(`Invalid CIDR prefix length in: ${raw}`);
  }
  const shift = BigInt(maxBits - prefix);
  const mask = prefix === 0 ? 0n : ((1n << BigInt(maxBits)) - 1n) ^ ((1n << shift) - 1n);
  return { raw: trimmed, family: parsed.family, network: parsed.value & mask, prefix };
}

export function isIpInCidr(addr: string, cidr: ParsedCidr): boolean {
  const parsed = ipToBigInt(addr);
  if (!parsed || parsed.family !== cidr.family) return false;
  const maxBits = parsed.family === 4 ? IPV4_BITS : IPV6_BITS;
  const shift = maxBits - BigInt(cidr.prefix);
  const mask = cidr.prefix === 0 ? 0n : ((1n << maxBits) - 1n) ^ ((1n << shift) - 1n);
  return (parsed.value & mask) === cidr.network;
}

export function isIpAllowed(addr: string, allowed: readonly ParsedCidr[]): boolean {
  if (!addr) return false;
  return allowed.some((cidr) => isIpInCidr(addr, cidr));
}

export function snmpPortFor(settings: Settings, host: string): number {
  const key = host
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return settings.snmpPortOverrides.get(key) ?? settings.snmpDefaultPort;
}

export function snmpCredentialFor(
  settings: Settings,
  host: string
): PrinterSnmpCredential | undefined {
  if (settings.snmpCredentialOverrides.size === 0) return undefined;
  const trimmed = host.trim();
  const bare = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (!bare || isIP(bare) === 0) return undefined;
  return settings.snmpCredentialOverrides.get(normalizePrinterIp(trimmed, 'SNMP host'));
}

export function parseSnmpPortOverrides(raw: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of raw.split(',')) {
    const tok = part.trim();
    if (!tok) continue;
    let host: string;
    let portStr: string;
    if (tok.startsWith('[')) {
      const m = /^\[([^\]]+)\]:(\d+)$/.exec(tok);
      if (!m?.[1] || !m[2]) {
        throw new Error(`Invalid SNMP_PORT_OVERRIDES entry: ${tok}`);
      }
      host = m[1].trim();
      portStr = m[2];
    } else {
      const parts = tok.split(':');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new Error(`Invalid SNMP_PORT_OVERRIDES entry: ${tok}`);
      }
      host = parts[0].trim();
      portStr = parts[1].trim();
    }
    const port = Number.parseInt(portStr, 10);
    if (!host || !Number.isFinite(port) || port < MIN_PORT || port > MAX_PORT) {
      throw new Error(`Invalid SNMP_PORT_OVERRIDES port (1-65535): ${tok}`);
    }
    out.set(host.toLowerCase(), port);
  }
  return out;
}

function readStr(env: NodeJS.ProcessEnv, name: string, fallback = ''): string {
  const val = env[name];
  return val === undefined ? fallback : val.trim();
}

function readBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  return lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on';
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number, minVal = 1): number {
  const raw = env[name];
  const val = raw && raw.trim() !== '' ? Number.parseInt(raw.trim(), 10) : fallback;
  if (!Number.isFinite(val) || val < minVal) {
    throw new Error(`${name} must be >= ${String(minVal)}, got ${String(raw ?? fallback)}`);
  }
  return val;
}

function isWeakOrPlaceholderSecret(value: string): boolean {
  const lower = value.toLowerCase();
  if (FORBIDDEN_PASSWORDS.has(lower)) return true;
  return WEAK_SECRET_SUBSTRINGS.some((sub) => lower.includes(sub));
}

function assertValidAuthUsername(name: string, raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_AUTH_USERNAME_LEN || hasControlChar(trimmed)) {
    throw new Error(
      `${name} must be 1-${String(MAX_AUTH_USERNAME_LEN)} printable characters in .env`
    );
  }
  return trimmed;
}

function assertValidAuthPassword(name: string, raw: string): string {
  if (
    raw.length < MIN_AUTH_PASSWORD_LEN ||
    raw.length > MAX_AUTH_PASSWORD_LEN ||
    isWeakOrPlaceholderSecret(raw)
  ) {
    throw new Error(
      `${name} must be ${String(MIN_AUTH_PASSWORD_LEN)}-${String(MAX_AUTH_PASSWORD_LEN)} chars and non-placeholder in .env`
    );
  }
  return raw;
}

function parseAuthCookieSecure(raw: string): AuthCookieSecureMode {
  const lower = raw.trim().toLowerCase();
  if (lower === 'auto' || lower === 'true' || lower === 'false') return lower;
  throw new Error(`AUTH_COOKIE_SECURE must be one of auto|true|false, got '${raw}'`);
}

function resolveAuthSettings(
  env: NodeJS.ProcessEnv,
  apiKey: string
): Pick<
  Settings,
  | 'authPublicViewer'
  | 'authAdminUser'
  | 'authAdminPass'
  | 'authSessionSecret'
  | 'authSessionTtlSec'
  | 'authCookieSecure'
> {
  const authPublicViewer = readBool(env, 'AUTH_PUBLIC_VIEWER', false);
  const authAdminUser = assertValidAuthUsername('AUTH_ADMIN_USER', readStr(env, 'AUTH_ADMIN_USER'));
  const authAdminPass = assertValidAuthPassword('AUTH_ADMIN_PASS', readStr(env, 'AUTH_ADMIN_PASS'));

  if (readStr(env, 'AUTH_VIEWER_USER') || readStr(env, 'AUTH_VIEWER_PASS')) {
    throw new Error(
      'AUTH_VIEWER_USER and AUTH_VIEWER_PASS were removed; manage viewer and admin users in Options -> Users'
    );
  }

  const rawSessionSecret = readStr(env, 'AUTH_SESSION_SECRET');
  let authSessionSecret: string;
  if (rawSessionSecret) {
    if (
      rawSessionSecret.length < MIN_AUTH_SESSION_SECRET_LEN ||
      isWeakOrPlaceholderSecret(rawSessionSecret)
    ) {
      throw new Error(
        `AUTH_SESSION_SECRET must be at least ${String(MIN_AUTH_SESSION_SECRET_LEN)} chars and non-placeholder`
      );
    }
    authSessionSecret = rawSessionSecret;
  } else {
    authSessionSecret = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(apiKey, 'utf8'),
        Buffer.from(AUTH_HKDF_SALT, 'utf8'),
        Buffer.from(AUTH_HKDF_INFO, 'utf8'),
        AUTH_HKDF_KEY_LEN
      )
    ).toString('hex');
  }

  const ttlDays = readInt(
    env,
    'AUTH_SESSION_TTL_DAYS',
    DEFAULT_AUTH_SESSION_TTL_DAYS,
    MIN_AUTH_SESSION_TTL_DAYS
  );
  if (ttlDays > MAX_AUTH_SESSION_TTL_DAYS) {
    throw new Error(
      `AUTH_SESSION_TTL_DAYS must be <= ${String(MAX_AUTH_SESSION_TTL_DAYS)}, got ${String(ttlDays)}`
    );
  }

  return {
    authPublicViewer,
    authAdminUser,
    authAdminPass,
    authSessionSecret,
    authSessionTtlSec: ttlDays * SECONDS_PER_DAY,
    authCookieSecure: parseAuthCookieSecure(readStr(env, 'AUTH_COOKIE_SECURE', 'auto'))
  };
}

function parseTplinkHosts(env: NodeJS.ProcessEnv): readonly string[] {
  return Array.from(
    new Set(
      readStr(env, 'TPLINK_HOST')
        .split(',')
        .map((s) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )
  );
}

type TplinkSettingsSlice = Pick<
  Settings,
  | 'tplinkEnabled'
  | 'tplinkHosts'
  | 'tplinkPassword'
  | 'tplinkTlsInsecure'
  | 'tplinkTimeout'
  | 'tplinkBackoff'
  | 'tplinkStaleTtl'
>;

type PrinterSettingsSlice = Pick<
  Settings,
  | 'printerEnabled'
  | 'printerPollInterval'
  | 'printerHosts'
  | 'printerSnmpCommunity'
  | 'printerTargets'
  | 'printerTimeout'
>;

function resolveTplinkSettings(env: NodeJS.ProcessEnv): TplinkSettingsSlice {
  const tplinkEnabled = readBool(env, 'TPLINK_ENABLED', false);
  const tplinkHosts = parseTplinkHosts(env);
  const tplinkPassword = readStr(env, 'TPLINK_PASSWORD');
  if (tplinkEnabled && (tplinkHosts.length === 0 || !tplinkPassword)) {
    throw new Error('TPLINK_ENABLED=true requires TPLINK_HOST, TPLINK_PASSWORD');
  }
  return {
    tplinkEnabled,
    tplinkHosts,
    tplinkPassword,
    tplinkTlsInsecure: readBool(env, 'TPLINK_TLS_INSECURE', false),
    tplinkTimeout: readInt(env, 'TPLINK_TIMEOUT_SECONDS', DEFAULT_TPLINK_TIMEOUT, 2),
    tplinkBackoff: readInt(env, 'TPLINK_BACKOFF_SECONDS', DEFAULT_TPLINK_BACKOFF, 10),
    tplinkStaleTtl: readInt(
      env,
      'TPLINK_STALE_TTL_SECONDS',
      DEFAULT_TPLINK_STALE_TTL,
      MIN_TPLINK_STALE_TTL_SEC
    )
  };
}

function resolvePrinterSettings(env: NodeJS.ProcessEnv): PrinterSettingsSlice {
  const printerRawEnabled = parseOptionalStrictBool(env.PRINTER_ENABLED, 'PRINTER_ENABLED');
  const printerSnmpCommunityRaw = readStr(env, 'PRINTER_SNMP_COMMUNITY', '');
  const printerSnmpCommunity = printerSnmpCommunityRaw
    ? assertSafeSnmpConfValue(printerSnmpCommunityRaw, 'PRINTER_SNMP_COMMUNITY')
    : '';
  const printerTargets = parsePrinterCredentials(readStr(env, 'PRINTER_SNMP_CREDENTIALS', ''));
  const printerHosts = parsePrinterHosts(readStr(env, 'PRINTER_HOSTS', ''));
  const hasPrinterCreds = Boolean(printerSnmpCommunity) || printerTargets.length > 0;
  if (printerRawEnabled === true && !hasPrinterCreds) {
    throw new Error(
      'PRINTER_ENABLED=true requires PRINTER_SNMP_COMMUNITY or PRINTER_SNMP_CREDENTIALS'
    );
  }
  return {
    printerEnabled: printerRawEnabled ?? hasPrinterCreds,
    printerPollInterval: Math.min(
      SECONDS_PER_DAY,
      readInt(
        env,
        'PRINTER_POLL_INTERVAL_SECONDS',
        DEFAULT_PRINTER_POLL_INTERVAL,
        MIN_PRINTER_POLL_INTERVAL_SEC
      )
    ),
    printerHosts,
    printerSnmpCommunity,
    printerTargets,
    printerTimeout: Math.min(
      MAX_PRINTER_TIMEOUT_SEC,
      readInt(env, 'PRINTER_TIMEOUT_SECONDS', DEFAULT_PRINTER_TIMEOUT, 1)
    )
  };
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const apiKey = readStr(env, 'BRIDGE_API_KEY');
  if (PLACEHOLDER_KEYS.has(apiKey.toLowerCase())) {
    throw new Error('BRIDGE_API_KEY must be set to a strong non-placeholder value in .env');
  }

  const lanCidrRaw = readStr(env, 'LAN_CIDR', '192.168.1.0/24');
  const lanCidrsRaw = readStr(env, 'LAN_CIDRS');
  const lanCidrs = lanCidrsRaw
    ? lanCidrsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(parseCidr)
    : [parseCidr(lanCidrRaw)];
  const lanCidr = lanCidrs[0];
  if (!lanCidr) {
    throw new Error('LAN_CIDR / LAN_CIDRS must contain at least one valid CIDR');
  }

  const defaultAllowed = [...lanCidrs.map((c) => c.raw), '127.0.0.1/32'].join(',');
  const allowedCidrs = readStr(env, 'ALLOWED_CIDRS', defaultAllowed)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseCidr);

  const routerEnabled = readBool(env, 'ROUTER_ENABLED', true);
  const routerSnmpUser = readStr(env, 'ROUTER_SNMP_USER');
  const routerSnmpAuthPass = readStr(env, 'ROUTER_SNMP_AUTH_PASS');
  const routerSnmpPrivPass = readStr(env, 'ROUTER_SNMP_PRIV_PASS');
  if (routerEnabled && (!routerSnmpUser || !routerSnmpAuthPass || !routerSnmpPrivPass)) {
    throw new Error(
      'ROUTER_ENABLED=true requires ROUTER_SNMP_USER, ROUTER_SNMP_AUTH_PASS, ROUTER_SNMP_PRIV_PASS'
    );
  }

  const switchEnabled = readBool(env, 'SWITCH_ENABLED', true);
  const switchSnmpCommunity = readStr(env, 'SWITCH_SNMP_COMMUNITY');
  if (switchEnabled && !switchSnmpCommunity) {
    throw new Error('SWITCH_ENABLED=true requires SWITCH_SNMP_COMMUNITY');
  }
  const swosHttpUser = readStr(env, 'SWOS_HTTP_USER') || null;
  const swosHttpPass = readStr(env, 'SWOS_HTTP_PASS') || null;
  if (Boolean(swosHttpUser) !== Boolean(swosHttpPass)) {
    throw new Error('SWOS_HTTP_USER and SWOS_HTTP_PASS must both be set together');
  }

  const tplinkSettings = resolveTplinkSettings(env);

  const nvrEnabled = readBool(env, 'NVR_ENABLED', false);
  const nvrHost = readStr(env, 'NVR_HOST');
  const nvrIsapiUser = readStr(env, 'NVR_ISAPI_USER');
  const nvrIsapiPass = readStr(env, 'NVR_ISAPI_PASS');
  if (nvrEnabled && (!nvrHost || !nvrIsapiUser || !nvrIsapiPass)) {
    throw new Error('NVR_ENABLED=true requires NVR_HOST, NVR_ISAPI_USER, NVR_ISAPI_PASS');
  }

  const routerRestEnabled = readBool(env, 'ROUTER_REST_ENABLED', false);
  const routerRestUrlRaw = readStr(env, 'ROUTER_REST_URL', 'https://192.168.1.1');
  const routerRestUser = readStr(env, 'ROUTER_REST_USER');
  const routerRestPass = readStr(env, 'ROUTER_REST_PASS');
  const routerRestVerifyTls = readBool(env, 'ROUTER_REST_VERIFY_TLS', false);
  const routerRestTimeout = readInt(env, 'ROUTER_REST_TIMEOUT_SECONDS', DEFAULT_REST_TIMEOUT, 1);
  const routerRestTargets = parseRouterRestTargets({
    enabled: routerRestEnabled,
    rawUrls: routerRestUrlRaw,
    sharedUser: routerRestUser,
    sharedPass: routerRestPass,
    sharedVerifyTls: routerRestVerifyTls,
    sharedTimeoutSec: routerRestTimeout,
    rawCredentials: readStr(env, 'ROUTER_REST_CREDENTIALS', '')
  });

  const printerSettings = resolvePrinterSettings(env);

  const hasEnvValue = (name: string): 'default' | 'env' => {
    const raw = env[name];
    return raw !== undefined && raw.trim() !== '' ? 'env' : 'default';
  };
  const runtimeSources: Record<RuntimeSettingKey, 'default' | 'env'> = {
    site_name: hasEnvValue('SITE_NAME'),
    topology_ui_refresh_seconds: hasEnvValue('TOPOLOGY_UI_REFRESH_SECONDS'),
    offline_retention_hours: hasEnvValue('OFFLINE_RETENTION_HOURS'),
    retention_days: hasEnvValue('RETENTION_DAYS'),
    db_cleanup_hour: hasEnvValue('DB_CLEANUP_HOUR')
  };

  const wolBroadcastRaw = readStr(env, 'WOL_BROADCAST_ADDR');
  let wolBroadcastAddr: string | null = null;
  if (wolBroadcastRaw) {
    if (isIP(wolBroadcastRaw) !== 4) {
      throw new Error(`Invalid WOL_BROADCAST_ADDR (must be IPv4): ${wolBroadcastRaw}`);
    }
    wolBroadcastAddr = wolBroadcastRaw;
  }
  const wolCooldownRaw = readInt(
    env,
    'WOL_COOLDOWN_SECONDS',
    DEFAULT_WOL_COOLDOWN_SEC,
    MIN_WOL_COOLDOWN_SEC
  );
  if (wolCooldownRaw > MAX_WOL_COOLDOWN_SEC) {
    throw new Error(
      `Invalid WOL_COOLDOWN_SECONDS (${String(wolCooldownRaw)}): maximum is ${String(MAX_WOL_COOLDOWN_SEC)}`
    );
  }

  const retentionDays = readInt(env, 'RETENTION_DAYS', DEFAULT_RETENTION_DAYS, 1);
  if (retentionDays > RUNTIME_SETTING_BOUNDS.retention_days.max) {
    throw new Error(
      `RETENTION_DAYS must be <= ${String(RUNTIME_SETTING_BOUNDS.retention_days.max)}, got ${String(retentionDays)}`
    );
  }
  const authSettings = resolveAuthSettings(env, apiKey);
  const telegramSettings = resolveTelegramSettings(env);

  const activityRetentionDays = readInt(
    env,
    'ACTIVITY_RETENTION_DAYS',
    DEFAULT_ACTIVITY_RETENTION_DAYS,
    1
  );
  if (activityRetentionDays > MAX_ACTIVITY_RETENTION_DAYS) {
    throw new Error(`ACTIVITY_RETENTION_DAYS must be <= ${String(MAX_ACTIVITY_RETENTION_DAYS)}`);
  }
  const telegramLogMaxRows = readInt(
    env,
    'TELEGRAM_LOG_MAX_ROWS',
    TELEGRAM_SEND_LOG_MAX_ROWS,
    TELEGRAM_SEND_LOG_MIN_ROWS
  );
  if (telegramLogMaxRows > TELEGRAM_SEND_LOG_MAX_CAP) {
    throw new Error(`TELEGRAM_LOG_MAX_ROWS must be <= ${String(TELEGRAM_SEND_LOG_MAX_CAP)}`);
  }

  return {
    bindHost: readStr(env, 'BRIDGE_BIND_HOST', '127.0.0.1'),
    port: readInt(env, 'BRIDGE_PORT', DEFAULT_PORT, 1),
    apiKey,
    lanCidr,
    lanCidrs,
    allowedCidrs,
    frameAncestors: readStr(env, 'FRAME_ANCESTORS', 'http://127.0.0.1:8080'),
    rdnsEnabled: readBool(env, 'RDNS_ENABLED', false),
    logLevel: readStr(env, 'LOG_LEVEL', 'INFO').toUpperCase(),
    siteName: readStr(env, 'SITE_NAME', 'Homelab') || 'Homelab',
    runtimeSources,

    snmpMetricsInterval: readInt(env, 'SNMP_METRICS_INTERVAL_SECONDS', DEFAULT_METRICS_INTERVAL, 5),
    snmpTopoInterval: readInt(
      env,
      'SNMP_TOPO_INTERVAL_SECONDS',
      DEFAULT_TOPO_INTERVAL,
      MIN_TOPO_INTERVAL_SEC
    ),
    tplinkPollInterval: readInt(
      env,
      'TPLINK_POLL_INTERVAL_SECONDS',
      DEFAULT_TPLINK_INTERVAL,
      MIN_TPLINK_INTERVAL_SEC
    ),
    topologyUiRefresh: readInt(env, 'TOPOLOGY_UI_REFRESH_SECONDS', DEFAULT_UI_REFRESH, 5),

    snmpTimeout: readInt(env, 'SNMP_TIMEOUT_SECONDS', DEFAULT_SNMP_TIMEOUT, 1),
    snmpRetries: readInt(env, 'SNMP_RETRIES', DEFAULT_SNMP_RETRIES, 0),
    snmpBulkMaxRep: readInt(env, 'SNMP_BULK_MAX_REPETITIONS', DEFAULT_BULK_MAX_REP, 1),
    switchUseGetbulk: readBool(env, 'SWITCH_USE_GETBULK', true),
    snmpDefaultPort: readInt(env, 'SNMP_DEFAULT_PORT', DEFAULT_SNMP_PORT, 1),
    snmpPortOverrides: parseSnmpPortOverrides(readStr(env, 'SNMP_PORT_OVERRIDES', '')),
    snmpCredentialOverrides: parseSnmpCredentialMap(
      readStr(env, 'SNMP_CREDENTIAL_OVERRIDES', ''),
      'SNMP_CREDENTIAL_OVERRIDES',
      false
    ),

    dbPath: readStr(env, 'DB_PATH', '/app/data/metrics.db'),
    retentionDays,
    offlineRetentionHours: readInt(
      env,
      'OFFLINE_RETENTION_HOURS',
      DEFAULT_OFFLINE_RETENTION_HOURS,
      0
    ),
    dbCleanupHour: Math.min(
      MAX_CLEANUP_HOUR,
      readInt(env, 'DB_CLEANUP_HOUR', DEFAULT_DB_CLEANUP_HOUR, 0)
    ),
    dbCleanupInterval: readInt(env, 'DB_CLEANUP_INTERVAL_SECONDS', DEFAULT_DB_CLEANUP_INTERVAL, 60),

    routerEnabled,
    routerName: readStr(env, 'ROUTER_NAME', 'Router'),
    routerHost: readStr(env, 'ROUTER_HOST', ''),
    routerSnmpUser,
    routerSnmpAuthProto: readStr(env, 'ROUTER_SNMP_AUTH_PROTO', 'SHA'),
    routerSnmpAuthPass,
    routerSnmpPrivProto: readStr(env, 'ROUTER_SNMP_PRIV_PROTO', 'AES'),
    routerSnmpPrivPass,

    switchEnabled,
    switchName: readStr(env, 'SWITCH_NAME', 'Switch'),
    switchHost: readStr(env, 'SWITCH_HOST', ''),
    switchSnmpCommunity,
    swosHttpUser,
    swosHttpPass,

    ...tplinkSettings,

    nvrEnabled,
    nvrHost,
    nvrPollInterval: readInt(
      env,
      'NVR_POLL_INTERVAL_SECONDS',
      DEFAULT_NVR_INTERVAL,
      MIN_NVR_INTERVAL_SEC
    ),
    nvrTimeout: readInt(env, 'NVR_TIMEOUT_SECONDS', DEFAULT_NVR_TIMEOUT, 1),
    nvrIsapiUser,
    nvrIsapiPass,
    nvrIsapiVerifyTls: readBool(env, 'NVR_ISAPI_VERIFY_TLS', false),

    routerRestEnabled,
    routerRestTargets,

    ...printerSettings,

    winExporterEnabled: readBool(env, 'WIN_EXPORTER_ENABLED', true),
    winExporterPort: readInt(env, 'WIN_EXPORTER_PORT', DEFAULT_WIN_EXP_PORT, 1),
    errorLogMaxServer: readInt(env, 'ERROR_LOG_MAX_SERVER', ERROR_LOG_MAX_SERVER, 1),
    errorLogMaxClient: readInt(env, 'ERROR_LOG_MAX_CLIENT', ERROR_LOG_MAX_CLIENT, 1),
    topologyMoveLogMaxRows: readInt(
      env,
      'TOPOLOGY_MOVE_LOG_MAX_ROWS',
      TOPOLOGY_MOVE_LOG_MAX_ROWS,
      1
    ),
    securityLogMaxRows: readInt(env, 'SECURITY_LOG_MAX_ROWS', SECURITY_LOG_MAX_ROWS, 1),
    telegramLogMaxRows,
    activityRetentionDays,

    snmpDiscoveryEnabled: readBool(env, 'SNMP_DISCOVERY_ENABLED', true),
    snmpDiscoveryInterval: readInt(
      env,
      'SNMP_DISCOVERY_INTERVAL_SECONDS',
      DEFAULT_DISCOVERY_INTERVAL,
      60
    ),
    snmpDiscoveryConcurrency: readInt(env, 'SNMP_DISCOVERY_CONCURRENCY', DEFAULT_CONCURRENCY, 1),
    snmpDiscoveryTimeout: readInt(
      env,
      'SNMP_DISCOVERY_TIMEOUT_SECONDS',
      DEFAULT_DISCOVERY_TIMEOUT,
      1
    ),
    snmpDiscoveryRetries: readInt(env, 'SNMP_DISCOVERY_RETRIES', DEFAULT_SNMP_DISCOVERY_RETRIES, 0),
    snmpPollConcurrency: readInt(env, 'SNMP_POLL_CONCURRENCY', DEFAULT_CONCURRENCY, 1),
    ouiLookupEnabled: readBool(env, 'OUI_LOOKUP_ENABLED', true),
    ouiCacheTtlDays: readInt(env, 'OUI_CACHE_TTL_DAYS', DEFAULT_OUI_TTL_DAYS, 1),
    ouiSourceUrl: readStr(env, 'OUI_SOURCE_URL', DEFAULT_OUI_URL) || DEFAULT_OUI_URL,
    ouiFetchTimeout: readInt(env, 'OUI_FETCH_TIMEOUT_SECONDS', DEFAULT_OUI_TIMEOUT, 3),
    wolBroadcastAddr,
    wolCooldownSeconds: wolCooldownRaw,
    ...authSettings,
    ...telegramSettings,
    sensor: parseSensorConfig(env)
  };
}
