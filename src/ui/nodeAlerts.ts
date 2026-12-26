/**
 * Threshold-based alert evaluation for topology nodes.
 */
import { fullestDisk } from '../shared/diskFormat.ts';
import {
  DEFAULT_THRESHOLDS,
  resolveThresholdsForKind,
  type MetricThresholds,
  type ThresholdsConfig
} from '../shared/thresholds.ts';
import {
  isReceptacleFull,
  PRINTER_PRIMARY_INK_COLORS,
  type TopologyNode
} from '../shared/types.ts';
import {
  formatDiskStatus,
  formatIpConflictText,
  formatPrinterErrorFlag,
  formatPrinterInkColor,
  formatSmartStatus
} from './detailLabels.ts';
import { resolveDeviceKind, type AlertIconKey } from './deviceIcons.ts';
import { evalFanStatus } from './metricThresholds.ts';

export type AlertCategory =
  | 'intruder'
  | 'ip_conflict'
  | 'offline'
  | 'temp'
  | 'disk'
  | 'cpu'
  | 'mem'
  | 'fan'
  | 'camera'
  | 'wifi'
  | 'printer';

export interface AlertCategoryMeta {
  readonly icon: AlertIconKey;
  readonly label: string;
}

export const ALERT_CATEGORY_META: ReadonlyMap<AlertCategory, AlertCategoryMeta> = new Map<
  AlertCategory,
  AlertCategoryMeta
>([
  ['intruder', { icon: 'intruder', label: 'Intruso' }],
  ['ip_conflict', { icon: 'ipConflict', label: 'Conflicto IP' }],
  ['offline', { icon: 'offline', label: 'Desconectado' }],
  ['temp', { icon: 'temp', label: 'Calor' }],
  ['disk', { icon: 'disk', label: 'Disco' }],
  ['cpu', { icon: 'cpu', label: 'CPU' }],
  ['mem', { icon: 'mem', label: 'RAM' }],
  ['fan', { icon: 'fan', label: 'Ventilador' }],
  ['camera', { icon: 'camera', label: 'Cámaras' }],
  ['wifi', { icon: 'wifi', label: 'Wi-Fi' }],
  ['printer', { icon: 'printerSupply', label: 'Impresora' }]
]);

export type AlertLevel = 'crit' | 'warn';

export interface NodeAlert {
  readonly icon: AlertIconKey;
  readonly level: AlertLevel;
  readonly label: string;
  readonly category: AlertCategory;
}

function pushIpConflictAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  if (!node.ip_conflicts?.length) return;
  for (const c of node.ip_conflicts) {
    alerts.push({
      icon: 'ipConflict',
      level: 'crit',
      label: `Conflicto IP ${formatIpConflictText(c)}`,
      category: 'ip_conflict'
    });
  }
}

function pushDriveAlerts(node: TopologyNode, th: MetricThresholds, alerts: NodeAlert[]): void {
  const hddStatus = node.hdd?.status;
  if (hddStatus && hddStatus !== 'ok' && hddStatus !== 'unknown') {
    alerts.push({
      icon: 'hddHealth',
      level: 'crit',
      label: `HDD ${formatDiskStatus(hddStatus)}`,
      category: 'disk'
    });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) {
    if (hddTemp >= th.hdd_temp.crit) {
      alerts.push({
        icon: 'hddTemp',
        level: 'crit',
        label: `HDD ${hddTemp}°C crítico`,
        category: 'temp'
      });
    } else if (hddTemp >= th.hdd_temp.warn) {
      alerts.push({
        icon: 'hddTemp',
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
        icon: 'hddHealth',
        level: 'crit',
        label: `HDD ${d.id} SMART ${formatSmartStatus(d.smart_status)}`,
        category: 'disk'
      });
    }
    if (
      d.reallocated_sectors !== null &&
      d.reallocated_sectors !== undefined &&
      d.reallocated_sectors > 0
    ) {
      alerts.push({
        icon: 'hddHealth',
        level: 'warn',
        label: `HDD ${d.id}: ${d.reallocated_sectors} sectores reasignados`,
        category: 'disk'
      });
    }
  }
}

