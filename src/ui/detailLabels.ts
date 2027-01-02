/**
 * Pure, DOM-free Spanish presentation label formatters for topology domain values.
 * Keeps backend, API, and SQLite domain identifiers strictly untouched.
 */
import {
  DISK_STATUS_LABELS,
  formatDiskStatus,
  formatIpConflictReason,
  formatIpConflictText,
  formatPrinterErrorFlag,
  formatPrinterInkColor,
  formatSmartStatus,
  humanizeFallback,
  SMART_STATUS_LABELS
} from '../shared/alertLabels.ts';
import { formatLinkQualitySummary } from '../shared/linkQuality.ts';
import type { SettingSource } from '../shared/thresholds.ts';
import {
  type AnchoredPortInfo,
  type HubKind,
  isReceptacleFull,
  type LinkQualityLevel,
  type MloStatus,
  type PortQualityMetrics,
  type NodeStatus,
  type PrinterAlertSeverity,
  type PrinterCoverStatus,
  type PrinterHrStatus,
  type PrinterSupply,
  type PrinterSupplyKind,
  type PrinterSupplyState,
  type WifiBand,
  type WolUiState
} from '../shared/types.ts';

export {
  formatDiskStatus,
  formatIpConflictReason,
  formatIpConflictText,
  formatPrinterErrorFlag,
  formatPrinterInkColor,
  formatSmartStatus,
  humanizeFallback
};

const NODE_STATUS_LABELS: Readonly<Record<NodeStatus, string>> = {
  up: 'En línea',
  down: 'Desconectado',
  stale: 'Sin respuesta reciente',
  arp: 'En caché ARP (sin confirmar)'
};

const WIFI_BAND_LABELS: Readonly<Record<WifiBand, string>> = {
  '2.4G': 'Wi-Fi 2,4 GHz',
  '5G': 'Wi-Fi 5 GHz',
  '6G': 'Wi-Fi 6 GHz',
  wired: 'Cableado',
  backhaul: 'Backhaul Mesh',
  unknown: 'Desconocida'
};

const PORT_STATUS_LABELS: Readonly<Record<AnchoredPortInfo['port_status'], string>> = {
  up: 'Activo',
  down: 'Caído',
  unknown: 'Desconocido'
};

const SETTING_SOURCE_LABELS: Readonly<Record<SettingSource, string>> = {
  db: 'UI / DB',
  env: '.env',
  default: 'Predeterminado'
};

const HUB_KIND_LABELS: Readonly<Record<HubKind, string>> = {
  virtual_host: 'Hipervisor / VMs',
  multi_nic: 'Multi-interfaz',
  hub: 'No administrable',
  pending: 'Escaneando…'
};

const WOL_UI_STATE_LABELS: Readonly<Record<WolUiState, string>> = {
  idle: 'Listo',
  sending: 'Enviando paquete mágico…',
  waking: 'Despertando equipo…',
  online: 'En línea',
  timeout: 'Sin respuesta (tiempo agotado)',
  error: 'Error al enviar Wake-on-LAN'
};

const SOURCE_EXACT_LABELS: ReadonlyMap<string, string> = new Map([
  ['offline_retained', 'Retenido (desconectado)'],
  ['critical_retained', 'Retenido (crítico desconectado)'],
  ['arp_fallback', 'Solo caché ARP'],
  ['sensor_arp', 'Sensor pasivo (L2 / ARP)'],
  ['arp', 'Caché ARP'],
  ['fdb', 'Tabla de puertos (switch)'],
  ['fdb+arp', 'Tabla de puertos + ARP'],
  ['fdb+arp+snmpv3', 'Tabla de puertos + ARP + SNMPv3'],
  ['fdb+arp+snmpv2c', 'Tabla de puertos + ARP + SNMPv2c'],
  ['fdb+arp+snmpv1', 'Tabla de puertos + ARP + SNMPv1'],
  ['fdb+arp+win_exporter', 'Tabla de puertos + ARP + Windows Exporter'],
  ['fdb+arp+node_exporter', 'Tabla de puertos + ARP + Linux Exporter'],
  ['arp+snmpv3', 'Caché ARP + SNMPv3'],
  ['arp+snmpv2c', 'Caché ARP + SNMPv2c'],
  ['arp+snmpv1', 'Caché ARP + SNMPv1'],
  ['arp+win_exporter', 'Caché ARP + Windows Exporter'],
  ['arp+node_exporter', 'Caché ARP + Linux Exporter'],
  ['anchored_wol', 'Puerto anclado (Wake-on-LAN)'],
  ['anchored+arp', 'Puerto anclado + ARP'],
  ['anchored+snmpv3', 'Puerto anclado + SNMPv3'],
  ['anchored+snmpv2c', 'Puerto anclado + SNMPv2c'],
  ['anchored+snmpv1', 'Puerto anclado + SNMPv1'],
  ['anchored+win_exporter', 'Puerto anclado + Windows Exporter'],
  ['anchored+node_exporter', 'Puerto anclado + Linux Exporter'],
  ['wifi+win_exporter', 'Wi-Fi + Windows Exporter'],
  ['wifi+node_exporter', 'Wi-Fi + Linux Exporter'],
  ['wifi+snmpv3', 'Wi-Fi + SNMPv3'],
  ['wifi+snmpv2c', 'Wi-Fi + SNMPv2c'],
  ['wifi+snmpv1', 'Wi-Fi + SNMPv1']
]);

