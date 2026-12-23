/**
 * Bottom IP chip layout calculations shared between nodeGeometry and rendererCards.
 */
import type { TopologyNode } from '../shared/types.ts';

const SINGLE_IP_ROW_H = 16;
const MULTI_IP_ROW_H = 26;
const MULTI_IP_MAX_CHIPS = 3;
const MULTI_IP_CHIP_PAD_X = 4;
export const MULTI_IP_CHIP_GAP = 3;
const MULTI_IP_CHIP_CHAR_W = 4.4;
const IPV4_OCTET_COUNT = 4;
const DOUBLE = 2;

export interface MultiIpChipLayout {
  readonly sharedPrefix: string | null;
  readonly labels: readonly string[];
  readonly widths: readonly number[];
  readonly totalW: number;
  readonly rowH: number;
}

function resolveNodeIps(node: TopologyNode): readonly string[] {
  if (node.type === 'camera' || node.type === 'wan') return [];
  if (Array.isArray(node.all_ips) && node.all_ips.length > 1) return node.all_ips;
  if (typeof node.ip === 'string' && node.ip.trim().length > 0) return [node.ip.trim()];
  return [];
}

export function hasMultiIpChips(node: TopologyNode): boolean {
  return resolveNodeIps(node).length > 0;
}

export function ipChipRowHeight(node: TopologyNode): number {
  const count = resolveNodeIps(node).length;
  if (count > 1) return MULTI_IP_ROW_H;
  if (count === 1) return SINGLE_IP_ROW_H;
  return 0;
}

function sharedIpv4Prefix(ips: readonly string[]): string | null {
  if (ips.length < DOUBLE) return null;
  let prefix: string | null = null;
  for (const ip of ips) {
    const parts = ip.split('.');
    if (parts.length !== IPV4_OCTET_COUNT || !parts[0] || !parts[1]) return null;
    const candidate = `${parts[0]}.${parts[1]}`;
    if (prefix === null) prefix = candidate;
    else if (prefix !== candidate) return null;
  }
  return prefix;
}

function shortSubnetChip(ip: string): string {
  const parts = ip.split('.');
  if (parts.length === IPV4_OCTET_COUNT && parts[2] !== undefined && parts[3] !== undefined) {
    return `.${parts[2]}.${parts[3]}`;
  }
  return ip;
}

export function computeMultiIpChipLayout(node: TopologyNode): MultiIpChipLayout | null {
  const ips = resolveNodeIps(node);
  if (ips.length === 0) return null;
  const isMulti = ips.length > 1;
  const sharedPrefix = isMulti ? sharedIpv4Prefix(ips) : null;
  const useShortChips = sharedPrefix !== null;
  const labels = ips
    .slice(0, MULTI_IP_MAX_CHIPS)
    .map((ip) => (useShortChips ? shortSubnetChip(ip) : ip));
  const extra = ips.length - MULTI_IP_MAX_CHIPS;
  if (extra > 0) labels.push(`+${String(extra)}`);
  const widths = labels.map(
    (lbl) => lbl.length * MULTI_IP_CHIP_CHAR_W + MULTI_IP_CHIP_PAD_X * DOUBLE
  );
  const totalW =
    widths.reduce((sum, itemW) => sum + itemW, 0) +
    Math.max(0, labels.length - 1) * MULTI_IP_CHIP_GAP;
  return {
    sharedPrefix,
    labels,
    widths,
    totalW,
    rowH: isMulti ? MULTI_IP_ROW_H : SINGLE_IP_ROW_H
  };
}
