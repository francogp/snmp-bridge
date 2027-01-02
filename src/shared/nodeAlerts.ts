/**
 * Threshold-based alert evaluation and connectivity state resolution for topology nodes.
 * Shared single source of truth for both the topology UI and the Telegram evaluator.
 */
import {
  formatDiskStatus,
  formatIpConflictText,
  formatPrinterErrorFlag,
  formatPrinterInkColor,
  formatSmartStatus
} from './alertLabels.ts';
import { type AlertCategory, type AlertLevel, hasValidRssi } from './alertRegistry.ts';
import { type AlertIconKey, resolveDeviceKind } from './deviceKindResolver.ts';
import { fullestDisk } from './diskFormat.ts';
import { formatLabelDriftText } from './labelDrift.ts';
import { formatLinkQualitySummary, isWirelessInterfaceName } from './linkQuality.ts';
import {
  DEFAULT_THRESHOLDS,
  evalFanStatus,
  type MetricThresholds,
  resolveThresholdsForKind,
  type ThresholdsConfig
} from './thresholds.ts';
import {
  isReceptacleFull,
  isRetainedOfflineSource,
  type PortQualityMetrics,
  PRINTER_PRIMARY_INK_COLORS,
  type TopologyNode
} from './types.ts';
import { VAULT_PROTOCOL_LABELS_ES } from './vault.ts';

export type { AlertCategory, AlertLevel };
export type ConnectivityState = 'online' | 'offline' | 'stale' | 'inactive';

export interface NodeAlert {
  readonly icon: AlertIconKey;
  readonly level: AlertLevel;
  readonly label: string;
  readonly category: AlertCategory;
  readonly signalKey: string;
}

export function resolveConnectivityState(node: TopologyNode): ConnectivityState {
  if (node.type === 'camera') {
    if (node.status === 'up') return 'online';
    if (node.dropped === true || node.alert_mode === 'critical') return 'offline';
    return 'inactive';
  }
  if (
    node.status === 'down' ||
    isRetainedOfflineSource(node.source) ||
    (node.alert_mode === 'critical' && node.status === 'arp')
  ) {
    return 'offline';
  }
  if (node.status === 'stale') return 'stale';
  return 'online';
}

function pushIpConflictAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  if (!node.ip_conflicts?.length) return;
  for (const c of node.ip_conflicts) {
    alerts.push({
      icon: 'ipConflict',
      level: 'crit',
      label: `Conflicto IP ${formatIpConflictText(c)}`,
      category: 'ip_conflict',
      signalKey: `ip_conflict:${c.ip}`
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
      category: 'hdd_health',
      signalKey: 'hdd_health:health'
    });
  }
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) {
    if (hddTemp >= th.hdd_temp.crit) {
      alerts.push({
        icon: 'hddTemp',
        level: 'crit',
        label: `HDD ${hddTemp}°C crítico`,
        category: 'hdd_temp',
        signalKey: 'hdd_temp:hdd'
      });
    } else if (hddTemp >= th.hdd_temp.warn) {
      alerts.push({
        icon: 'hddTemp',
        level: 'warn',
        label: `HDD ${hddTemp}°C alto`,
        category: 'hdd_temp',
        signalKey: 'hdd_temp:hdd'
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
        category: 'hdd_health',
        signalKey: `hdd_health:smart:${d.id}`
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
        category: 'hdd_health',
        signalKey: `hdd_health:reallocated:${d.id}`
      });
    }
  }
}

