/**
 * Metric gauges, alerts, and node sizing helpers for the SVG topology UI.
 */
import { shortDiskLabel } from '../shared/format.ts';
import type { StorageVolume, TopologyNode } from '../shared/types.ts';

export interface GaugeEntry {
  readonly label: string;
  readonly pct: number;
  readonly text: string;
  readonly color: string;
}

export interface NodeAlert {
  readonly emoji: string;
  readonly level: 'crit' | 'warn';
  readonly label: string;
}

export function fullestDisk(node: TopologyNode): StorageVolume | null {
  const list = node.storage ?? [];
  if (!list.length) return null;
  let best = list[0]!;
  for (let i = 1; i < list.length; i += 1) {
    const cur = list[i]!;
    if ((cur.used_pct ?? -1) > (best.used_pct ?? -1)) best = cur;
  }
  return best;
}

export function gaugeColorPct(val: number, warn: number, crit: number): string {
  if (val >= crit) return '#ef4444';
  if (val >= warn) return '#f59e0b';
  return '#22c55e';
}

export function nodeGauges(node: TopologyNode): GaugeEntry[] {
  if (node.type === 'wan' || node.type === 'camera') return [];
  const gauges: GaugeEntry[] = [];
  if (node.cpu_pct != null) {
    gauges.push({
      label: 'CPU',
      pct: Math.max(2, Math.min(100, node.cpu_pct)),
      text: `${Math.round(node.cpu_pct)}%`,
      color: gaugeColorPct(node.cpu_pct, 75, 90)
    });
  }
  if (node.mem_used_pct != null) {
    gauges.push({
      label: 'RAM',
      pct: Math.max(2, Math.min(100, node.mem_used_pct)),
      text: `${Math.round(node.mem_used_pct)}%`,
      color: gaugeColorPct(node.mem_used_pct, 85, 95)
    });
  }
  if (node.temp_c != null) {
    const pct = Math.max(4, Math.min(100, ((node.temp_c - 20) / 85) * 100));
    gauges.push({
      label: 'TMP',
      pct,
      text: `${Math.round(node.temp_c)}°C`,
      color: gaugeColorPct(node.temp_c, 65, 75)
    });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp != null) {
    const pct = Math.max(4, Math.min(100, ((hddTemp - 20) / 45) * 100));
    gauges.push({
      label: 'HDD°',
      pct,
      text: `${Math.round(hddTemp)}°C`,
      color: gaugeColorPct(hddTemp, 48, 55)
    });
  }
  if (node.fan_rpm != null) {
    const pct = Math.max(4, Math.min(100, (node.fan_rpm / 8000) * 100));
    gauges.push({
      label: 'FAN',
      pct,
      text: `${Math.round(node.fan_rpm)} RPM`,
      color: '#22c55e'
    });
  }
  if (node.storage_used_pct != null && node.type !== 'nvr') {
    const fd = fullestDisk(node);
    const multi = (node.storage?.length ?? 0) > 1;
    gauges.push({
      label: shortDiskLabel(fd?.name, multi),
      pct: Math.max(2, Math.min(100, node.storage_used_pct)),
      text: `${Math.round(node.storage_used_pct)}%`,
      color: gaugeColorPct(node.storage_used_pct, 80, 90)
    });
  }
  return gauges;
}

export function nodeSize(node: TopologyNode): { readonly w: number; readonly h: number } {
  if (node.type === 'camera') return { w: 102, h: 36 };
  if (node.type === 'wan') return { w: 132, h: 42 };
  const gauges = nodeGauges(node);
  if (gauges.length > 0) {
    const hasWideVal = gauges.some((g) => g.text.length >= 7);
    const w = hasWideVal ? 186 : 168;
    return { w, h: 38 + gauges.length * 13 };
  }
  if (
    node.type === 'router' ||
    node.type === 'switch' ||
    node.type === 'ap' ||
    node.type === 'nvr'
  ) {
    return { w: 162, h: 52 };
  }
  if (node.type === 'hub') return { w: 146, h: 46 };
  return { w: 146, h: 46 };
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
  if (node.status === 'arp' || node.source === 'arp_fallback') return '#64748b';
  if (node.status === 'down') return '#52525b';
  return '#16a34a';
}

