/**
 * Pure device-identity primitives for SNMP engine IDs and derived node ownership.
 */
import { isIP } from 'node:net';

const SNMP_ERROR_SENTINEL_RE = /no\s+such\s+(object|instance)|end\s+of\s+mib|wrong\s+type/i;
const HEX_STRING_PREFIX_RE = /^hex-string:\s*/i;
const STRICT_HEX_RE = /^[0-9A-F]+$/;
const ALL_ZERO_RE = /^0+$/;
const ENGINE_ID_MIN_HEX_LEN = 12;
const ENGINE_ID_MAX_HEX_LEN = 64;
const IPV4_FAMILY = 4;
const SEED_PREFIXES = ['router:', 'switch:'] as const;

export function extractDerivedOwnerId(nodeId: string): string | null {
  if (!nodeId.startsWith('wan:') && !nodeId.startsWith('hub:')) return null;
  const rest = nodeId.slice(4);
  for (const prefix of SEED_PREFIXES) {
    if (!rest.startsWith(prefix)) continue;
    const after = rest.slice(prefix.length);
    const nextColon = after.indexOf(':');
    if (nextColon < 0) return prefix.slice(0, -1);
    const segment = after.slice(0, nextColon);
    return isIP(segment) === IPV4_FAMILY ? `${prefix}${segment}` : prefix.slice(0, -1);
  }
  return null;
}

export function isDerivedFromDeviceId(nodeId: string, deviceId: string): boolean {
  if (nodeId === deviceId) return true;
  if (nodeId.startsWith('wan:') || nodeId.startsWith('hub:')) {
    return extractDerivedOwnerId(nodeId) === deviceId;
  }
  return (
    nodeId === `${deviceId}:arp` ||
    nodeId === `${deviceId}:fdb` ||
    nodeId.startsWith(`${deviceId}:queue:`)
  );
}

export function normalizeEngineId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || SNMP_ERROR_SENTINEL_RE.test(trimmed)) return null;
  const unquoted = trimmed.replace(/^["']|["']$/g, '').trim();
  if (!unquoted || SNMP_ERROR_SENTINEL_RE.test(unquoted)) return null;
  const hex = unquoted
    .replace(HEX_STRING_PREFIX_RE, '')
    .replaceAll(/[\s:-]+/g, '')
    .toUpperCase();
  if (
    hex.length < ENGINE_ID_MIN_HEX_LEN ||
    hex.length > ENGINE_ID_MAX_HEX_LEN ||
    hex.length % 2 !== 0 ||
    !STRICT_HEX_RE.test(hex) ||
    ALL_ZERO_RE.test(hex)
  ) {
    return null;
  }
  return hex;
}