function pushResourceAlerts(node: TopologyNode, th: MetricThresholds, alerts: NodeAlert[]): void {
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) {
    if (node.cpu_pct >= th.cpu.crit) {
      alerts.push({
        icon: 'cpu',
        level: 'crit',
        label: `CPU ${node.cpu_pct}%`,
        category: 'cpu',
        signalKey: 'cpu'
      });
    } else if (node.cpu_pct >= th.cpu.warn) {
      alerts.push({
        icon: 'cpu',
        level: 'warn',
        label: `CPU ${node.cpu_pct}%`,
        category: 'cpu',
        signalKey: 'cpu'
      });
    }
  }
  if (node.mem_used_pct !== null && node.mem_used_pct !== undefined) {
    if (node.mem_used_pct >= th.mem.crit) {
      alerts.push({
        icon: 'mem',
        level: 'crit',
        label: `RAM ${node.mem_used_pct}%`,
        category: 'mem',
        signalKey: 'mem'
      });
    } else if (node.mem_used_pct >= th.mem.warn) {
      alerts.push({
        icon: 'mem',
        level: 'warn',
        label: `RAM ${node.mem_used_pct}%`,
        category: 'mem',
        signalKey: 'mem'
      });
    }
  }
  if (node.temp_c !== null && node.temp_c !== undefined) {
    if (node.temp_c >= th.temp.crit) {
      alerts.push({
        icon: 'heat',
        level: 'crit',
        label: `Temp ${node.temp_c}°C`,
        category: 'temp',
        signalKey: 'temp:cpu'
      });
    } else if (node.temp_c >= th.temp.warn) {
      alerts.push({
        icon: 'temp',
        level: 'warn',
        label: `Temp ${node.temp_c}°C`,
        category: 'temp',
        signalKey: 'temp:cpu'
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
        category: 'disk',
        signalKey: 'disk:space'
      });
    } else if (node.storage_used_pct >= th.disk.warn) {
      alerts.push({
        icon: 'disk',
        level: 'warn',
        label: `Disco${suffix} ${node.storage_used_pct}%`,
        category: 'disk',
        signalKey: 'disk:space'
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
      category: 'fan',
      signalKey: 'fan'
    });
    return;
  }
  if (status === 'high_crit') {
    alerts.push({
      icon: 'fan',
      level: 'crit',
      label: `Ventilador crítico (${String(rpm)} RPM)`,
      category: 'fan',
      signalKey: 'fan'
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
    category: 'fan',
    signalKey: 'fan'
  });
}

function pushWifiAlerts(node: TopologyNode, th: MetricThresholds, alerts: NodeAlert[]): void {
  const isAp = node.type === 'ap';
  const isWifiTarget =
    node.type === 'wifi_client' ||
    isAp ||
    (node.type === 'host' && node.rssi !== null && node.rssi !== undefined);
  if (!isWifiTarget || (!isAp && node.band === 'wired')) return;
  if (!hasValidRssi(node.rssi)) return;
  if (node.rssi <= th.wifi_rssi.crit) {
    alerts.push({
      icon: 'wifi',
      level: 'crit',
      label: isAp
        ? `Señal backhaul crítica (${node.rssi} dBm)`
        : `Señal crítica (${node.rssi} dBm)`,
      category: 'wifi',
      signalKey: 'wifi'
    });
  } else if (node.rssi <= th.wifi_rssi.warn) {
    alerts.push({
      icon: 'wifi',
      level: 'warn',
      label: isAp ? `Señal backhaul débil (${node.rssi} dBm)` : `Señal débil (${node.rssi} dBm)`,
      category: 'wifi',
      signalKey: 'wifi'
    });
  }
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
      category: 'intruder',
      signalKey: 'intruder'
    });
  }
  if (node.host_description_changed) {
    const approved = node.approved_host_description?.trim() ?? '';
    const current = node.host_description?.trim() ?? '';
    const label = current
      ? `Descripción modificada: "${approved}" → "${current}"`
      : `Descripción eliminada (era "${approved}")`;
    alerts.push({
      icon: 'intruder',
      level: 'crit',
      label,
      category: 'intruder',
      signalKey: 'host_description_changed'
    });
  }
  pushIpConflictAlerts(node, alerts);
  if (node.type === 'camera') {
    if (isCritical && (node.status === 'down' || node.dropped)) {
      alerts.push({
        icon: 'offline',
        level: 'crit',
        label: 'Desconectado (Crítico)',
        category: 'offline',
        signalKey: 'offline'
      });
      return alerts;
    }
    if (node.dropped) {
      alerts.push({
        icon: 'camera',
        level: 'warn',
        label: 'Cámara caída',
        category: 'camera',
        signalKey: 'camera:dropped'
      });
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
      category: 'offline',
      signalKey: 'offline'
    });
  } else if (node.status === 'stale') {
    alerts.push({
      icon: 'stale',
      level: 'warn',
      label: 'Sin actualizar',
      category: 'offline',
      signalKey: 'offline:stale'
    });
  }
  pushDriveAlerts(node, th, alerts);
  if (node.type === 'nvr' && (node.cameras_dropped_count ?? 0) > 0) {
    alerts.push({
      icon: 'camera',
      level: 'warn',
      label: `${node.cameras_dropped_count} cámara(s) caída(s)`,
      category: 'camera',
      signalKey: 'camera:nvr'
    });
  }
  pushResourceAlerts(node, th, alerts);
  pushFanAlerts(node, th, alerts);
  pushPrinterAlerts(node, th, alerts);
  pushWifiAlerts(node, th, alerts);
  pushLinkQualityAlerts(node, alerts);
  pushLabelDriftAlert(node, isCritical, alerts);
  pushMissingProtocolAlerts(node, alerts);
  return alerts;
}

function pushMissingProtocolAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  if (node.status !== 'up' || !node.missing_protocols?.length) return;
  for (const proto of node.missing_protocols) {
    alerts.push({
      icon: 'warn',
      level: 'crit',
      label: `Protocolo sin respuesta: ${VAULT_PROTOCOL_LABELS_ES[proto]}`,
      category: 'protocol_missing',
      signalKey: `protocol_missing:${proto}`
    });
  }
}