function pushResourceAlerts(node: TopologyNode, th: MetricThresholds, alerts: NodeAlert[]): void {
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) {
    if (node.cpu_pct >= th.cpu.crit) {
      alerts.push({ icon: 'cpu', level: 'crit', label: `CPU ${node.cpu_pct}%`, category: 'cpu' });
    } else if (node.cpu_pct >= th.cpu.warn) {
      alerts.push({ icon: 'cpu', level: 'warn', label: `CPU ${node.cpu_pct}%`, category: 'cpu' });
    }
  }
  if (node.mem_used_pct !== null && node.mem_used_pct !== undefined) {
    if (node.mem_used_pct >= th.mem.crit) {
      alerts.push({
        icon: 'mem',
        level: 'crit',
        label: `RAM ${node.mem_used_pct}%`,
        category: 'mem'
      });
    } else if (node.mem_used_pct >= th.mem.warn) {
      alerts.push({
        icon: 'mem',
        level: 'warn',
        label: `RAM ${node.mem_used_pct}%`,
        category: 'mem'
      });
    }
  }
  if (node.temp_c !== null && node.temp_c !== undefined) {
    if (node.temp_c >= th.temp.crit) {
      alerts.push({
        icon: 'heat',
        level: 'crit',
        label: `Temp ${node.temp_c}°C`,
        category: 'temp'
      });
    } else if (node.temp_c >= th.temp.warn) {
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
    if (node.storage_used_pct >= th.disk.crit) {
      alerts.push({
        icon: 'disk',
        level: 'crit',
        label: `Disco${suffix} ${node.storage_used_pct}%`,
        category: 'disk'
      });
    } else if (node.storage_used_pct >= th.disk.warn) {
      alerts.push({
        icon: 'disk',
        level: 'warn',
        label: `Disco${suffix} ${node.storage_used_pct}%`,
        category: 'disk'
      });
    }
  }
}

function pushFanAlerts(node: TopologyNode, th: MetricThresholds, alerts: NodeAlert[]): void {
  const rpm = node.fan_rpm;
  if (rpm === null || rpm === undefined) return;
  const status = evalFanStatus(rpm, th.fan);
  if (status === null || status === 'ok') return;
  if (status === 'stopped') {
    alerts.push({
      icon: 'fanStopped',
      level: 'crit',
      label: 'Ventilador detenido (0 RPM)',
      category: 'fan'
    });
    return;
  }
  if (status === 'high_crit') {
    alerts.push({
      icon: 'fan',
      level: 'crit',
      label: `Ventilador crítico (${String(rpm)} RPM)`,
      category: 'fan'
    });
    return;
  }
  alerts.push({
    icon: 'fan',
    level: 'warn',
    label:
      status === 'high_warn'
        ? `Ventilador alto (${String(rpm)} RPM)`
        : `Ventilador bajo (${String(rpm)} RPM)`,
    category: 'fan'
  });
}

