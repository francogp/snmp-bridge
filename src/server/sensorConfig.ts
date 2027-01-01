/**
 * Environment configuration parser for the passive multi-network sensor sidecar.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import { ipv4ToUint32, isValidIpv4Cidr, SENSOR_ID_RE } from '../shared/sensor.ts';

const DEFAULT_SENSOR_HOST_TTL_SEC = 86_400;
const DEFAULT_SENSOR_MAX_HOSTS = 2048;
const MIN_SENSOR_TOKEN_LEN = 16;
const MIN_HOST_TTL_SEC = 60;
const MAX_HOST_TTL_SEC = 604_800;
const MAX_HOSTS_CAP = 65_536;
const IPV4_BITS = 32;

export interface AllowedDhcpRule {
  readonly cidr: string;
  readonly network: number;
  readonly mask: number;
  readonly serverIps: ReadonlySet<string>;
}

export interface SensorConfig {
  readonly enabled: boolean;
  readonly tokenHashes: ReadonlyMap<string, Buffer>;
  readonly allowedDhcpServers: readonly AllowedDhcpRule[];
  readonly hostTtlSec: number;
  readonly maxHosts: number;
}

export function hashSensorToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function parseIpv4CidrRule(cidr: string): { network: number; mask: number } {
  if (!isValidIpv4Cidr(cidr)) {
    throw new Error(`Invalid IPv4 CIDR in ALLOWED_DHCP_SERVERS: "${String(cidr)}"`);
  }
  const [ip = '', prefixStr = '0'] = cidr.split('/');
  const prefix = Number(prefixStr);
  const mask = prefix === 0 ? 0 : (~0 << (IPV4_BITS - prefix)) >>> 0;
  const network = (ipv4ToUint32(ip) & mask) >>> 0;
  return { network, mask };
}

export function ipv4MatchesRule(ip: string, rule: AllowedDhcpRule): boolean {
  if (isIP(ip) !== 4) {
    return false;
  }
  return (ipv4ToUint32(ip) & rule.mask) >>> 0 === rule.network;
}

function parsePositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[key]?.trim();
  if (!raw) {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${key} must be an integer between ${String(min)} and ${String(max)}`);
  }
  return num;
}

function parseSensorTokenMap(rawTokens: string): Map<string, Buffer> {
  const tokenHashes = new Map<string, Buffer>();
  for (const pair of rawTokens.split(',')) {
    const entry = pair.trim();
    if (entry.length === 0) continue;
    const sepIdx = entry.indexOf(':');
    if (sepIdx <= 0) {
      throw new Error('SENSOR_TOKENS entries must use "<sensor_id>:<token>" format');
    }
    const sensorId = entry.slice(0, sepIdx).trim();
    const token = entry.slice(sepIdx + 1).trim();
    if (!SENSOR_ID_RE.test(sensorId)) {
      throw new Error(`Invalid sensor_id in SENSOR_TOKENS: "${sensorId}"`);
    }
    if (token.length < MIN_SENSOR_TOKEN_LEN) {
      throw new Error(
        `Token for sensor "${sensorId}" must be at least ${String(MIN_SENSOR_TOKEN_LEN)} characters`
      );
    }
    if (tokenHashes.has(sensorId)) {
      throw new Error(`Duplicate sensor_id in SENSOR_TOKENS: "${sensorId}"`);
    }
    tokenHashes.set(sensorId, hashSensorToken(token));
  }
  return tokenHashes;
}

function parseAllowedDhcpList(rawDhcp: string): AllowedDhcpRule[] {
  const allowedDhcpServers: AllowedDhcpRule[] = [];
  for (const pair of rawDhcp.split(',')) {
    const entry = pair.trim();
    if (entry.length === 0) continue;
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error('ALLOWED_DHCP_SERVERS entries must use "<cidr>=<ip1>|<ip2>" format');
    }
    const cidr = entry.slice(0, eqIdx).trim();
    const ipsRaw = entry.slice(eqIdx + 1).trim();
    const { network, mask } = parseIpv4CidrRule(cidr);
    const serverIps = new Set<string>();
    for (const ipRaw of ipsRaw.split('|')) {
      const ip = ipRaw.trim();
      if (isIP(ip) !== 4) {
        throw new Error(`Invalid IPv4 in ALLOWED_DHCP_SERVERS for ${cidr}: "${ip}"`);
      }
      serverIps.add(ip);
    }
    if (serverIps.size === 0) {
      throw new Error(`ALLOWED_DHCP_SERVERS entry for ${cidr} has no server IPs`);
    }
    allowedDhcpServers.push({ cidr, network, mask, serverIps });
  }
  return allowedDhcpServers;
}

export function parseSensorConfig(env: NodeJS.ProcessEnv): SensorConfig {
  const tokenHashes = parseSensorTokenMap(env.SENSOR_TOKENS?.trim() ?? '');
  const allowedDhcpServers = parseAllowedDhcpList(env.ALLOWED_DHCP_SERVERS?.trim() ?? '');
  return {
    enabled: tokenHashes.size > 0,
    tokenHashes,
    allowedDhcpServers,
    hostTtlSec: parsePositiveInt(
      env,
      'SENSOR_HOST_TTL_SEC',
      DEFAULT_SENSOR_HOST_TTL_SEC,
      MIN_HOST_TTL_SEC,
      MAX_HOST_TTL_SEC
    ),
    maxHosts: parsePositiveInt(env, 'SENSOR_MAX_HOSTS', DEFAULT_SENSOR_MAX_HOSTS, 1, MAX_HOSTS_CAP)
  };
}
