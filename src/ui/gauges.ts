/**
 * Metric gauge entries and color thresholds for the SVG topology UI.
 */
import { fullestDisk, shortDiskLabel } from '../shared/diskFormat.ts';
import type { TopologyNode } from '../shared/types.ts';

const MIN_GAUGE_PCT = 2;
const MIN_ENV_PCT = 4;
const MAX_PCT = 100;
const CPU_WARN_PCT = 75;
const CPU_CRIT_PCT = 90;
const MEM_WARN_PCT = 85;
const MEM_CRIT_PCT = 95;
const TEMP_BASE_C = 20;
const TEMP_SPAN_C = 85;
const TEMP_WARN_C = 65;
const TEMP_CRIT_C = 75;
const HDD_SPAN_C = 45;
const HDD_WARN_C = 48;
const HDD_CRIT_C = 55;
const FAN_MAX_RPM = 8000;
const DISK_WARN_PCT = 80;
const DISK_CRIT_PCT = 90;

export interface GaugeEntry {
  readonly label: string;
  readonly pct: number;
  readonly text: string;
  readonly color: string;
}

function gaugeColorPct(val: number, warn: number, crit: number): string {
  if (val >= crit) return '#ef4444';
  if (val >= warn) return '#f59e0b';
  return '#22c55e';
}

export function nodeGauges(node: TopologyNode): GaugeEntry[] {
  if (node.type === 'wan' || node.type === 'camera') return [];
  const gauges: GaugeEntry[] = [];
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) {
    gauges.push({
      label: 'CPU',
      pct: Math.max(MIN_GAUGE_PCT, Math.min(MAX_PCT, node.cpu_pct)),
      text: `${Math.round(node.cpu_pct)}%`,
      color: gaugeColorPct(node.cpu_pct, CPU_WARN_PCT, CPU_CRIT_PCT)
    });
  }
  if (node.mem_used_pct !== null && node.mem_used_pct !== undefined) {
    gauges.push({
      label: 'RAM',
      pct: Math.max(MIN_GAUGE_PCT, Math.min(MAX_PCT, node.mem_used_pct)),
      text: `${Math.round(node.mem_used_pct)}%`,
      color: gaugeColorPct(node.mem_used_pct, MEM_WARN_PCT, MEM_CRIT_PCT)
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
      color: gaugeColorPct(node.temp_c, TEMP_WARN_C, TEMP_CRIT_C)
    });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) {
    const pct = Math.max(
      MIN_ENV_PCT,
      Math.min(MAX_PCT, ((hddTemp - TEMP_BASE_C) / HDD_SPAN_C) * MAX_PCT)
    );
    gauges.push({
      label: 'HDD°',
      pct,
      text: `${Math.round(hddTemp)}°C`,
      color: gaugeColorPct(hddTemp, HDD_WARN_C, HDD_CRIT_C)
    });
  }
  if (node.fan_rpm !== null && node.fan_rpm !== undefined) {
    const pct = Math.max(MIN_ENV_PCT, Math.min(MAX_PCT, (node.fan_rpm / FAN_MAX_RPM) * MAX_PCT));
    gauges.push({
      label: 'FAN',
      pct,
      text: `${Math.round(node.fan_rpm)} RPM`,
      color: '#22c55e'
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
      color: gaugeColorPct(node.storage_used_pct, DISK_WARN_PCT, DISK_CRIT_PCT)
    });
  }
  return gauges;
}
