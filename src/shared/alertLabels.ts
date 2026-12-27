/**
 * Pure, DOM-free Spanish alert presentation label formatters shared between UI and server.
 */
import type {
  IpConflictInfo,
  IpConflictReason,
  PrinterErrorFlag,
  PrinterInkColor
} from './types.ts';

const IP_CONFLICT_REASON_LABELS: Readonly<Record<IpConflictReason, string>> = {
  active_arp_clash: 'Colisión ARP',
  arp_flip_flop: 'Alternancia ARP',
  dhcp_conflict: 'Conflicto DHCP'
};

export const DISK_STATUS_LABELS: ReadonlyMap<string, string> = new Map([
  ['ok', 'Saludable'],
  ['good', 'Saludable'],
  ['normal', 'Saludable'],
  ['ready', 'Saludable'],
  ['degraded', 'Degradado'],
  ['warning', 'Advertencia'],
  ['abnormal', 'Advertencia'],
  ['error', 'Con fallas'],
  ['failed', 'Con fallas'],
  ['fail', 'Con fallas'],
  ['fault', 'Con fallas'],
  ['bad', 'Con fallas'],
  ['uninitialized', 'Sin inicializar'],
  ['formatting', 'Formateando'],
  ['sleeping', 'En reposo'],
  ['standby', 'En reposo'],
  ['notexist', 'No detectado'],
  ['missing', 'No detectado'],
  ['unknown', 'Desconocido']
]);

export const SMART_STATUS_LABELS: ReadonlyMap<string, string> = new Map([
  ...DISK_STATUS_LABELS,
  ['pass', 'Saludable'],
  ['functional', 'Saludable']
]);

const PRINTER_ERROR_FLAG_LABELS: Readonly<Record<PrinterErrorFlag, string>> = {
  lowPaper: 'Poco papel',
  noPaper: 'Sin papel',
  lowToner: 'Tóner/tinta baja',
  noToner: 'Sin tóner/tinta',
  doorOpen: 'Tapa abierta',
  jammed: 'Papel atascado',
  offline: 'Fuera de línea',
  serviceRequested: 'Mantenimiento requerido',
  inputTrayMissing: 'Falta bandeja de entrada',
  outputTrayMissing: 'Falta bandeja de salida',
  markerSupplyMissing: 'Falta consumible',
  outputNearFull: 'Salida casi llena',
  outputFull: 'Salida llena',
  inputTrayEmpty: 'Bandeja de entrada vacía',
  overduePreventiveMaint: 'Mantenimiento vencido'
};

const PRINTER_INK_COLOR_LABELS: Readonly<Record<PrinterInkColor, string>> = {
  black: 'Negro',
  cyan: 'Cian',
  magenta: 'Magenta',
  yellow: 'Amarillo',
  other: 'Otro'
};

export function humanizeFallback(raw: string): string {
  const cleaned = raw.trim().replaceAll('_', ' ');
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function formatDiskStatus(status: string): string {
  const key = status.trim().toLowerCase();
  return DISK_STATUS_LABELS.get(key) ?? humanizeFallback(status);
}

export function formatSmartStatus(status: string): string {
  const key = status.trim().toLowerCase();
  return SMART_STATUS_LABELS.get(key) ?? humanizeFallback(status);
}

export function formatIpConflictReason(reason: IpConflictReason): string {
  return IP_CONFLICT_REASON_LABELS[reason];
}

export function formatIpConflictText(conflict: IpConflictInfo): string {
  const peer = conflict.peer_name ? ` vs ${conflict.peer_name}` : '';
  const mac = conflict.peer_mac ? ` (${conflict.peer_mac})` : '';
  return `${conflict.ip}${peer}${mac} [${formatIpConflictReason(conflict.reason)}]`;
}

export function formatPrinterErrorFlag(flag: PrinterErrorFlag): string {
  return PRINTER_ERROR_FLAG_LABELS[flag];
}

export function formatPrinterInkColor(color: PrinterInkColor): string {
  return PRINTER_INK_COLOR_LABELS[color];
}
