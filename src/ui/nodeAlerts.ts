/**
 * Threshold-based alert evaluation for topology nodes.
 */
import { fullestDisk } from '../shared/diskFormat.ts';
import type { TopologyNode } from '../shared/types.ts';

const HDD_TEMP_WARN_C = 48;
const HDD_TEMP_CRIT_C = 55;
const CPU_WARN_PCT = 75;
const CPU_CRIT_PCT = 90;
const MEM_WARN_PCT = 85;
const MEM_CRIT_PCT = 95;
const TEMP_WARN_C = 65;
const TEMP_CRIT_C = 75;
const DISK_WARN_PCT = 80;
const DISK_CRIT_PCT = 90;
const WIFI_WEAK_RSSI_DBM = -80;

export interface NodeAlert {
  readonly emoji: string;
  readonly level: 'crit' | 'warn';
  readonly label: string;
}

function pushDriveAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  const hddStatus = node.hdd?.status;
  if (hddStatus && hddStatus !== 'ok' && hddStatus !== 'unknown') {
    alerts.push({ emoji: '🚨', level: 'crit', label: `HDD ${hddStatus}` });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) {
    if (hddTemp >= HDD_TEMP_CRIT_C) {
      alerts.push({ emoji: '🥵', level: 'crit', label: `HDD ${hddTemp}°C critico` });
    } else if (hddTemp >= HDD_TEMP_WARN_C) {
      alerts.push({ emoji: '🌡️', level: 'warn', label: `HDD ${hddTemp}°C alto` });
    }
  }
  const drives = node.type === 'nvr' ? (node.details?.drives ?? []) : (node.hdd?.disks ?? []);
  for (const d of drives) {
    if (d.smart_status && d.smart_status !== 'ok' && d.smart_status !== 'functional') {
      alerts.push({ emoji: '🚨', level: 'crit', label: `HDD ${d.id} SMART ${d.smart_status}` });
    }
    if (
      d.reallocated_sectors !== null &&
      d.reallocated_sectors !== undefined &&
      d.reallocated_sectors > 0
    ) {
      alerts.push({
        emoji: '⚠️',
        level: 'warn',
        label: `HDD ${d.id}: ${d.reallocated_sectors} sectores reasignados`
      });
    }
  }
}

function pushResourceAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) {
    if (node.cpu_pct >= CPU_CRIT_PCT) {
      alerts.push({ emoji: '🔥', level: 'crit', label: `CPU ${node.cpu_pct}%` });
    } else if (node.cpu_pct >= CPU_WARN_PCT) {
      alerts.push({ emoji: '⚠️', level: 'warn', label: `CPU ${node.cpu_pct}%` });
    }
  }
  if (node.mem_used_pct !== null && node.mem_used_pct !== undefined) {
    if (node.mem_used_pct >= MEM_CRIT_PCT) {
      alerts.push({ emoji: '🚨', level: 'crit', label: `RAM ${node.mem_used_pct}%` });
    } else if (node.mem_used_pct >= MEM_WARN_PCT) {
      alerts.push({ emoji: '⚠️', level: 'warn', label: `RAM ${node.mem_used_pct}%` });
    }
  }
  if (node.temp_c !== null && node.temp_c !== undefined) {
    if (node.temp_c >= TEMP_CRIT_C) {
      alerts.push({ emoji: '🥵', level: 'crit', label: `Temp ${node.temp_c}°C` });
    } else if (node.temp_c >= TEMP_WARN_C) {
      alerts.push({ emoji: '🌡️', level: 'warn', label: `Temp ${node.temp_c}°C` });
    }
  }
  if (
    node.storage_used_pct !== null &&
    node.storage_used_pct !== undefined &&
    node.type !== 'nvr'
  ) {
    const fd = fullestDisk(node);
    const suffix = fd?.name ? ` ${fd.name}` : '';
    if (node.storage_used_pct >= DISK_CRIT_PCT) {
      alerts.push({
        emoji: '💾',
        level: 'crit',
        label: `Disco${suffix} ${node.storage_used_pct}%`
      });
    } else if (node.storage_used_pct >= DISK_WARN_PCT) {
      alerts.push({
        emoji: '💾',
        level: 'warn',
        label: `Disco${suffix} ${node.storage_used_pct}%`
      });
    }
  }
}

export function getNodeAlerts(node: TopologyNode): NodeAlert[] {
  const alerts: NodeAlert[] = [];
  if (node.type === 'camera') {
    if (node.dropped) alerts.push({ emoji: '⚠️', level: 'warn', label: 'Camara caida' });
    return alerts;
  }
  if (node.status === 'down') {
    alerts.push({ emoji: '🔴', level: 'crit', label: 'Offline' });
  } else if (node.status === 'stale') {
    alerts.push({ emoji: '⏳', level: 'warn', label: 'Sin actualizar' });
  }
  pushDriveAlerts(node, alerts);
  if (node.type === 'nvr' && (node.cameras_dropped_count ?? 0) > 0) {
    alerts.push({
      emoji: '📷',
      level: 'warn',
      label: `${node.cameras_dropped_count} camara(s) caida(s)`
    });
  }
  pushResourceAlerts(node, alerts);
  if (
    node.type === 'wifi_client' &&
    node.rssi !== null &&
    node.rssi !== undefined &&
    node.rssi <= WIFI_WEAK_RSSI_DBM
  ) {
    alerts.push({ emoji: '📉', level: 'warn', label: `Senal debil (${node.rssi} dBm)` });
  }
  return alerts;
}
