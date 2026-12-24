/**
 * Deterministic horizontal sibling ordering by physical port, Wi-Fi band, MAC, IP, and ID.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { parsePortSortKey } from './layoutPortKey.ts';

const IPV4_OCTET_COUNT = 4;
const IPV4_BASE = 256;
const IPV4_OCTET_RE = /^\d{1,3}$/;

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