const SOURCE_TOKEN_LABELS: ReadonlyMap<string, string> = new Map([
  ['fdb', 'Tabla de puertos'],
  ['arp', 'ARP'],
  ['snmpv1', 'SNMPv1'],
  ['snmpv2c', 'SNMPv2c'],
  ['snmpv3', 'SNMPv3'],
  ['win_exporter', 'Windows Exporter'],
  ['node_exporter', 'Linux Exporter'],
  ['anchored', 'Puerto anclado'],
  ['wifi', 'Wi-Fi'],
  ['wol', 'Wake-on-LAN']
]);

const SYNTHETIC_LINK_LABELS: ReadonlyMap<string, string> = new Map([
  ['win_exporter', 'Windows Exporter'],
  ['node_exporter', 'Linux Exporter'],
  ['wired', 'Cableado'],
  ['unknown', 'Desconocido']
]);

const HEALTHY_LABEL = 'Saludable';

const DUPLEX_LABELS: ReadonlyMap<string, string> = new Map([
  ['full', 'Completo'],
  ['half', 'Medio'],
  ['auto', 'Automático'],
  ['unknown', 'Desconocido']
]);

export function buildTechnicalHint(
  raw: string | null | undefined,
  display: string
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.toLowerCase() !== display.trim().toLowerCase()
    ? `Valor técnico: ${trimmed}`
    : undefined;
}

export function formatNodeStatus(status: NodeStatus): string {
  return NODE_STATUS_LABELS[status];
}

export function formatNodeSource(source: string): string {
  const key = source.trim().toLowerCase();
  const exact = SOURCE_EXACT_LABELS.get(key);
  if (exact) return exact;
  if (key.includes('+')) {
    return key
      .split('+')
      .map((tok) => {
        const clean = tok.trim();
        return SOURCE_TOKEN_LABELS.get(clean) ?? humanizeFallback(clean);
      })
      .join(' + ');
  }
  return SOURCE_TOKEN_LABELS.get(key) ?? humanizeFallback(source);
}

export function formatSyntheticLinkLabel(label: string): string {
  const key = label.trim().toLowerCase();
  return SYNTHETIC_LINK_LABELS.get(key) ?? label;
}

export function formatWifiBand(band: WifiBand): string {
  return WIFI_BAND_LABELS[band];
}

export function isHealthyDiskStatus(status: string | null | undefined): boolean {
  return status ? DISK_STATUS_LABELS.get(status.trim().toLowerCase()) === HEALTHY_LABEL : false;
}

export function isHealthySmartStatus(status: string | null | undefined): boolean {
  return status ? SMART_STATUS_LABELS.get(status.trim().toLowerCase()) === HEALTHY_LABEL : false;
}

export function formatPortStatus(status: string, isUplink?: boolean): string {
  if (isUplink === true) return 'Uplink';
  const key = status.trim().toLowerCase();
  if (key === 'up' || key === 'down' || key === 'unknown') {
    return PORT_STATUS_LABELS[key];
  }
  return humanizeFallback(status);
}

export function formatDuplex(duplex: string): string {
  const key = duplex.trim().toLowerCase();
  return DUPLEX_LABELS.get(key) ?? humanizeFallback(duplex);
}

export function formatCameraStatus(opts: { online: boolean; dropped?: boolean }): string {
  if (opts.online) return 'En línea';
  if (opts.dropped) return 'Caída';
  return 'Sin uso';
}

export function formatMloStatus(mlo: MloStatus): string {
  return `2,4 GHz ${mlo.mlo_2g ? 'Activo' : 'Inactivo'} · 5 GHz ${mlo.mlo_5g ? 'Activo' : 'Inactivo'}`;
}

export function formatReallocatedSectors(count: number): string {
  return count === 1 ? '1 sector reasignado' : `${String(count)} sectores reasignados`;
}

export function formatSettingSource(source: SettingSource): string {
  return SETTING_SOURCE_LABELS[source];
}

export function formatHubKind(kind: HubKind): string {
  return HUB_KIND_LABELS[kind];
}

export function formatWolUiState(state: WolUiState): string {
  return WOL_UI_STATE_LABELS[state];
}

const SPEED_GBPS_BASE = 1000;

function formatLinkSpeedLabel(speedMbps: number | null | undefined): string {
  if (typeof speedMbps !== 'number' || !Number.isFinite(speedMbps) || speedMbps <= 0) return '';
  if (speedMbps >= SPEED_GBPS_BASE) {
    return `${(speedMbps / SPEED_GBPS_BASE).toFixed(1).replace(/\.0$/, '')} Gbps`;
  }
  return `${String(Math.round(speedMbps))} Mbps`;
}