export function getNodeAlerts(node: TopologyNode): NodeAlert[] {
  const alerts: NodeAlert[] = [];
  if (node.type === 'camera') {
    if (node.dropped) alerts.push({ emoji: '⚠️', level: 'warn', label: 'Camara caida' });
    return alerts;
  }
  if (node.status === 'down') alerts.push({ emoji: '🔴', level: 'crit', label: 'Offline' });
  else if (node.status === 'stale')
    alerts.push({ emoji: '⏳', level: 'warn', label: 'Sin actualizar' });

  const hddStatus = node.hdd?.status;
  if (hddStatus && hddStatus !== 'ok' && hddStatus !== 'unknown') {
    alerts.push({ emoji: '🚨', level: 'crit', label: `HDD ${hddStatus}` });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp != null) {
    if (hddTemp >= 55)
      alerts.push({ emoji: '🥵', level: 'crit', label: `HDD ${hddTemp}°C critico` });
    else if (hddTemp >= 48)
      alerts.push({ emoji: '🌡️', level: 'warn', label: `HDD ${hddTemp}°C alto` });
  }
  const drives = node.type === 'nvr' ? (node.details?.drives ?? []) : (node.hdd?.disks ?? []);
  for (const d of drives) {
    if (d.smart_status && d.smart_status !== 'ok' && d.smart_status !== 'functional') {
      alerts.push({ emoji: '🚨', level: 'crit', label: `HDD ${d.id} SMART ${d.smart_status}` });
    }
    if (d.reallocated_sectors != null && d.reallocated_sectors > 0) {
      alerts.push({
        emoji: '⚠️',
        level: 'warn',
        label: `HDD ${d.id}: ${d.reallocated_sectors} sectores reasignados`
      });
    }
  }
  if (node.type === 'nvr' && (node.cameras_dropped_count ?? 0) > 0) {
    alerts.push({
      emoji: '📷',
      level: 'warn',
      label: `${node.cameras_dropped_count} camara(s) caida(s)`
    });
  }
  if (node.cpu_pct != null) {
    if (node.cpu_pct >= 90)
      alerts.push({ emoji: '🔥', level: 'crit', label: `CPU ${node.cpu_pct}%` });
    else if (node.cpu_pct >= 75)
      alerts.push({ emoji: '⚠️', level: 'warn', label: `CPU ${node.cpu_pct}%` });
  }
  if (node.mem_used_pct != null) {
    if (node.mem_used_pct >= 95)
      alerts.push({ emoji: '🚨', level: 'crit', label: `RAM ${node.mem_used_pct}%` });
    else if (node.mem_used_pct >= 85)
      alerts.push({ emoji: '⚠️', level: 'warn', label: `RAM ${node.mem_used_pct}%` });
  }
  if (node.temp_c != null) {
    if (node.temp_c >= 75)
      alerts.push({ emoji: '🥵', level: 'crit', label: `Temp ${node.temp_c}°C` });
    else if (node.temp_c >= 65)
      alerts.push({ emoji: '🌡️', level: 'warn', label: `Temp ${node.temp_c}°C` });
  }
  if (node.storage_used_pct != null && node.type !== 'nvr') {
    const fd = fullestDisk(node);
    const suffix = fd?.name ? ` ${fd.name}` : '';
    if (node.storage_used_pct >= 90)
      alerts.push({
        emoji: '💾',
        level: 'crit',
        label: `Disco${suffix} ${node.storage_used_pct}%`
      });
    else if (node.storage_used_pct >= 80)
      alerts.push({
        emoji: '💾',
        level: 'warn',
        label: `Disco${suffix} ${node.storage_used_pct}%`
      });
  }
  if (node.type === 'wifi_client' && node.rssi != null && node.rssi <= -80) {
    alerts.push({ emoji: '📉', level: 'warn', label: `Senal debil (${node.rssi} dBm)` });
  }
  return alerts;
}
