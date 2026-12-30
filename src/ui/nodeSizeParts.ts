/**
 * Internal width and auxiliary height calculators for topology node geometry.
 */
import type { PrinterPrimaryInkColor, TopologyNode } from '../shared/types.ts';
import {
  isQueuesCollapsed,
  MAX_ROUTER_QUEUE_ROWS,
  QUEUES_HEADER_H,
  QUEUES_MIN_INNER_W,
  QUEUES_ROW_H
} from './gauges.ts';

const CAM_W = 102;
const WAN_W = 132;
const GAUGE_WIDE_W = 186;
const GAUGE_STD_W = 168;
export const INFRA_W = 162;
const DEFAULT_W = 146;

export function hasVendorLine(node: TopologyNode): boolean {
  return node.type !== 'wan' && typeof node.vendor === 'string' && node.vendor.trim().length > 0;
}

export function hasPrinterLine(node: TopologyNode): boolean {
  return 'printer' in node && Boolean(node.printer);
}

function hasDefinedInkOk(
  inkOk: Readonly<Partial<Record<PrinterPrimaryInkColor, boolean>>> | undefined
): boolean {
  if (!inkOk) return false;
  return Object.values(inkOk).some((v) => v !== undefined);
}

export function hasPrinterInkStrip(node: TopologyNode): boolean {
  if ('printer' in node && node.printer) {
    const p = node.printer;
    if (p.supplies.some((s) => s.supply_class === 'consumed')) return true;
    if (hasDefinedInkOk(p.brother?.ink_ok_by_color)) return true;
  }
  const last = node.printer_last_inks;
  if (!last) return false;
  if (last.supplies.some((s) => s.supply_class === 'consumed')) return true;
  return hasDefinedInkOk(last.ink_ok_by_color);
}

export function hasVmLine(node: TopologyNode): boolean {
  if (node.type !== 'host' || node.hypervisor_id) return false;
  return Boolean(
    node.hypervisor_name ||
    (node.vm_nic_vendor && node.vm_nic_vendor !== 'unknown' && node.uplink_port)
  );
}

export function resolveBaseInnerW(
  type: TopologyNode['type'],
  opts: { readonly hasGauges: boolean; readonly hasWideVal: boolean }
): number {
  if (type === 'camera') return CAM_W;
  if (type === 'wan') return WAN_W;
  if (opts.hasGauges) return opts.hasWideVal ? GAUGE_WIDE_W : GAUGE_STD_W;
  return type === 'router' || type === 'switch' || type === 'ap' || type === 'nvr'
    ? INFRA_W
    : DEFAULT_W;
}

export function queueSizing(node: TopologyNode): { extraH: number; minInnerW: number } {
  if (node.type !== 'router' || !node.queues?.length) return { extraH: 0, minInnerW: 0 };
  if (isQueuesCollapsed(node.id)) return { extraH: QUEUES_HEADER_H, minInnerW: 0 };
  const rows = Math.min(node.queues.length, MAX_ROUTER_QUEUE_ROWS);
  return { extraH: QUEUES_HEADER_H + rows * QUEUES_ROW_H, minInnerW: QUEUES_MIN_INNER_W };
}
