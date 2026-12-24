/**
 * Deterministic horizontal sibling ordering by physical port, Wi-Fi band, MAC, IP, and ID.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';

const PORT_FAMILY_RANK = {
  ether: 0,
  sfp: 1,
  qsfp: 2,
  wlan: 3,
  other: 4,
  none: 9
} as const;
type PortFamilyRank = (typeof PORT_FAMILY_RANK)[keyof typeof PORT_FAMILY_RANK];

interface PortSortKey {
  readonly family: PortFamilyRank;
  readonly num: number;
  readonly raw: string;
}

const BAND_RANK = new Map<string, number>([
  ['2.4g', 0],
  ['5g', 1],
  ['6g', 2]
]);
const UNKNOWN_BAND_RANK = 9;
const IPV4_OCTET_COUNT = 4;
const IPV4_BASE = 256;
const IPV4_OCTET_RE = /^\d{1,3}$/;

const PORT_TOKEN_RE =
  /^(ether|eth|gi|fa|te|sfp-sfpplus|sfp\+|sfp28|sfp|qsfp\+|qsfp28|qsfp|wlan|wifi)[\s-]*(\d+)/i;

function classifyPortFamily(prefix: string): PortFamilyRank {
  const lower = prefix.toLowerCase();
  if (lower === 'ether' || lower === 'eth' || lower === 'gi' || lower === 'fa' || lower === 'te') {
    return PORT_FAMILY_RANK.ether;
  }
  if (lower === 'sfp' || lower === 'sfp+' || lower === 'sfp-sfpplus' || lower === 'sfp28') {
    return PORT_FAMILY_RANK.sfp;
  }
  if (lower === 'qsfp' || lower === 'qsfp+' || lower === 'qsfp28') {
    return PORT_FAMILY_RANK.qsfp;
  }
  if (lower === 'wlan' || lower === 'wifi') {
    return PORT_FAMILY_RANK.wlan;
  }
  return PORT_FAMILY_RANK.other;
}

function parsePortSortKey(link: TopologyLink | undefined): PortSortKey {
  const rawLabel = link?.label?.trim() ?? '';
  if (rawLabel) {
    const m = PORT_TOKEN_RE.exec(rawLabel);
    if (m?.[1] && m[2]) {
      return {
        family: classifyPortFamily(m[1]),
        num: Number.parseInt(m[2], 10),
        raw: rawLabel
      };
    }
    return { family: PORT_FAMILY_RANK.other, num: Number.MAX_SAFE_INTEGER, raw: rawLabel };
  }
  const bandKey = link?.band?.trim().toLowerCase() ?? '';
  if (bandKey) {
    return {
      family: PORT_FAMILY_RANK.wlan,
      num: BAND_RANK.get(bandKey) ?? UNKNOWN_BAND_RANK,
      raw: bandKey
    };
  }
  return { family: PORT_FAMILY_RANK.none, num: Number.MAX_SAFE_INTEGER, raw: '' };
}

function ipSortValue(ip: string | null | undefined): number {
  if (!ip) return Number.MAX_SAFE_INTEGER;
  const parts = ip.trim().split('.');
  if (parts.length !== IPV4_OCTET_COUNT) return Number.MAX_SAFE_INTEGER;
  let value = 0;
  for (const p of parts) {
    if (!IPV4_OCTET_RE.test(p)) return Number.MAX_SAFE_INTEGER;
    const n = Number.parseInt(p, 10);
    if (n < 0 || n >= IPV4_BASE) return Number.MAX_SAFE_INTEGER;
    value = value * IPV4_BASE + n;
  }
  return value;
}

export function compareStableNodeIdentity(a: TopologyNode, b: TopologyNode): number {
  const macA = normalizeMac(a.mac ?? null) ?? '';
  const macB = normalizeMac(b.mac ?? null) ?? '';
  if (macA !== macB) {
    if (!macA) return 1;
    if (!macB) return -1;
    return macA.localeCompare(macB);
  }
  const ipDiff = ipSortValue(a.ip) - ipSortValue(b.ip);
  if (ipDiff !== 0) return ipDiff;
  return a.id.localeCompare(b.id);
}

export function compareTopologySiblings(
  a: TopologyNode,
  b: TopologyNode,
  linkByTarget: ReadonlyMap<string, TopologyLink>
): number {
  const keyA = parsePortSortKey(linkByTarget.get(a.id));
  const keyB = parsePortSortKey(linkByTarget.get(b.id));
  if (keyA.family !== keyB.family) return keyA.family - keyB.family;
  if (keyA.num !== keyB.num) return keyA.num - keyB.num;
  if (keyA.raw !== keyB.raw) {
    return keyA.raw.localeCompare(keyB.raw, undefined, { numeric: true });
  }
  return compareStableNodeIdentity(a, b);
}

export function compareRootNodes(a: TopologyNode, b: TopologyNode): number {
  if (a.type === 'router' && b.type !== 'router') return -1;
  if (b.type === 'router' && a.type !== 'router') return 1;
  return compareStableNodeIdentity(a, b);
}

/**
 * Classifies unconfirmed ARP-cache and offline/stale hosts so confirmed online devices
 * always render first and inactive hosts group into the collapsible ARP section.
 * Critical nodes always stay in the primary visible group.
 */
export function isInactiveOrArpHost(node: TopologyNode): boolean {
  if (node.alert_mode === 'critical' || node.is_intruder) return false;
  if (
    node.source === 'arp' ||
    node.source === 'arp_fallback' ||
    node.source === 'offline_retained' ||
    node.source === 'critical_retained'
  ) {
    return true;
  }
  return node.status === 'arp' || node.status === 'down' || node.status === 'stale';
}
