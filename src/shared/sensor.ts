/**
 * Shared domain types and strict runtime validators for the passive multi-network
 * sensor sidecar (`snmp-bridge-sensor`). Environment-agnostic (zero Node built-ins).
 */
import { hasControlChar } from './normalize.ts';

const SENSOR_EVENT_KINDS = [
  'arp_seen',
  'dhcp_fingerprint',
  'rogue_dhcp',
  'discovery_name'
] as const;

export type SensorEventKind = (typeof SENSOR_EVENT_KINDS)[number];

const DISCOVERY_PROTOS = ['mdns', 'llmnr', 'netbios', 'ssdp'] as const;
export type DiscoveryProto = (typeof DISCOVERY_PROTOS)[number];

export const MAX_BATCH_EVENTS = 500;
export const MAX_SENSOR_BODY_BYTES = 131_072;
export const MAX_SENSOR_STRING_LEN = 128;
export const MAX_OPTION55_LEN = 64;
const MAX_OPTION55_BYTE = 255;
const MAX_SENSOR_IFACES = 32;
export const SENSOR_STALE_SEC = 90;

export const SENSOR_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const SENSOR_IFACE_RE = /^[a-zA-Z0-9._:-]{1,32}$/;
const SENSOR_MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const IPV4_CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}\/(\d|[12]\d|3[0-2])$/;

export interface SensorIfaceInfo {
  readonly iface: string;
  readonly subnet: string | null;
}

export interface ArpSeenEvent {
  readonly kind: 'arp_seen';
  readonly ts: number;
  readonly iface: string;
  readonly subnet: string | null;
  readonly ip: string;
  readonly mac: string;
  readonly is_garp: boolean;
}

export interface DhcpFingerprintEvent {
  readonly kind: 'dhcp_fingerprint';
  readonly ts: number;
  readonly iface: string;
  readonly subnet: string | null;
  readonly mac: string;
  readonly hostname: string | null;
  readonly option55: readonly number[];
  readonly option60: string | null;
}

export interface RogueDhcpEvent {
  readonly kind: 'rogue_dhcp';
  readonly ts: number;
  readonly iface: string;
  readonly subnet: string | null;
  readonly server_ip: string;
  readonly server_mac: string;
  readonly offered_ip: string | null;
}

export interface DiscoveryNameEvent {
  readonly kind: 'discovery_name';
  readonly ts: number;
  readonly iface: string;
  readonly subnet: string | null;
  readonly mac: string;
  readonly ip: string | null;
  readonly proto: DiscoveryProto;
  readonly name: string;
  readonly service: string | null;
}

export type SensorEvent = ArpSeenEvent | DhcpFingerprintEvent | RogueDhcpEvent | DiscoveryNameEvent;

export interface SensorBatchPayload {
  readonly sensor_id: string;
  readonly sent_at: number;
  readonly ifaces: readonly SensorIfaceInfo[];
  readonly events: readonly SensorEvent[];
}

export interface SensorHeartbeatInfo {
  readonly sensor_id: string;
  readonly last_seen_ts: number;
  readonly ifaces: readonly SensorIfaceInfo[];
  readonly events_accepted_total: number;
  readonly stale: boolean;
}

export interface PassiveNodeEnrichment {
  readonly mac: string;
  readonly ip: string | null;
  readonly iface: string;
  readonly subnet: string | null;
  readonly sensor_id: string;
  readonly last_seen_ts: number;
  readonly passive_names: readonly string[];
  readonly dhcp_fingerprint: {
    readonly option55: readonly number[];
    readonly option60: string | null;
  } | null;
}

export type ValidationResult<T> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'error'; readonly error: string };

function ok<T>(value: T): ValidationResult<T> {
  return { status: 'ok', value };
}

function fail<T>(error: string): ValidationResult<T> {
  return { status: 'error', error };
}

