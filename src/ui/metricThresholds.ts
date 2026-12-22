/**
 * Shared metric thresholds, severity colors, and fan evaluation helpers for topology gauges and alerts.
 */
export const CPU_WARN_PCT = 75;
export const CPU_CRIT_PCT = 90;
export const MEM_WARN_PCT = 85;
export const MEM_CRIT_PCT = 95;
export const TEMP_BASE_C = 20;
export const TEMP_SPAN_C = 85;
export const TEMP_WARN_C = 65;
export const TEMP_CRIT_C = 75;
export const HDD_BASE_C = TEMP_BASE_C;
export const HDD_SPAN_C = 45;
export const HDD_WARN_C = 48;
export const HDD_CRIT_C = 55;
export const DISK_WARN_PCT = 80;
export const DISK_CRIT_PCT = 90;
export const FAN_MAX_RPM = 8000;
const FAN_LOW_WARN_RPM = 800;
const FAN_WARN_RPM = 6000;
const FAN_CRIT_RPM = 7200;
export const WIFI_WEAK_RSSI_DBM = -80;

export const COLOR_OK = '#22c55e';
export const COLOR_WARN = '#f59e0b';
export const COLOR_CRIT = '#ef4444';

export type FanSeverityLevel = 'ok' | 'warn' | 'crit';
export type FanStatus = 'ok' | 'low_warn' | 'high_warn' | 'stopped' | 'high_crit';

export function evalFanStatus(rpm: number): FanStatus | null {
  if (!Number.isFinite(rpm) || rpm < 0) return null;
  if (rpm === 0) return 'stopped';
  if (rpm >= FAN_CRIT_RPM) return 'high_crit';
  if (rpm < FAN_LOW_WARN_RPM) return 'low_warn';
  if (rpm >= FAN_WARN_RPM) return 'high_warn';
  return 'ok';
}

export function evalFanLevel(rpm: number): FanSeverityLevel | null {
  const status = evalFanStatus(rpm);
  if (status === null) return null;
  if (status === 'stopped' || status === 'high_crit') return 'crit';
  if (status === 'low_warn' || status === 'high_warn') return 'warn';
  return 'ok';
}
