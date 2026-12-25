/**
 * Bottom IP · MAC pair row layout calculations shared between nodeGeometry and rendererCards.
 */
import type { TopologyNode } from '../shared/types.ts';

export const IP_CHIP_H = 12;
export const IP_CHIP_ROW_STEP = 14;
export const IP_CHIP_BOTTOM_PAD = 4;
export const IP_CHIP_FONT = 7.1;
export const IP_CHIP_PAD_X = 6;
const IP_CHIP_TOP_GAP = 2;
const IP_CHIP_MAX_ROWS = 3;
const IP_CHIP_CHAR_W = 4.6;
const DOUBLE = 2;

export interface IpMacRow {
  readonly ip: string | null;
  readonly mac: string | null;
  readonly overflowLabel?: string;
}

export interface MultiIpChipLayout {
  readonly rows: readonly IpMacRow[];
  readonly totalW: number;
  readonly rowH: number;
}

function resolveNodeIps(node: TopologyNode): readonly string[] {
  if (node.type === 'camera' || node.type === 'wan') return [];
  if (Array.isArray(node.all_ips) && node.all_ips.length > 1) {
    return node.all_ips.map((ip) => ip.trim()).filter((ip) => ip.length > 0);
  }
  if (typeof node.ip === 'string' && node.ip.trim().length > 0) return [node.ip.trim()];
  return [];
}

function resolveNodeMac(node: TopologyNode): string | null {
  if (node.type === 'camera' || node.type === 'wan') return null;
  if (typeof node.mac === 'string' && node.mac.trim().length > 0) return node.mac.trim();
  return null;
}

function buildIpMacRows(node: TopologyNode): readonly IpMacRow[] {
  if (node.type === 'hub') return [];
  if (Array.isArray(node.ip_mac_pairs) && node.ip_mac_pairs.length > 0) {
    return node.ip_mac_pairs.map((p) => ({ ip: p.ip, mac: p.mac }));
  }
  const ips = resolveNodeIps(node);
  const mac = resolveNodeMac(node);
  if (ips.length === 0) return mac ? [{ ip: null, mac }] : [];
  return ips.map((ip) => ({ ip, mac }));
}

export function ipChipRowHeight(node: TopologyNode): number {
  const layout = computeMultiIpChipLayout(node);
  return layout ? layout.rowH : 0;
}

export function computeMultiIpChipLayout(node: TopologyNode): MultiIpChipLayout | null {
  const allRows = buildIpMacRows(node);
  if (allRows.length === 0) return null;
  const rows: IpMacRow[] = allRows.slice(0, IP_CHIP_MAX_ROWS);
  const extra = allRows.length - IP_CHIP_MAX_ROWS;
  if (extra > 0) rows.push({ ip: null, mac: null, overflowLabel: `+${String(extra)}` });
  const totalW = rows.reduce((max, row) => {
    const textLen = row.overflowLabel
      ? row.overflowLabel.length
      : (row.ip?.length ?? 0) + (row.mac?.length ?? 0) + (row.ip && row.mac ? 3 : 0);
    return Math.max(max, textLen * IP_CHIP_CHAR_W + IP_CHIP_PAD_X * DOUBLE);
  }, 0);
  const rowH = rows.length * IP_CHIP_ROW_STEP + IP_CHIP_BOTTOM_PAD + IP_CHIP_TOP_GAP;
  return { rows, totalW, rowH };
}
