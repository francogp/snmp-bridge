/**
 * Metric gauge entries and color thresholds for the SVG topology UI.
 */
import { resolveDeviceKind } from '../shared/deviceKindResolver.ts';
import { fullestDisk, shortDiskLabel } from '../shared/diskFormat.ts';
import {
  DEFAULT_THRESHOLDS,
  resolveThresholdsForKind,
  type FanThresholds,
  type ThresholdsConfig
} from '../shared/thresholds.ts';
import type { TopologyNode } from '../shared/types.ts';
import {
  COLOR_CRIT,
  COLOR_OK,
  COLOR_WARN,
  evalFanLevel,
  FAN_MAX_RPM,
  HDD_BASE_C,
  HDD_SPAN_C,
  TEMP_BASE_C,
  TEMP_SPAN_C
} from './metricThresholds.ts';

const MIN_GAUGE_PCT = 2;
const MIN_ENV_PCT = 4;
const MAX_PCT = 100;
const QUEUES_STORAGE_PREFIX = 'sb_queues_collapsed:';
export const MAX_ROUTER_QUEUE_ROWS = 4;
export const QUEUE_MAX_DEPTH = 3;
export const QUEUES_HEADER_H = 18;
export const QUEUES_ROW_H = 22;
export const QUEUES_MIN_INNER_W = 224;

export function isQueuesCollapsed(nodeId: string): boolean {
  try {
    return globalThis.localStorage?.getItem(`${QUEUES_STORAGE_PREFIX}${nodeId}`) === '1';
  } catch {
    return false;
  }
}

export function toggleQueuesCollapsed(nodeId: string): boolean {
  const next = !isQueuesCollapsed(nodeId);
  try {
    if (next) globalThis.localStorage?.setItem(`${QUEUES_STORAGE_PREFIX}${nodeId}`, '1');
    else globalThis.localStorage?.removeItem(`${QUEUES_STORAGE_PREFIX}${nodeId}`);
  } catch {
    // Ignore storage quota/privacy mode errors
  }
  return next;
}

export interface GaugeEntry {
  readonly label: string;
  readonly pct: number;
  readonly text: string;
  readonly color: string;
}

function gaugeColorPct(val: number, warn: number, crit: number): string {
  if (val >= crit) return COLOR_CRIT;
  if (val >= warn) return COLOR_WARN;
  return COLOR_OK;
}

function fanGaugeColor(rpm: number, fan: FanThresholds): string {
  const level = evalFanLevel(rpm, fan);
  if (level === 'crit') return COLOR_CRIT;
  if (level === 'warn') return COLOR_WARN;
  return COLOR_OK;
}

export function nodeGauges(node: TopologyNode, thresholdsConfig?: ThresholdsConfig): GaugeEntry[] {
  if (node.type === 'wan' || node.type === 'camera') return [];
  const th = resolveThresholdsForKind(
    resolveDeviceKind(node),
    thresholdsConfig ?? DEFAULT_THRESHOLDS
  );
  const gauges: GaugeEntry[] = [];
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) {
    gauges.push({
      label: 'CPU',
      pct: Math.max(MIN_GAUGE_PCT, Math.min(MAX_PCT, node.cpu_pct)),
      text: `${Math.round(node.cpu_pct)}%`,
      color: gaugeColorPct(node.cpu_pct, th.cpu.warn, th.cpu.crit)
    });
  }
  if (node.mem_used_pct !== null && node.mem_used_pct !== undefined) {
    gauges.push({
      label: 'RAM',
      pct: Math.max(MIN_GAUGE_PCT, Math.min(MAX_PCT, node.mem_used_pct)),
      text: `${Math.round(node.mem_used_pct)}%`,
      color: gaugeColorPct(node.mem_used_pct, th.mem.warn, th.mem.crit)
    });
  }
  if (node.temp_c !== null && node.temp_c !== undefined) {
    const pct = Math.max(
      MIN_ENV_PCT,
      Math.min(MAX_PCT, ((node.temp_c - TEMP_BASE_C) / TEMP_SPAN_C) * MAX_PCT)
    );
    gauges.push({
      label: 'TMP',
      pct,
      text: `${Math.round(node.temp_c)}°C`,
      color: gaugeColorPct(node.temp_c, th.temp.warn, th.temp.crit)
    });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) {
    const pct = Math.max(
      MIN_ENV_PCT,
      Math.min(MAX_PCT, ((hddTemp - HDD_BASE_C) / HDD_SPAN_C) * MAX_PCT)
    );
    gauges.push({
      label: 'HDD°',
      pct,
      text: `${Math.round(hddTemp)}°C`,
      color: gaugeColorPct(hddTemp, th.hdd_temp.warn, th.hdd_temp.crit)
    });
  }
  if (node.fan_rpm !== null && node.fan_rpm !== undefined) {
    const pct = Math.max(MIN_ENV_PCT, Math.min(MAX_PCT, (node.fan_rpm / FAN_MAX_RPM) * MAX_PCT));
    gauges.push({
      label: 'FAN',
      pct,
      text: `${Math.round(node.fan_rpm)} RPM`,
      color: fanGaugeColor(node.fan_rpm, th.fan)
    });
  }
  if (
    node.storage_used_pct !== null &&
    node.storage_used_pct !== undefined &&
    node.type !== 'nvr'
  ) {
    const fd = fullestDisk(node);
    const multi = (node.storage?.length ?? 0) > 1;
    gauges.push({
      label: shortDiskLabel(fd?.name, multi),
      pct: Math.max(MIN_GAUGE_PCT, Math.min(MAX_PCT, node.storage_used_pct)),
      text: `${Math.round(node.storage_used_pct)}%`,
      color: gaugeColorPct(node.storage_used_pct, th.disk.warn, th.disk.crit)
    });
  }
  return gauges;
}