export function formatPortQualityTooltip(
  q: PortQualityMetrics | undefined,
  speedMbps?: number | null
): string {
  const parts: string[] = [];
  const speedLabel = formatLinkSpeedLabel(speedMbps);
  if (speedLabel) parts.push(speedLabel);
  if (q) {
    const summary = formatLinkQualitySummary(q);
    if (summary) parts.push(summary);
    if (q.optical) {
      if (q.optical.rx_dbm !== null || q.optical.tx_dbm !== null) {
        parts.push(`Óptica RX ${q.optical.rx_dbm ?? '-'} / TX ${q.optical.tx_dbm ?? '-'} dBm`);
      }
      if (q.optical.temp_c !== null) {
        parts.push(`Temp SFP ${String(Math.round(q.optical.temp_c))} °C`);
      }
    }
    if (q.in_err_per_min !== null || q.out_err_per_min !== null) {
      parts.push(`Errores ${q.in_err_per_min ?? 0} / ${q.out_err_per_min ?? 0} err/min`);
    }
    if (q.duplex !== 'unknown') parts.push(`Dúplex ${formatDuplex(q.duplex)}`);
    if ((q.flaps_1h ?? 0) > 0 && !summary.includes('flaps/1h')) {
      parts.push(`${String(q.flaps_1h)} flaps/1h`);
    }
  }
  return parts.join(' · ');
}

export function formatPortHealthCell(q: PortQualityMetrics | undefined): {
  readonly text: string;
  readonly level: LinkQualityLevel;
  readonly tooltip: string;
} {
  if (!q) return { text: '—', level: 'ok', tooltip: '' };
  const summary = formatLinkQualitySummary(q);
  const optText =
    q.optical && (q.optical.rx_dbm !== null || q.optical.tx_dbm !== null)
      ? `${q.optical.rx_dbm ?? '-'} / ${q.optical.tx_dbm ?? '-'} dBm${
          q.optical.temp_c !== null ? ` · ${String(Math.round(q.optical.temp_c))} °C` : ''
        }`
      : '';
  const text = summary || optText || (q.quality === 'ok' ? 'OK' : q.quality.toUpperCase());
  return { text, level: q.quality, tooltip: formatPortQualityTooltip(q) };
}

const PRINTER_HR_STATUS_LABELS: Readonly<Record<PrinterHrStatus, string>> = {
  other: 'Otro',
  unknown: 'Desconocido',
  idle: 'Listo',
  printing: 'Imprimiendo',
  warmup: 'Calentando'
};

const PRINTER_SUPPLY_KIND_LABELS: Readonly<Record<PrinterSupplyKind, string>> = {
  toner: 'Tóner',
  ink: 'Tinta',
  drum: 'Tambor',
  fuser: 'Fusor',
  waste: 'Depósito residual',
  maintenance: 'Mantenimiento',
  other: 'Otro'
};

const PRINTER_SUPPLY_STATE_LABELS: Readonly<Record<PrinterSupplyState, string>> = {
  ok: 'OK',
  empty: 'Agotado',
  unknown: 'Sin sensor %',
  some_remaining: 'OK (sin sensor %)'
};

const PRINTER_COVER_STATUS_LABELS: Readonly<Record<PrinterCoverStatus, string>> = {
  other: 'Otro',
  unknown: 'Desconocido',
  open: 'Abierta',
  closed: 'Cerrada',
  interlockOpen: 'Seguridad abierta',
  interlockClosed: 'Seguridad cerrada'
};

const PRINTER_ALERT_SEVERITY_LABELS: Readonly<Record<PrinterAlertSeverity, string>> = {
  other: 'Info',
  critical: 'Crítica',
  warning: 'Advertencia',
  warningBinaryChangeEvent: 'Cambio de estado'
};

export function formatPrinterHrStatus(status: PrinterHrStatus): string {
  return PRINTER_HR_STATUS_LABELS[status];
}

export function formatPrinterSupplyKind(kind: PrinterSupplyKind): string {
  return PRINTER_SUPPLY_KIND_LABELS[kind];
}

export function formatPrinterSupplyState(state: PrinterSupplyState): string {
  return PRINTER_SUPPLY_STATE_LABELS[state];
}

export function formatPrinterSupplyBadgeState(supply: PrinterSupply): string {
  if (supply.supply_class === 'receptacle') return isReceptacleFull(supply) ? 'Lleno' : 'OK';
  if (supply.state === 'empty') return 'Agotado';
  if (supply.state === 'unknown') return 'Desconocido';
  return 'OK';
}

export function formatPrinterCoverStatus(status: PrinterCoverStatus): string {
  return PRINTER_COVER_STATUS_LABELS[status];
}

export function formatPrinterAlertSeverity(severity: PrinterAlertSeverity): string {
  return PRINTER_ALERT_SEVERITY_LABELS[severity];
}
