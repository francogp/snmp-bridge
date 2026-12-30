/**
 * Node bounding box sizing helpers for the SVG topology UI.
 */
import { formatLabelDriftText } from '../shared/labelDrift.ts';
import type { TopologyNode } from '../shared/types.ts';
import { iconStripeWidth } from './deviceIcons.ts';
import { nodeGauges } from './gauges.ts';
import { computeMultiIpChipLayout } from './nodeIpChips.ts';
import {
  hasPrinterInkStrip,
  hasPrinterLine,
  hasVendorLine,
  hasVmLine,
  INFRA_W,
  queueSizing,
  resolveBaseInnerW
} from './nodeSizeParts.ts';
import { resolveNodeTitleText, titleLineHeight, wrapNodeTitle } from './nodeTitle.ts';

const CAM_H = 36;
const WAN_H = 42;
const WIDE_TEXT_LEN = 7;
const GAUGE_BASE_H = 38;
const GAUGE_ROW_H = 13;
const INFRA_H = 52;
const DEFAULT_H = 34;
const VENDOR_LINE_H = 11;
const PRINTER_INK_STRIP_H = 16;
const MULTI_IP_SIDE_MARGIN = 22;

export const LOCATION_PILL_H = 18;
export const LOCATION_PILL_GAP = 6;
export const RACK_EAR_W = 22;

export function nodeLocationHeight(node: TopologyNode): number {
  if (node.type === 'wan') return 0;
  return node.location_name?.trim() ? LOCATION_PILL_H + LOCATION_PILL_GAP : 0;
}

export interface TrustEarSegment {
  readonly key: 'critical' | 'intruder' | 'saved' | 'ignored' | 'label_drift_ignored';
  readonly label: string;
}

export function collectTrustEarSegments(n: TopologyNode): TrustEarSegment[] {
  const segments: TrustEarSegment[] = [];
  if (n.alert_mode === 'critical') segments.push({ key: 'critical', label: 'Crítico' });
  if (n.is_intruder) segments.push({ key: 'intruder', label: 'Intruso' });
  if (n.saved) segments.push({ key: 'saved', label: 'Guardado' });
  if (n.alert_mode === 'ignored') segments.push({ key: 'ignored', label: 'Alertas silenciadas' });
  if (n.ignore_label_drift && n.label_drift) {
    segments.push({
      key: 'label_drift_ignored',
      label: `${formatLabelDriftText(n.label_drift)} (ignorada)`
    });
  }
  return segments;
}

export function trustEarWidth(n: TopologyNode, enabled = true): number {
  return enabled && collectTrustEarSegments(n).length > 0 ? RACK_EAR_W : 0;
}

export function nodeSize(node: TopologyNode): { readonly w: number; readonly h: number } {
  const isCam = node.type === 'camera';
  const isWan = node.type === 'wan';
  const gauges = isCam || isWan ? [] : nodeGauges(node);
  const showVendor = hasVendorLine(node) && !(isCam && node.status !== 'up');
  const showExtraLine = hasVmLine(node) || (gauges.length === 0 && hasPrinterLine(node));
  const inkStripH = gauges.length === 0 && hasPrinterInkStrip(node) ? PRINTER_INK_STRIP_H : 0;
  const vendorH = (showVendor ? VENDOR_LINE_H : 0) + (showExtraLine ? VENDOR_LINE_H : 0);
  const chip = computeMultiIpChipLayout(node);
  const stripeW = iconStripeWidth(node);
  const q = queueSizing(node);
  const baseW = resolveBaseInnerW(node.type, {
    hasGauges: gauges.length > 0,
    hasWideVal: gauges.some((g) => g.text.length >= WIDE_TEXT_LEN)
  });
  const minW = Math.max(q.minInnerW, chip ? chip.totalW + MULTI_IP_SIDE_MARGIN : 0);
  const innerW = isCam || isWan ? baseW : Math.max(baseW, minW);
  const extraH =
    Math.max(0, wrapNodeTitle(resolveNodeTitleText(node), isCam, innerW).length - 1) *
    titleLineHeight(isCam);
  const w = innerW + stripeW;
  const multiIpH = chip ? chip.rowH : 0;
  const locH = nodeLocationHeight(node);
  if (isCam) return { w, h: CAM_H + extraH + vendorH + locH };
  if (isWan) return { w, h: WAN_H + extraH };
  if (gauges.length > 0) {
    return {
      w,
      h: GAUGE_BASE_H + gauges.length * GAUGE_ROW_H + extraH + vendorH + multiIpH + locH + q.extraH
    };
  }
  const baseH = baseW === INFRA_W ? INFRA_H : DEFAULT_H;
  return {
    w,
    h: baseH + extraH + vendorH + inkStripH + multiIpH + locH + (baseW === INFRA_W ? q.extraH : 0)
  };
}