export function getNodeAlerts(
  node: TopologyNode,
  thresholdsConfig?: ThresholdsConfig
): NodeAlert[] {
  if (node.alert_mode === 'ignored') {
    if (node.is_intruder) {
      console.warn(
        `[nodeAlerts] Unexpected state: node '${node.id}' has is_intruder=true with alert_mode='ignored'`
      );
    }
    return [];
  }
  const th = resolveThresholdsForKind(
    resolveDeviceKind(node),
    thresholdsConfig ?? DEFAULT_THRESHOLDS
  );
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
  pushIpConflictAlerts(node, alerts);
  if (node.type === 'camera') {
    if (isCritical && (node.status === 'down' || node.dropped)) {
      alerts.push({
        icon: 'offline',
        level: 'crit',
        label: 'Desconectado (Crítico)',
        category: 'offline'
      });
      return alerts;
    }
    if (node.dropped) {
      alerts.push({ icon: 'camera', level: 'warn', label: 'Cámara caída', category: 'camera' });
    }
    return alerts;
  }
  if (node.status === 'down' || (isCritical && node.status === 'arp')) {
    if (node.source === 'offline_retained' && !isCritical) {
      return alerts;
    }
    alerts.push({
      icon: 'offline',
      level: 'crit',
      label: isCritical ? 'Desconectado (Crítico)' : 'Desconectado',
      category: 'offline'
    });
  } else if (node.status === 'stale') {
    alerts.push({ icon: 'stale', level: 'warn', label: 'Sin actualizar', category: 'offline' });
  }
  pushDriveAlerts(node, th, alerts);
  if (node.type === 'nvr' && (node.cameras_dropped_count ?? 0) > 0) {
    alerts.push({
      icon: 'camera',
      level: 'warn',
      label: `${node.cameras_dropped_count} cámara(s) caída(s)`,
      category: 'camera'
    });
  }
  pushResourceAlerts(node, th, alerts);
  pushFanAlerts(node, th, alerts);
  pushPrinterAlerts(node, th, alerts);
  if (
    node.type === 'wifi_client' &&
    node.rssi !== null &&
    node.rssi !== undefined &&
    node.rssi <= th.wifi_weak_rssi
  ) {
    alerts.push({
      icon: 'wifi',
      level: 'warn',
      label: `Señal débil (${node.rssi} dBm)`,
      category: 'wifi'
    });
  }
  return alerts;
}

const PRINTER_CRIT_FLAGS = new Set([
  'jammed',
  'noPaper',
  'noToner',
  'doorOpen',
  'serviceRequested',
  'inputTrayEmpty',
  'markerSupplyMissing'
]);

const PRINTER_WARN_FLAGS = new Set([
  'lowPaper',
  'lowToner',
  'outputNearFull',
  'outputFull',
  'overduePreventiveMaint',
  'inputTrayMissing',
  'outputTrayMissing'
]);

interface InkAlertEntry {
  readonly alert: NodeAlert;
  readonly levelPct: number | null;
}

function setInkAlert(
  inkAlerts: Map<string, InkAlertEntry>,
  colorKey: string,
  next: NodeAlert,
  levelPct: number | null
): void {
  const prev = inkAlerts.get(colorKey);
  if (!prev) {
    inkAlerts.set(colorKey, { alert: next, levelPct });
    return;
  }
  const prevRank = prev.alert.level === 'crit' ? 2 : 1;
  const nextRank = next.level === 'crit' ? 2 : 1;
  if (nextRank > prevRank) {
    inkAlerts.set(colorKey, { alert: next, levelPct });
    return;
  }
  if (nextRank !== prevRank) return;
  if (levelPct !== null && (prev.levelPct === null || levelPct < prev.levelPct)) {
    inkAlerts.set(colorKey, { alert: next, levelPct });
  }
}

function buildConsumedSupplyAlert(
  s: NonNullable<TopologyNode['printer']>['supplies'][number],
  th: MetricThresholds
): NodeAlert | null {
  const isCrit =
    s.raw_level === 0 || (s.level_pct !== null && s.level_pct <= th.printer_supply.crit);
  const isWarn = !isCrit && s.level_pct !== null && s.level_pct <= th.printer_supply.warn;
  if (!isCrit && !isWarn) return null;
  const pctText = s.level_pct !== null ? ` (${String(s.level_pct)}%)` : '';
  return {
    icon: 'printerSupply',
    level: isCrit ? 'crit' : 'warn',
    label: isCrit ? `${s.name} agotado${pctText}` : `${s.name} bajo${pctText}`,
    category: 'printer'
  };
}

function pushBrotherInkAlerts(
  brother: NonNullable<TopologyNode['printer']>['brother'],
  inkAlerts: Map<string, InkAlertEntry>
): void {
  if (!brother) return;
  for (const color of PRINTER_PRIMARY_INK_COLORS) {
    if (brother.ink_ok_by_color[color] !== false) continue;
    setInkAlert(
      inkAlerts,
      `ink:${color}`,
      {
        icon: 'printerSupply',
        level: 'crit',
        label: `Tinta ${formatPrinterInkColor(color)} agotada`,
        category: 'printer'
      },
      null
    );
  }
}

