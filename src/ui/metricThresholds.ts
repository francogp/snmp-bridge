/**
 * Shared gauge scale constants, severity colors, and fan evaluation helpers for topology gauges and alerts.
 * Numeric threshold defaults live strictly in src/shared/thresholds.ts (single source of truth).
 */
import { evalFanStatus, type FanThresholds } from '../shared/thresholds.ts';

export const TEMP_BASE_C = 20;
export const TEMP_SPAN_C = 85;
export const HDD_BASE_C = TEMP_BASE_C;
export const HDD_SPAN_C = 45;
export const FAN_MAX_RPM = 8000;

export const COLOR_OK = '#22c55e';
export const COLOR_WARN = '#f59e0b';
export const COLOR_CRIT = '#ef4444';

export type FanSeverityLevel = 'ok' | 'warn' | 'crit';

export function evalFanLevel(rpm: number, fanThresholds: FanThresholds): FanSeverityLevel | null {
  const status = evalFanStatus(rpm, fanThresholds);
  if (status === null) return null;
  if (status === 'stopped' || status === 'high_crit') return 'crit';
  if (status === 'low_warn' || status === 'high_warn') return 'warn';
  return 'ok';
}