const PRINTER_SUPPLY_FLAGS = new Set(['noToner', 'lowToner', 'markerSupplyMissing']);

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
  const signalKey =
    s.color !== 'other' ? `printer_supply:ink:${s.color}` : `printer_supply:supply:${s.key}`;
  return {
    icon: 'printerSupply',
    level: isCrit ? 'crit' : 'warn',
    label: isCrit ? `${s.name} agotado${pctText}` : `${s.name} bajo${pctText}`,
    category: 'printer_supply',
    signalKey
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
        category: 'printer_supply',
        signalKey: `printer_supply:ink:${color}`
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
          category: 'printer_supply',
          signalKey: `printer_supply:receptacle:${s.key}`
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
    const cat = PRINTER_SUPPLY_FLAGS.has(flag) ? 'printer_supply' : 'printer_fault';
    const icon = cat === 'printer_supply' ? 'printerSupply' : 'printerFault';
    if (PRINTER_CRIT_FLAGS.has(flag)) {
      alerts.push({
        icon,
        level: 'crit',
        label: formatPrinterErrorFlag(flag),
        category: cat,
        signalKey: `${cat}:flag:${flag}`
      });
    } else if (PRINTER_WARN_FLAGS.has(flag)) {
      alerts.push({
        icon,
        level: 'warn',
        label: formatPrinterErrorFlag(flag),
        category: cat,
        signalKey: `${cat}:flag:${flag}`
      });
    }
  }
  if (!hasDoorOpenFlag) {
    for (const c of p.covers) {
      if (c.status === 'open' || c.status === 'interlockOpen') {
        alerts.push({
          icon: 'printerFault',
          level: 'crit',
          label: `Tapa abierta (${c.descr})`,
          category: 'printer_fault',
          signalKey: 'printer_fault:cover'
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
        icon: 'printerFault',
        level: 'crit',
        label: entry.description || 'Alerta crítica de impresora',
        category: 'printer_fault',
        signalKey: `printer_fault:table:${String(entry.index)}`
      });
    } else if (entry.severity === 'warning' || entry.severity === 'warningBinaryChangeEvent') {
      alerts.push({
        icon: 'printerFault',
        level: 'warn',
        label: entry.description || 'Advertencia de impresora',
        category: 'printer_fault',
        signalKey: `printer_fault:table:${String(entry.index)}`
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

const PORT_ALIAS_SUFFIX_RE = /\s*\([^)]*\)/g;

interface PortQualityAlertEntry {
  readonly displayName: string;
  readonly canonicalPort: string;
  readonly quality: PortQualityMetrics | undefined;
}

function stripLinkPortAlias(rawPort: string): string {
  return rawPort.replace(PORT_ALIAS_SUFFIX_RE, '').trim() || rawPort;
}

function pushPortQualityAlert(
  entry: PortQualityAlertEntry,
  alerts: NodeAlert[],
  seenIdx: Map<string, number>
): void {
  const { displayName, canonicalPort, quality: q } = entry;
  if (!q || q.quality === 'ok') return;
  if (q.medium === 'wireless' || isWirelessInterfaceName(canonicalPort)) return;
  const summary = formatLinkQualitySummary(q);
  const signalKey = `link_quality:${canonicalPort}`;
  const nextAlert: NodeAlert = {
    icon: 'linkQuality',
    level: q.quality,
    label: summary
      ? `Calidad de enlace degradada en ${displayName} (${summary})`
      : `Calidad de enlace degradada en ${displayName}`,
    category: 'link_quality',
    signalKey
  };
  const prevIdx = seenIdx.get(signalKey);
  if (prevIdx !== undefined) {
    if (q.quality === 'crit' && alerts[prevIdx]?.level === 'warn') {
      alerts[prevIdx] = nextAlert;
    }
    return;
  }
  seenIdx.set(signalKey, alerts.length);
  alerts.push(nextAlert);
}

function pushLabelDriftAlert(node: TopologyNode, isCritical: boolean, alerts: NodeAlert[]): void {
  const drift = node.label_drift;
  if (!drift || node.ignore_label_drift) return;
  alerts.push({
    icon: 'labelDrift',
    level: isCritical ? 'crit' : 'warn',
    label: formatLabelDriftText(drift),
    category: 'label_drift',
    signalKey: 'label_drift'
  });
}

function pushLinkQualityAlerts(node: TopologyNode, alerts: NodeAlert[]): void {
  const seenIdx = new Map<string, number>();
  if (node.type === 'switch') {
    for (const p of node.details?.ports ?? []) {
      const displayName = p.display || p.port;
      const rawPort = p.port || displayName;
      const canonicalPort = stripLinkPortAlias(rawPort);
      pushPortQualityAlert({ displayName, canonicalPort, quality: p.quality }, alerts, seenIdx);
    }
    return;
  }
  if (node.type === 'router') {
    for (const iface of node.details?.interfaces ?? []) {
      const canonicalPort = stripLinkPortAlias(iface.name);
      pushPortQualityAlert(
        { displayName: iface.name, canonicalPort, quality: iface.quality },
        alerts,
        seenIdx
      );
    }
  }
}
