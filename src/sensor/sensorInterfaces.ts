/**
 * Interface enumeration, validation, direct IPv4 CIDR discovery, and kernel
 * BPF builder for `snmp-bridge-sensor` (patterns adapted from ipdiff3).
 */
import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

import { isValidIpv4Cidr, SENSOR_IFACE_RE } from '../shared/sensor.ts';

const execFileAsync = promisify(execFile);

const INTERFACE_NAME_NOT_FOUND = 'not found by tcpdump -D';
const TCPDUMP_LIST_TIMEOUT_MS = 5000;
const IPV4_BITS = 32;
const OCTET_MSB_SHIFT = 24;
const OCTET_UPPER_SHIFT = 16;
const OCTET_LOWER_SHIFT = 8;
const OCTET_MASK = 0xff;

export function maskIpv4Cidr(cidr: string): string {
  const [ip = '', prefixStr = '0'] = cidr.split('/');
  const prefix = Number(prefixStr);
  const parts = ip.split('.').map(Number);
  const ipNum =
    ((((parts[0] ?? 0) << OCTET_MSB_SHIFT) >>> 0) +
      ((parts[1] ?? 0) << OCTET_UPPER_SHIFT) +
      ((parts[2] ?? 0) << OCTET_LOWER_SHIFT) +
      (parts[3] ?? 0)) >>>
    0;
  const mask = prefix === 0 ? 0 : (~0 << (IPV4_BITS - prefix)) >>> 0;
  const net = (ipNum & mask) >>> 0;
  const a = (net >>> OCTET_MSB_SHIFT) & OCTET_MASK;
  const b = (net >>> OCTET_UPPER_SHIFT) & OCTET_MASK;
  const c = (net >>> OCTET_LOWER_SHIFT) & OCTET_MASK;
  const d = net & OCTET_MASK;
  return `${String(a)}.${String(b)}.${String(c)}.${String(d)}/${String(prefix)}`;
}

export const SENSOR_PROTOCOLS = ['arp', 'dhcp', 'mdns', 'llmnr', 'netbios', 'ssdp'] as const;
export type SensorProtocol = (typeof SENSOR_PROTOCOLS)[number];

const PROTOCOL_BPF_CLAUSES: Readonly<Record<SensorProtocol, string>> = {
  arp: 'arp',
  dhcp: 'port 67 or port 68',
  mdns: 'port 5353',
  llmnr: 'port 5355',
  netbios: 'port 137',
  ssdp: 'port 1900'
};

const BENIGN_TCPDUMP_STDERR_TOKENS = [
  'listening on',
  'packet',
  'captured',
  'received by filter',
  'dropped by kernel'
] as const;

export function parseTcpdumpInterfacesOutput(stdout: string): string[] {
  const result: string[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*\d+\.([^\s]+)/.exec(line);
    const name = match?.[1]?.trim();
    if (name) {
      result.push(name);
    }
  }
  return result;
}

export function verifyNetworkInterfaceExists(iface: string, available: readonly string[]): string {
  const trimmed = iface.trim();
  if (trimmed === 'any') {
    throw new Error('Pseudo-interface "any" is not allowed in SENSOR_INTERFACES');
  }
  if (!SENSOR_IFACE_RE.test(trimmed)) {
    throw new Error(`Invalid network interface name: "${trimmed}"`);
  }
  if (!available.includes(trimmed)) {
    throw new Error(
      `Network interface "${trimmed}" ${INTERFACE_NAME_NOT_FOUND} (available: ${available.join(', ')})`
    );
  }
  return trimmed;
}

export async function listTcpdumpInterfaces(): Promise<string[]> {
  const { stdout } = await execFileAsync('tcpdump', ['-D'], { timeout: TCPDUMP_LIST_TIMEOUT_MS });
  return parseTcpdumpInterfacesOutput(stdout);
}

export function getInterfaceDirectIpv4Cidrs(iface: string): string[] {
  const all = networkInterfaces();
  const entries = all[iface];
  if (!entries) {
    return [];
  }
  const cidrs: string[] = [];
  for (const entry of entries) {
    if (entry.family === 'IPv4' && !entry.internal && entry.cidr && isValidIpv4Cidr(entry.cidr)) {
      cidrs.push(maskIpv4Cidr(entry.cidr));
    }
  }
  return cidrs;
}

export function isBenignTcpdumpStderr(line: string): boolean {
  const lower = line.toLowerCase();
  return BENIGN_TCPDUMP_STDERR_TOKENS.some((tok) => lower.includes(tok));
}

export function buildBpfExpression(
  protocols: readonly SensorProtocol[],
  excludeCidrs: readonly string[],
  extraBpf: string
): string {
  if (protocols.length === 0) {
    throw new Error('SENSOR_PROTOCOLS must contain at least one protocol');
  }
  const protoClause = protocols.map((p) => String(PROTOCOL_BPF_CLAUSES[p])).join(' or ');
  let expr = `(${protoClause})`;
  for (const cidr of excludeCidrs) {
    if (!isValidIpv4Cidr(cidr)) {
      throw new Error(`Invalid CIDR in SENSOR_EXCLUDE_CIDRS: "${String(cidr)}"`);
    }
    expr += ` and not net ${cidr}`;
  }
  const extra = extraBpf.trim();
  if (extra.length > 0) {
    expr += ` and (${extra})`;
  }
  return expr;
}
