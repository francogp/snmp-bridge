/**
 * Pure wireless signal quality classification helpers.
 */
const SIGNAL_MIN_PCT = 8;
const SIGNAL_MAX_PCT = 100;
const SIGNAL_FLOOR_DBM = 92;
const SIGNAL_SPAN_DBM = 57;
const SIGNAL_GOOD_DBM = -65;
const SIGNAL_FAIR_DBM = -79;

export interface SignalQuality {
  readonly pct: number;
  readonly color: string;
  readonly level: 'good' | 'fair' | 'weak';
}

export function signalQuality(dbm: number): SignalQuality {
  const rawPct = Math.round(((dbm + SIGNAL_FLOOR_DBM) / SIGNAL_SPAN_DBM) * SIGNAL_MAX_PCT);
  const pct = Math.max(SIGNAL_MIN_PCT, Math.min(SIGNAL_MAX_PCT, rawPct));
  if (dbm >= SIGNAL_GOOD_DBM) return { pct, color: '#22c55e', level: 'good' };
  if (dbm >= SIGNAL_FAIR_DBM) return { pct, color: '#f59e0b', level: 'fair' };
  return { pct, color: '#ef4444', level: 'weak' };
}
