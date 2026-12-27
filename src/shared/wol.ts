/**
 * Pure Wake-on-LAN (WoL) helpers shared between backend and UI.
 */
import { isEligiblePhysicalMac } from './deviceIdentity.ts';
import { normalizeMac } from './mac.ts';
import type { TopologyNode } from './types.ts';

const MAGIC_HEADER_LEN = 6;
const MAC_BYTES_LEN = 6;
const MAC_REPEATS = 16;
const MAGIC_PACKET_LEN = MAGIC_HEADER_LEN + MAC_BYTES_LEN * MAC_REPEATS;
const MAGIC_SYNC_BYTE = 0xff;
const HEX_RADIX = 16;
const IPV4_MAX_PREFIX = 32;
const MIN_BROADCAST_PREFIX_LIMIT = 31;
const IPV4_OCTET_COUNT = 4;
const SHIFT_FIRST = 24;
const SHIFT_SECOND = 16;
const SHIFT_THIRD = 8;
const OCTET_MASK = 0xff;
const WOL_STANDBY_MAX_SPEED_MBPS = 100;

/** Shared wake/fast-probe timeout covering slow NAS and hypervisor boots (4 min). */
export const WOL_WAKE_TIMEOUT_MS = 240_000;

const MANAGED_INFRA_ID_PREFIXES = [
  'router',
  'switch',
  'nvr:',
  'ap:',
  'wan:',
  'hub:',
  'cam:'
] as const;

export function isManagedInfraId(nodeId: string): boolean {
  return MANAGED_INFRA_ID_PREFIXES.some((p) => nodeId === p || nodeId.startsWith(p));
}

export function isNodeWolOnline(node: Pick<TopologyNode, 'status' | 'source'>): boolean {
  return (
    node.status === 'up' &&
    node.source !== 'offline_retained' &&
    node.source !== 'critical_retained'
  );
}

export function buildMagicPacket(mac: string): Uint8Array {
  const norm = normalizeMac(mac);
  if (!norm || !isEligiblePhysicalMac(norm)) {
    throw new Error(`Invalid WoL MAC address: ${String(mac)}`);
  }
  const macBytes = norm.split(':').map((part) => Number.parseInt(part, HEX_RADIX));
  const packet = new Uint8Array(MAGIC_PACKET_LEN);
  packet.fill(MAGIC_SYNC_BYTE, 0, MAGIC_HEADER_LEN);
  for (let rep = 0; rep < MAC_REPEATS; rep += 1) {
    const offset = MAGIC_HEADER_LEN + rep * MAC_BYTES_LEN;
    packet.set(macBytes, offset);
  }
  return packet;
}

export function computeDirectedBroadcast(cidr: string): string | null {
  const trimmed = cidr.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0) return null;
  const ipStr = trimmed.slice(0, slashIdx).trim();
  const prefixRaw = trimmed.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixRaw)) return null;
  const prefix = Number.parseInt(prefixRaw, 10);
  if (prefix < 0 || prefix >= MIN_BROADCAST_PREFIX_LIMIT) return null;
  const parts = ipStr.split('.');
  if (parts.length !== IPV4_OCTET_COUNT) return null;
  let ipInt = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const oct = Number.parseInt(part, 10);
    if (oct < 0 || oct > OCTET_MASK) return null;
    ipInt = ((ipInt << SHIFT_THIRD) | oct) >>> 0;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (IPV4_MAX_PREFIX - prefix)) >>> 0;
  const broadcast = (ipInt | (~mask >>> 0)) >>> 0;
  return [
    (broadcast >>> SHIFT_FIRST) & OCTET_MASK,
    (broadcast >>> SHIFT_SECOND) & OCTET_MASK,
    (broadcast >>> SHIFT_THIRD) & OCTET_MASK,
    broadcast & OCTET_MASK
  ].join('.');
}

export function isWolStandbyPort(
  portStatus: string,
  portSpeedMbps: number | null,
  fdbMacCount: number
): boolean {
  return (
    portStatus === 'up' &&
    portSpeedMbps !== null &&
    portSpeedMbps > 0 &&
    portSpeedMbps <= WOL_STANDBY_MAX_SPEED_MBPS &&
    fdbMacCount === 0
  );
}