const DISCOVERY_PROTO_SET = new Set<string>(DISCOVERY_PROTOS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const IPV4_MAX_OCTET = 255;
const IPV4_BITS = 32;
const OCTET_MSB_SHIFT = 24;
const OCTET_UPPER_SHIFT = 16;
const OCTET_LOWER_SHIFT = 8;

export function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    ((((parts[0] ?? 0) << OCTET_MSB_SHIFT) >>> 0) +
      ((parts[1] ?? 0) << OCTET_UPPER_SHIFT) +
      ((parts[2] ?? 0) << OCTET_LOWER_SHIFT) +
      (parts[3] ?? 0)) >>>
    0
  );
}

export function ipv4MatchesCidr(ip: string, cidr: string): boolean {
  if (!isValidIpv4(ip) || !isValidIpv4Cidr(cidr)) return false;
  const [base = '', prefixStr = '0'] = cidr.split('/');
  const prefix = Number(prefixStr);
  const mask = prefix === 0 ? 0 : (~0 << (IPV4_BITS - prefix)) >>> 0;
  return (ipv4ToUint32(ip) & mask) >>> 0 === (ipv4ToUint32(base) & mask) >>> 0;
}

function isValidIpv4(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (n > IPV4_MAX_OCTET || (part.length > 1 && part.startsWith('0'))) return false;
  }
  return true;
}

export function isValidIpv4Cidr(value: unknown): value is string {
  if (typeof value !== 'string' || !IPV4_CIDR_RE.test(value)) {
    return false;
  }
  const ip = value.split('/')[0] ?? '';
  return isValidIpv4(ip);
}

function isValidSensorIface(value: unknown): value is string {
  return typeof value === 'string' && value !== 'any' && SENSOR_IFACE_RE.test(value);
}

function normalizeSensorMac(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toUpperCase().replaceAll('-', ':');
  return SENSOR_MAC_RE.test(normalized) ? normalized : null;
}

function normalizeBoundedString(
  value: unknown,
  allowNull: boolean
): ValidationResult<string | null> {
  if (value === null || value === undefined) {
    return allowNull ? ok(null) : fail('Missing required string');
  }
  if (typeof value !== 'string') {
    return fail('Expected string');
  }
  if (hasControlChar(value)) {
    return fail('Control characters are not allowed');
  }
  const trimmed = value.trim().slice(0, MAX_SENSOR_STRING_LEN);
  if (!allowNull && trimmed.length === 0) {
    return fail('String must not be empty');
  }
  return ok(trimmed.length === 0 ? null : trimmed);
}

function parseFiniteTs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

function parseSubnet(value: unknown): ValidationResult<string | null> {
  if (value === null || value === undefined) {
    return ok(null);
  }
  if (!isValidIpv4Cidr(value)) {
    return fail('Invalid IPv4 CIDR subnet');
  }
  return ok(value);
}

function validateEventBase(
  raw: Record<string, unknown>
): ValidationResult<{ ts: number; iface: string; subnet: string | null }> {
  const ts = parseFiniteTs(raw.ts);
  if (ts === null) {
    return fail('Invalid event ts');
  }
  if (!isValidSensorIface(raw.iface)) {
    return fail('Invalid event iface');
  }
  const subnet = parseSubnet(raw.subnet);
  if (subnet.status !== 'ok') {
    return subnet;
  }
  return ok({ ts, iface: raw.iface, subnet: subnet.value });
}

function validateOption55(raw: unknown): ValidationResult<number[]> {
  if (!Array.isArray(raw) || raw.length > MAX_OPTION55_LEN) {
    return fail('Invalid option55 array');
  }
  const out: number[] = [];
  for (const item of raw) {
    if (
      typeof item !== 'number' ||
      !Number.isInteger(item) ||
      item < 0 ||
      item > MAX_OPTION55_BYTE
    ) {
      return fail('Invalid option55 byte');
    }
    out.push(item);
  }
  return ok(out);
}

