/**
 * Node bounding box sizing and semantic border color helpers for the SVG topology UI.
 */
import type { TopologyNode } from '../shared/types.ts';
import { iconStripeWidth } from './deviceIcons.ts';
import {
  isQueuesCollapsed,
  MAX_ROUTER_QUEUE_ROWS,
  nodeGauges,
  QUEUES_HEADER_H,
  QUEUES_MIN_INNER_W,
  QUEUES_ROW_H
} from './gauges.ts';
import { computeMultiIpChipLayout } from './nodeIpChips.ts';
import { resolveNodeTitleText, titleLineHeight, wrapNodeTitle } from './nodeTitle.ts';

const CAM_W = 102;
const CAM_H = 36;
const WAN_W = 132;
const WAN_H = 42;
const WIDE_TEXT_LEN = 7;
const GAUGE_WIDE_W = 186;
const GAUGE_STD_W = 168;
const GAUGE_BASE_H = 38;
const GAUGE_ROW_H = 13;
const INFRA_W = 162;
const INFRA_H = 52;
const DEFAULT_W = 146;
const DEFAULT_H = 46;
const VENDOR_LINE_H = 11;
const MULTI_IP_SIDE_MARGIN = 12;

function hasVendorLine(node: TopologyNode): boolean {
  return node.type !== 'wan' && typeof node.vendor === 'string' && node.vendor.trim().length > 0;
}

export function nodeSize(node: TopologyNode): { readonly w: number; readonly h: number } {
  const isCam = node.type === 'camera';
  const titleLines = wrapNodeTitle(resolveNodeTitleText(node), isCam);
  const extraH = Math.max(0, titleLines.length - 1) * titleLineHeight(isCam);
  const vendorH = hasVendorLine(node) && !(isCam && node.status !== 'up') ? VENDOR_LINE_H : 0;
  const chipLayout = computeMultiIpChipLayout(node);
  const multiIpH = chipLayout ? chipLayout.rowH : 0;
  const multiIpMinInnerW = chipLayout ? chipLayout.totalW + MULTI_IP_SIDE_MARGIN : 0;

  const stripeW = iconStripeWidth(node);
  if (isCam) return { w: CAM_W + stripeW, h: CAM_H + extraH + vendorH };
  if (node.type === 'wan') return { w: WAN_W + stripeW, h: WAN_H + extraH };
  const qCount =
    node.type === 'router' && node.queues?.length
      ? Math.min(node.queues.length, MAX_ROUTER_QUEUE_ROWS)
      : 0;
  const qCollapsed = qCount > 0 && isQueuesCollapsed(node.id);
  const qExtraH = qCount > 0 ? QUEUES_HEADER_H + (qCollapsed ? 0 : qCount * QUEUES_ROW_H) : 0;
  const qMinInnerW = qCount > 0 && !qCollapsed ? QUEUES_MIN_INNER_W : 0;
  const minInnerW = Math.max(qMinInnerW, multiIpMinInnerW);
  const gauges = nodeGauges(node);
  if (gauges.length > 0) {
    const hasWideVal = gauges.some((g) => g.text.length >= WIDE_TEXT_LEN);
    const baseW = (hasWideVal ? GAUGE_WIDE_W : GAUGE_STD_W) + stripeW;
    return {
      w: Math.max(baseW, minInnerW + stripeW),
      h: GAUGE_BASE_H + gauges.length * GAUGE_ROW_H + extraH + vendorH + multiIpH + qExtraH
    };
  }
  if (
    node.type === 'router' ||
    node.type === 'switch' ||
    node.type === 'ap' ||
    node.type === 'nvr'
  ) {
    const baseW = INFRA_W + stripeW;
    return {
      w: Math.max(baseW, minInnerW + stripeW),
      h: INFRA_H + extraH + vendorH + multiIpH + qExtraH
    };
  }
  return {
    w: Math.max(DEFAULT_W + stripeW, minInnerW + stripeW),
    h: DEFAULT_H + extraH + vendorH + multiIpH
  };
}

export function nodeColor(node: TopologyNode): string {
  if (node.zone === 'public') return '#38bdf8';
  if (node.type === 'wan') return '#0ea5e9';
  if (node.type === 'router') return '#2563eb';
  if (node.type === 'switch') return '#7c3aed';
  if (node.type === 'hub') return '#f59e0b';
  if (node.type === 'nvr') return '#06b6d4';
  if (node.type === 'ap') return '#d97706';
  if (node.type === 'camera') {
    if (node.status === 'up') return '#16a34a';
    return node.dropped ? '#f59e0b' : '#52525b';
  }
  if (node.type === 'wifi_client') {
    if (node.band === '5G') return '#3b82f6';
    if (node.band === '2.4G') return '#f59e0b';
    return '#16a34a';
  }
  if (
    node.status === 'arp' ||
    node.source === 'arp_fallback' ||
    (node.source === 'offline_retained' && !node.critical)
  ) {
    return '#64748b';
  }
  if (node.status === 'down') return '#52525b';
  return '#16a34a';
}
