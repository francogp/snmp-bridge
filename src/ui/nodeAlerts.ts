/**
 * Threshold-based alert evaluation for topology nodes.
 */
import { fullestDisk } from '../shared/diskFormat.ts';
import type { TopologyNode } from '../shared/types.ts';
import type { AlertIconKey } from './deviceIcons.ts';
import {
  CPU_CRIT_PCT,
  CPU_WARN_PCT,
  DISK_CRIT_PCT,
  DISK_WARN_PCT,
  evalFanStatus,
  HDD_CRIT_C,
  HDD_WARN_C,
  MEM_CRIT_PCT,
  MEM_WARN_PCT,
  TEMP_CRIT_C,
  TEMP_WARN_C,
  WIFI_WEAK_RSSI_DBM
} from './metricThresholds.ts';

export type AlertCategory =
  | 'intruder'
  | 'offline'
  | 'temp'
  | 'disk'
  | 'cpu'
  | 'mem'
  | 'fan'
  | 'camera'
  | 'wifi';

export interface AlertCategoryMeta {
  readonly icon: AlertIconKey;
  readonly label: string;
}

export const ALERT_CATEGORY_META: ReadonlyMap<AlertCategory, AlertCategoryMeta> = new Map<
  AlertCategory,
  AlertCategoryMeta
>([
  ['intruder', { icon: 'intruder', label: 'Intruso' }],
  ['offline', { icon: 'offline', label: 'Offline' }],
  ['temp', { icon: 'temp', label: 'Calor' }],
  ['disk', { icon: 'disk', label: 'Disco' }],
  ['cpu', { icon: 'cpu', label: 'CPU' }],
  ['mem', { icon: 'mem', label: 'RAM' }],
  ['fan', { icon: 'fan', label: 'Ventilador' }],
  ['camera', { icon: 'camera', label: 'Cámaras' }],
  ['wifi', { icon: 'wifi', label: 'Wi-Fi' }]
]);

export type AlertLevel = 'crit' | 'warn';

export interface NodeAlert {
  readonly icon: AlertIconKey;
  readonly level: AlertLevel;
  readonly label: string;
  readonly category: AlertCategory;
}

function pushDriveAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  const hddStatus = node.hdd?.status;
  if (hddStatus && hddStatus !== 'ok' && hddStatus !== 'unknown') {
    alerts.push({ icon: 'crit', level: 'crit', label: `HDD ${hddStatus}`, category: 'disk' });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) {
    if (hddTemp >= HDD_CRIT_C) {
      alerts.push({
        icon: 'heat',
        level: 'crit',
        label: `HDD ${hddTemp}°C critico`,
        category: 'temp'
      });
    } else if (hddTemp >= HDD_WARN_C) {
      alerts.push({
        icon: 'temp',
        level: 'warn',
        label: `HDD ${hddTemp}°C alto`,
        category: 'temp'
      });
    }
  }
  const drives = node.type === 'nvr' ? (node.details?.drives ?? []) : (node.hdd?.disks ?? []);
  for (const d of drives) {
    if (d.smart_status && d.smart_status !== 'ok' && d.smart_status !== 'functional') {
      alerts.push({
        icon: 'crit',
        level: 'crit',
        label: `HDD ${d.id} SMART ${d.smart_status}`,
        category: 'disk'
      });
    }
    if (
      d.reallocated_sectors !== null &&
      d.reallocated_sectors !== undefined &&
      d.reallocated_sectors > 0
    ) {
      alerts.push({
        icon: 'warn',
        level: 'warn',
        label: `HDD ${d.id}: ${d.reallocated_sectors} sectores reasignados`,
        category: 'disk'
      });
    }
  }
}

function pushResourceAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) {
    if (node.cpu_pct >= CPU_CRIT_PCT) {
      alerts.push({ icon: 'heat', level: 'crit', label: `CPU ${node.cpu_pct}%`, category: 'cpu' });
    } else if (node.cpu_pct >= CPU_WARN_PCT) {
      alerts.push({ icon: 'cpu', level: 'warn', label: `CPU ${node.cpu_pct}%`, category: 'cpu' });
    }
  }
  if (node.mem_used_pct !== null && node.mem_used_pct !== undefined) {
    if (node.mem_used_pct >= MEM_CRIT_PCT) {
      alerts.push({
        icon: 'mem',
        level: 'crit',
        label: `RAM ${node.mem_used_pct}%`,
        category: 'mem'
      });
    } else if (node.mem_used_pct >= MEM_WARN_PCT) {
      alerts.push({
        icon: 'warn',
        level: 'warn',
        label: `RAM ${node.mem_used_pct}%`,
        category: 'mem'
      });
    }
  }
  if (node.temp_c !== null && node.temp_c !== undefined) {
    if (node.temp_c >= TEMP_CRIT_C) {
      alerts.push({
        icon: 'heat',
        level: 'crit',
        label: `Temp ${node.temp_c}°C`,
        category: 'temp'
      });
    } else if (node.temp_c >= TEMP_WARN_C) {
      alerts.push({
        icon: 'temp',
        level: 'warn',
        label: `Temp ${node.temp_c}°C`,
        category: 'temp'
      });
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
        icon: 'disk',
        level: 'crit',
        label: `Disco${suffix} ${node.storage_used_pct}%`,
        category: 'disk'
      });
    } else if (node.storage_used_pct >= DISK_WARN_PCT) {
      alerts.push({
        icon: 'disk',
        level: 'warn',
        label: `Disco${suffix} ${node.storage_used_pct}%`,
        category: 'disk'
      });
    }
  }
}

function pushFanAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  const rpm = node.fan_rpm;
  if (rpm === null || rpm === undefined) return;
  const status = evalFanStatus(rpm);
  if (status === null || status === 'ok') return;
  if (status === 'stopped') {
    alerts.push({ icon: 'crit', level: 'crit', label: 'FAN detenido (0 RPM)', category: 'fan' });
    return;
  }
  if (status === 'high_crit') {
    alerts.push({
      icon: 'crit',
      level: 'crit',
      label: `FAN crítico (${String(rpm)} RPM)`,
      category: 'fan'
    });
    return;
  }
  alerts.push({
    icon: status === 'high_warn' ? 'fan' : 'warn',
    level: 'warn',
    label:
      status === 'high_warn' ? `FAN alto (${String(rpm)} RPM)` : `FAN bajo (${String(rpm)} RPM)`,
    category: 'fan'
  });
}

export function getNodeAlerts(node: TopologyNode): NodeAlert[] {
  if (node.alert_mode === 'ignored') {
    if (node.is_intruder) {
      console.warn(
        `[nodeAlerts] Unexpected state: node '${node.id}' has is_intruder=true with alert_mode='ignored'`
      );
    }
    return [];
  }
  const isCritical = node.alert_mode === 'critical';
  const alerts: NodeAlert[] = [];
  if (node.is_intruder) {
    alerts.push({
      icon: 'intruder',
      level: 'crit',
      label: 'Intruso',
      category: 'intruder'
    });
  }
  if (node.type === 'camera') {
    if (isCritical && (node.status === 'down' || node.dropped)) {
      alerts.push({
        icon: 'offline',
        level: 'crit',
        label: 'Offline (Crítico)',
        category: 'offline'
      });
      return alerts;
    }
    if (node.dropped) {
      alerts.push({ icon: 'warn', level: 'warn', label: 'Camara caida', category: 'camera' });
    }
    return alerts;
  }
  if (node.status === 'down') {
    if (node.source === 'offline_retained' && !isCritical) {
      return alerts;
    }
    alerts.push({
      icon: 'offline',
      level: 'crit',
      label: isCritical ? 'Offline (Crítico)' : 'Offline',
      category: 'offline'
    });
  } else if (node.status === 'stale') {
    alerts.push({ icon: 'stale', level: 'warn', label: 'Sin actualizar', category: 'offline' });
  }
  pushDriveAlerts(node, alerts);
  if (node.type === 'nvr' && (node.cameras_dropped_count ?? 0) > 0) {
    alerts.push({
      icon: 'camera',
      level: 'warn',
      label: `${node.cameras_dropped_count} camara(s) caida(s)`,
      category: 'camera'
    });
  }
  pushResourceAlerts(node, alerts);
  pushFanAlerts(node, alerts);
  if (
    node.type === 'wifi_client' &&
    node.rssi !== null &&
    node.rssi !== undefined &&
    node.rssi <= WIFI_WEAK_RSSI_DBM
  ) {
    alerts.push({
      icon: 'wifi',
      level: 'warn',
      label: `Senal debil (${node.rssi} dBm)`,
      category: 'wifi'
    });
  }
  return alerts;
}