function validateSensorEvent(raw: unknown): ValidationResult<SensorEvent> {
  if (!isPlainRecord(raw)) {
    return fail('Event must be an object');
  }
  const base = validateEventBase(raw);
  if (base.status !== 'ok') {
    return base;
  }
  const kind = raw.kind;
  if (kind === 'arp_seen') {
    const mac = normalizeSensorMac(raw.mac);
    if (!isValidIpv4(raw.ip) || mac === null || typeof raw.is_garp !== 'boolean') {
      return fail('Invalid arp_seen event');
    }
    return ok({ kind, ...base.value, ip: raw.ip, mac, is_garp: raw.is_garp });
  }
  if (kind === 'dhcp_fingerprint') {
    const mac = normalizeSensorMac(raw.mac);
    const hostname = normalizeBoundedString(raw.hostname, true);
    const option60 = normalizeBoundedString(raw.option60, true);
    const option55 = validateOption55(raw.option55);
    if (
      mac === null ||
      hostname.status !== 'ok' ||
      option60.status !== 'ok' ||
      option55.status !== 'ok'
    ) {
      return fail('Invalid dhcp_fingerprint event');
    }
    return ok({
      kind,
      ...base.value,
      mac,
      hostname: hostname.value,
      option55: option55.value,
      option60: option60.value
    });
  }
  if (kind === 'rogue_dhcp') {
    const serverMac = normalizeSensorMac(raw.server_mac);
    const offeredIp =
      raw.offered_ip === null || raw.offered_ip === undefined ? null : raw.offered_ip;
    if (
      !isValidIpv4(raw.server_ip) ||
      serverMac === null ||
      (offeredIp !== null && !isValidIpv4(offeredIp))
    ) {
      return fail('Invalid rogue_dhcp event');
    }
    return ok({
      kind,
      ...base.value,
      server_ip: raw.server_ip,
      server_mac: serverMac,
      offered_ip: offeredIp
    });
  }
  if (kind === 'discovery_name') {
    const mac = normalizeSensorMac(raw.mac);
    const ip = raw.ip === null || raw.ip === undefined ? null : raw.ip;
    const name = normalizeBoundedString(raw.name, false);
    const service = normalizeBoundedString(raw.service, true);
    if (
      mac === null ||
      (ip !== null && !isValidIpv4(ip)) ||
      typeof raw.proto !== 'string' ||
      !DISCOVERY_PROTO_SET.has(raw.proto) ||
      name.status !== 'ok' ||
      name.value === null ||
      service.status !== 'ok'
    ) {
      return fail('Invalid discovery_name event');
    }
    return ok({
      kind,
      ...base.value,
      mac,
      ip,
      proto: raw.proto as DiscoveryProto,
      name: name.value,
      service: service.value
    });
  }
  return fail('Unknown sensor event kind');
}

export function validateSensorBatch(raw: unknown): ValidationResult<SensorBatchPayload> {
  if (!isPlainRecord(raw)) {
    return fail('Payload must be an object');
  }
  if (typeof raw.sensor_id !== 'string' || !SENSOR_ID_RE.test(raw.sensor_id)) {
    return fail('Invalid sensor_id');
  }
  const sentAt = parseFiniteTs(raw.sent_at);
  if (sentAt === null) {
    return fail('Invalid sent_at');
  }
  if (!Array.isArray(raw.ifaces) || raw.ifaces.length > MAX_SENSOR_IFACES) {
    return fail('Invalid ifaces array');
  }
  const ifaces: SensorIfaceInfo[] = [];
  for (const item of raw.ifaces) {
    if (!isPlainRecord(item) || !isValidSensorIface(item.iface)) {
      return fail('Invalid iface entry');
    }
    const subnet = parseSubnet(item.subnet);
    if (subnet.status !== 'ok') {
      return subnet;
    }
    ifaces.push({ iface: item.iface, subnet: subnet.value });
  }
  if (!Array.isArray(raw.events) || raw.events.length > MAX_BATCH_EVENTS) {
    return fail('Invalid events array');
  }
  const events: SensorEvent[] = [];
  for (const item of raw.events) {
    const validated = validateSensorEvent(item);
    if (validated.status !== 'ok') {
      return validated;
    }
    events.push(validated.value);
  }
  return ok({ sensor_id: raw.sensor_id, sent_at: sentAt, ifaces, events });
}
