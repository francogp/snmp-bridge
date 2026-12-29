/**
 * Pure summary formatting and reason/rank helpers for physical link quality.
 */
import type {
  LinkDuplexMode,
  LinkMedium,
  LinkQualityLevel,
  LinkQualityReasonCode,
  OpticalDdmMetrics,
  PortQualityMetrics
} from './types.ts';

const LINK_QUALITY_REASON_ORDER: readonly LinkQualityReasonCode[] = [
  'rx_loss',
  'tx_fault',
  'optical_rx_crit',
  'sfp_temp_crit',
  'err_rate_crit',
  'flaps_crit',
  'optical_rx_warn',
  'sfp_temp_warn',
  'err_rate_warn',
  'half_duplex',
  'speed_degraded',
  'flaps_warn'
];

const REASON_ORDER_INDEX: ReadonlyMap<LinkQualityReasonCode, number> = new Map(
  LINK_QUALITY_REASON_ORDER.map((code, idx) => [code, idx])
);

const QUALITY_RANK: Readonly<Record<LinkQualityLevel, number>> = {
  ok: 0,
  warn: 1,
  crit: 2
};

export const MEDIUM_RANK: Readonly<Record<LinkMedium, number>> = {
  unknown: 0,
  wireless: 1,
  copper: 2,
  fiber: 3
};

export const DUPLEX_RANK: Readonly<Record<LinkDuplexMode, number>> = {
  unknown: 0,
  full: 1,
  half: 2
};

export function sortUniqueReasons(
  reasons: Iterable<LinkQualityReasonCode>
): LinkQualityReasonCode[] {
  const fallbackRank = LINK_QUALITY_REASON_ORDER.length;
  return [...new Set(reasons)].sort(
    (a, b) =>
      (REASON_ORDER_INDEX.get(a) ?? fallbackRank) - (REASON_ORDER_INDEX.get(b) ?? fallbackRank)
  );
}

export function worstLevel(a: LinkQualityLevel, b: LinkQualityLevel): LinkQualityLevel {
  return QUALITY_RANK[a] >= QUALITY_RANK[b] ? a : b;
}

export function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export function pickWorseOptical(
  a: OpticalDdmMetrics | null | undefined,
  b: OpticalDdmMetrics | null | undefined
): OpticalDdmMetrics | null {
  if (!a) return b ?? null;
  if (!b) return a;
  if (a.rx_dbm !== null && b.rx_dbm !== null) {
    return a.rx_dbm <= b.rx_dbm ? a : b;
  }
  return a.rx_dbm !== null ? a : b;
}

export function formatLinkQualitySummary(q: PortQualityMetrics): string {
  const reasons = q.quality_reasons ?? [];
  const parts: string[] = [];
  for (const code of reasons) {
    if (code === 'rx_loss') parts.push('RxLoss');
    else if (code === 'tx_fault') parts.push('TxFault');
    else if (code === 'optical_rx_crit' || code === 'optical_rx_warn') {
      const rx = q.optical?.rx_dbm;
      parts.push(rx !== null && rx !== undefined ? `RX ${rx.toFixed(1)} dBm` : 'RX óptica baja');
    } else if (code === 'sfp_temp_crit' || code === 'sfp_temp_warn') {
      const t = q.optical?.temp_c;
      parts.push(
        t !== null && t !== undefined ? `Temp ${String(Math.round(t))} °C` : 'Temp SFP alta'
      );
    } else if (code === 'err_rate_crit' || code === 'err_rate_warn') {
      const maxErr = Math.max(q.in_err_per_min ?? 0, q.out_err_per_min ?? 0);
      parts.push(`${maxErr.toFixed(1).replace(/\.0$/, '')} err/min`);
    } else if (code === 'half_duplex') parts.push('Half-Duplex');
    else if (code === 'speed_degraded') parts.push('100 Mbps uplink');
    else if (code === 'flaps_crit' || code === 'flaps_warn') {
      parts.push(`${String(q.flaps_1h ?? 0)} flaps/1h`);
    }
  }
  return parts.join(', ');
}
