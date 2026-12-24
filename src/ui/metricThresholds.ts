/**
 * Shared gauge scale constants, severity colors, and fan evaluation helpers for topology gauges and alerts.
 * Numeric threshold defaults live strictly in src/shared/thresholds.ts (single source of truth).
 */
import type { FanThresholds } from '../shared/thresholds.ts';

export const TEMP_BASE_C = 20;
export const TEMP_SPAN_C = 85;
export const HDD_BASE_C = TEMP_BASE_C;
export const HDD_SPAN_C = 45;
export const FAN_MAX_RPM = 8000;

export const COLOR_OK = '#22c55e';
export const COLOR_WARN = '#f59e0b';
export const COLOR_CRIT = '#ef4444';

export type FanSeverityLevel = 'ok' | 'warn' | 'crit';
export type FanStatus = 'ok' | 'low_warn' | 'high_warn' | 'stopped' | 'high_crit';

export function evalFanStatus(rpm: number, fanThresholds: FanThresholds): FanStatus | null {
  if (!Number.isFinite(rpm) || rpm < 0) return null;
  if (rpm === 0) return 'stopped';
  if (rpm >= fanThresholds.high_crit) return 'high_crit';
  if (rpm < fanThresholds.low_warn) return 'low_warn';
  if (rpm >= fanThresholds.high_warn) return 'high_warn';
  return 'ok';
}

export function evalFanLevel(rpm: number, fanThresholds: FanThresholds): FanSeverityLevel | null {
  const status = evalFanStatus(rpm, fanThresholds);
  if (status === null) return null;
  if (status === 'stopped' || status === 'high_crit') return 'crit';
  if (status === 'low_warn' || status === 'high_warn') return 'warn';
  return 'ok';
}