function collectPrinterInkAlerts(
  p: NonNullable<TopologyNode['printer']>,
  th: MetricThresholds,
  alerts: NodeAlert[]
): { hasInkCrit: boolean; hasInkWarn: boolean } {
  const inkAlerts = new Map<string, InkAlertEntry>();
  for (const s of p.supplies) {
    if (s.supply_class === 'receptacle') {
      if (isReceptacleFull(s)) {
        alerts.push({
          icon: 'printerSupply',
          level: 'crit',
          label: `${s.name} lleno`,
          category: 'printer'
        });
      }
      continue;
    }
    if (s.supply_class !== 'consumed') continue;
    const alert = buildConsumedSupplyAlert(s, th);
    if (!alert) continue;
    if (s.color !== 'other') setInkAlert(inkAlerts, `ink:${s.color}`, alert, s.level_pct);
    else alerts.push(alert);
  }
  pushBrotherInkAlerts(p.brother, inkAlerts);
  let hasInkCrit = false;
  let hasInkWarn = false;
  for (const entry of inkAlerts.values()) {
    if (entry.alert.level === 'crit') hasInkCrit = true;
    else hasInkWarn = true;
    alerts.push(entry.alert);
  }
  return { hasInkCrit, hasInkWarn };
}

function pushPrinterFlagAlerts(
  p: NonNullable<TopologyNode['printer']>,
  inkState: { readonly hasInkCrit: boolean; readonly hasInkWarn: boolean },
  alerts: NodeAlert[]
): void {
  const { hasInkCrit, hasInkWarn } = inkState;
  const hasDoorOpenFlag = p.error_flags.includes('doorOpen');
  for (const flag of p.error_flags) {
    if (flag === 'offline') continue;
    if (flag === 'noToner' && hasInkCrit) continue;
    if (flag === 'lowToner' && (hasInkCrit || hasInkWarn)) continue;
    if (PRINTER_CRIT_FLAGS.has(flag)) {
      alerts.push({
        icon: 'printerSupply',
        level: 'crit',
        label: formatPrinterErrorFlag(flag),
        category: 'printer'
      });
    } else if (PRINTER_WARN_FLAGS.has(flag)) {
      alerts.push({
        icon: 'printerSupply',
        level: 'warn',
        label: formatPrinterErrorFlag(flag),
        category: 'printer'
      });
    }
  }
  if (!hasDoorOpenFlag) {
    for (const c of p.covers) {
      if (c.status === 'open' || c.status === 'interlockOpen') {
        alerts.push({
          icon: 'printerSupply',
          level: 'crit',
          label: `Tapa abierta (${c.descr})`,
          category: 'printer'
        });
        break;
      }
    }
  }
}

function pushPrinterAlertTableEntries(
  p: NonNullable<TopologyNode['printer']>,
  alerts: NodeAlert[]
): void {
  for (const entry of p.alerts) {
    if (entry.severity === 'critical') {
      alerts.push({
        icon: 'printerSupply',
        level: 'crit',
        label: entry.description || 'Alerta crítica de impresora',
        category: 'printer'
      });
    } else if (entry.severity === 'warning' || entry.severity === 'warningBinaryChangeEvent') {
      alerts.push({
        icon: 'printerSupply',
        level: 'warn',
        label: entry.description || 'Advertencia de impresora',
        category: 'printer'
      });
    }
  }
}

function pushPrinterAlerts(node: TopologyNode, th: MetricThresholds, alerts: NodeAlert[]): void {
  if (!('printer' in node) || !node.printer) return;
  const p = node.printer;
  const inkState = collectPrinterInkAlerts(p, th, alerts);
  pushPrinterFlagAlerts(p, inkState, alerts);
  pushPrinterAlertTableEntries(p, alerts);
}
