/**
 * Printer SNMP credential/target parser, canonical IP normalizer, and fail-loud validator.
 * Never interpolates secret values or JSON.parse error slices into thrown messages.
 */
import { isIP } from 'node:net';

import { hasControlChar } from '../shared/normalize.ts';
import type { PrinterSnmpVersion } from '../shared/types.ts';

export type PrinterAuthProto = 'MD5' | 'SHA' | 'SHA-224' | 'SHA-256' | 'SHA-384' | 'SHA-512';
export type PrinterPrivProto = 'DES' | 'AES' | 'AES-128' | 'AES-192' | 'AES-256';

export type PrinterSnmpCredential =
  | {
      readonly version: '3';
      readonly user: string;
      readonly authProto: PrinterAuthProto;
      readonly authPass: string;
      readonly privProto: PrinterPrivProto;
      readonly privPass: string;
      readonly port: number;
    }
  | {
      readonly version: '2c' | '1';
      readonly community: string;
      readonly port: number;
    };

export interface PrinterSnmpTarget {
  readonly host: string;
  readonly credential: PrinterSnmpCredential;
}

const DEFAULT_SNMP_PORT = 161;
const MIN_PORT = 1;
const MAX_PORT = 65535;
const IPV4_FAMILY = 4;
const IPV6_FAMILY = 6;
const HEX_KEY_PREFIX_RE = /^0x/i;
const IPV4_MAPPED_PREFIX = '::ffff:';

const VALID_VERSIONS: ReadonlySet<string> = new Set<PrinterSnmpVersion>(['3', '2c', '1']);
export const VALID_AUTH_PROTOS: ReadonlySet<string> = new Set<PrinterAuthProto>([
  'MD5',
  'SHA',
  'SHA-224',
  'SHA-256',
  'SHA-384',
  'SHA-512'
]);
export const VALID_PRIV_PROTOS: ReadonlySet<string> = new Set<PrinterPrivProto>([
  'DES',
  'AES',
  'AES-128',
  'AES-192',
  'AES-256'
]);
const V3_KEYS: ReadonlySet<string> = new Set([
  'version',
  'user',
  'authProto',
  'authPass',
  'privProto',
  'privPass',
  'port'
]);
const V12_KEYS: ReadonlySet<string> = new Set(['version', 'community', 'port']);

export function normalizePrinterIp(raw: string, label: string): string {
  let addr = raw.trim();
  if (!addr || hasControlChar(addr) || /\s/.test(addr) || addr.startsWith('-')) {
    throw new Error(`Invalid literal IP in ${label}`);
  }
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1);
  }
  addr = addr.toLowerCase();
  if (addr.startsWith(IPV4_MAPPED_PREFIX)) {
    const tail = addr.slice(IPV4_MAPPED_PREFIX.length);
    if (isIP(tail) === 4) return tail;
  }
  const fam = isIP(addr);
  if (fam === IPV4_FAMILY) return addr;
  if (fam === IPV6_FAMILY) {
    if (addr.includes('%')) {
      throw new Error(`IPv6 zone IDs are not supported in ${label}`);
    }
    const host = new URL(`http://[${addr}]`).hostname;
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  }
  throw new Error(`Invalid literal IP in ${label}`);
}

export function assertSafeSnmpConfValue(value: string, label: string): string {
  if (
    !value ||
    hasControlChar(value) ||
    /\s/.test(value) ||
    /["'\\#]/.test(value) ||
    HEX_KEY_PREFIX_RE.test(value)
  ) {
    throw new Error(
      `Invalid characters in ${label} (must be non-empty without whitespace, quotes, backslash, '#', control chars, or 0x prefix)`
    );
  }
  return value;
}

function parsePort(raw: unknown, label: string): number {
  if (raw === undefined) return DEFAULT_SNMP_PORT;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_PORT || raw > MAX_PORT) {
    throw new Error(`Invalid port in ${label} (expected integer ${MIN_PORT}..${MAX_PORT})`);
  }
  return raw;
}

function validateAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown key '${key}' in ${label}`);
    }
  }
}

function parseCredentialEntry(raw: unknown, label: string): PrinterSnmpCredential {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const version = obj.version;
  if (typeof version !== 'string' || !VALID_VERSIONS.has(version)) {
    throw new Error(`Invalid SNMP version in ${label} (expected '3', '2c', or '1')`);
  }
  const port = parsePort(obj.port, label);

  if (version === '3') {
    validateAllowedKeys(obj, V3_KEYS, label);
    if (typeof obj.user !== 'string') throw new Error(`Missing user in ${label}`);
    if (typeof obj.authPass !== 'string') throw new Error(`Missing authPass in ${label}`);
    if (typeof obj.privPass !== 'string') throw new Error(`Missing privPass in ${label}`);
    const authProtoRaw = obj.authProto === undefined ? 'SHA-256' : obj.authProto;
    const privProtoRaw = obj.privProto === undefined ? 'AES-128' : obj.privProto;
    if (typeof authProtoRaw !== 'string' || !VALID_AUTH_PROTOS.has(authProtoRaw)) {
      throw new Error(`Invalid authProto in ${label}`);
    }
    if (typeof privProtoRaw !== 'string' || !VALID_PRIV_PROTOS.has(privProtoRaw)) {
      throw new Error(`Invalid privProto in ${label}`);
    }
    return {
      version: '3',
      user: assertSafeSnmpConfValue(obj.user, `${label}.user`),
      authProto: authProtoRaw as PrinterAuthProto,
      authPass: assertSafeSnmpConfValue(obj.authPass, `${label}.authPass`),
      privProto: privProtoRaw as PrinterPrivProto,
      privPass: assertSafeSnmpConfValue(obj.privPass, `${label}.privPass`),
      port
    };
  }

  validateAllowedKeys(obj, V12_KEYS, label);
  if (typeof obj.community !== 'string') throw new Error(`Missing community in ${label}`);
  return {
    version: version as '2c' | '1',
    community: assertSafeSnmpConfValue(obj.community, `${label}.community`),
    port
  };
}

function parseSnmpCredentialMap(
  raw: string,
  envVarName: string,
  allowV1 = true
): Map<string, PrinterSnmpCredential> {
  const trimmed = raw.trim();
  if (!trimmed) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`Invalid ${envVarName} JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${envVarName} must be a JSON object keyed by literal IP`);
  }
  const out = new Map<string, PrinterSnmpCredential>();
  for (const [rawHost, rawCred] of Object.entries(parsed)) {
    const host = normalizePrinterIp(rawHost, envVarName);
    if (out.has(host)) {
      throw new Error(`Duplicate normalized IP in ${envVarName}: ${host}`);
    }
    const cred = parseCredentialEntry(rawCred, `${envVarName}[${host}]`);
    if (!allowV1 && cred.version === '1') {
      throw new Error(`SNMPv1 is not supported in ${envVarName}[${host}]`);
    }
    out.set(host, cred);
  }
  return out;
}

export function parsePrinterCredentials(raw: string): PrinterSnmpTarget[] {
  const map = parseSnmpCredentialMap(raw, 'PRINTER_SNMP_CREDENTIALS', true);
  return [...map.entries()].map(([host, credential]) => ({ host, credential }));
}

export function parsePrinterHosts(rawHosts: string): string[] {
  const trimmed = rawHosts.trim();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of trimmed.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const ip = normalizePrinterIp(item, 'PRINTER_HOSTS');
    if (!seen.has(ip)) {
      seen.add(ip);
      out.push(ip);
    }
  }
  return out;
}

export function parsePrinterAuthProto(raw: unknown): PrinterAuthProto {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  switch (upper) {
    case 'MD5':
    case 'SHA':
    case 'SHA-224':
    case 'SHA-256':
    case 'SHA-384':
    case 'SHA-512':
      return upper;
    default:
      return 'SHA';
  }
}

export function parsePrinterPrivProto(raw: unknown): PrinterPrivProto {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  switch (upper) {
    case 'DES':
    case 'AES':
    case 'AES-128':
    case 'AES-192':
    case 'AES-256':
      return upper;
    default:
      return 'AES';
  }
}

export function resolvePrinterCredential(
  targetsByHost: ReadonlyMap<string, PrinterSnmpCredential>,
  defaultCommunity: string,
  host: string
): PrinterSnmpCredential | null {
  const norm = normalizePrinterIp(host, 'printer target');
  const explicit = targetsByHost.get(norm);
  // Strict no-downgrade invariant: never fall back to PRINTER_SNMP_COMMUNITY when an explicit entry exists.
  if (explicit) return explicit;
  if (!defaultCommunity) return null;
  return {
    version: '2c',
    community: defaultCommunity,
    port: DEFAULT_SNMP_PORT
  };
}
