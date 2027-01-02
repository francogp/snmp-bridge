/**
 * Shared domain types and validation guards for zero-packet security anomaly
 * detection (`sysname_drift`, `managed_identity_mismatch`, and MAC spoofing).
 */

export const SECURITY_LOG_DEFAULT_LIMIT = 200;
export const SECURITY_LOG_MAX_ROWS = 1000;

export const SECURITY_ANOMALY_KINDS = [
  'sysname_drift',
  'managed_identity_mismatch',
  'mac_spoof_simultaneous',
  'mac_spoof_flapping',
  'rogue_dhcp',
  'sensor_arp_spoof',
  'host_description_changed'
] as const;

export type SecurityAnomalyKind = (typeof SECURITY_ANOMALY_KINDS)[number];

const SECURITY_ANOMALY_SEVERITIES = ['warn', 'crit'] as const;

export type SecurityAnomalySeverity = (typeof SECURITY_ANOMALY_SEVERITIES)[number];

export interface SecurityAnomalyEvent {
  readonly kind: SecurityAnomalyKind;
  readonly severity: SecurityAnomalySeverity;
  readonly node_id: string;
  readonly node_name: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly detail: string;
  readonly ts: number;
}

export interface SecurityAnomalyLogEntry extends SecurityAnomalyEvent {
  readonly id: number;
}

export interface SecurityAnomalyLogListPayload {
  readonly logs: SecurityAnomalyLogEntry[];
  readonly total: number;
  readonly counts: Record<SecurityAnomalyKind, number>;
}

const KIND_SET = new Set<string>(SECURITY_ANOMALY_KINDS);
const SEVERITY_SET = new Set<string>(SECURITY_ANOMALY_SEVERITIES);

export function isSecurityAnomalyKind(value: unknown): value is SecurityAnomalyKind {
  return typeof value === 'string' && KIND_SET.has(value);
}

export function isSecurityAnomalySeverity(value: unknown): value is SecurityAnomalySeverity {
  return typeof value === 'string' && SEVERITY_SET.has(value);
}
