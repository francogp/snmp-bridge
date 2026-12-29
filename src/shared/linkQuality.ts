/**
 * Pure physical link quality evaluator (fiber optical DDM + copper errors/duplex/flaps/uplink)
 * shared between backend collectors, topology assembly, alert evaluation, and UI renderers.
 */
import {
  DUPLEX_RANK,
  MEDIUM_RANK,
  formatLinkQualitySummary,
  maxNullable,
  pickWorseOptical,
  sortUniqueReasons,
  worstLevel
} from './linkQualityFormat.ts';
import {
  DEFAULT_THRESHOLDS,
  type MetricThresholds,
  resolveThresholdsForKind,
  type ThresholdsConfig
} from './thresholds.ts';
import type {
  LinkDuplexMode,
  LinkMedium,
  LinkQualityLevel,
  LinkQualityReasonCode,
  OpticalDdmMetrics,
  PortQualityMetrics
} from './types.ts';

export { formatLinkQualitySummary };

export interface PortQualityInput {
  readonly status: 'up' | 'down';
  readonly medium: LinkMedium;
  readonly duplex: LinkDuplexMode;
  readonly speed_mbps: number | null;
  readonly is_uplink: boolean;
  readonly in_err_per_min: number | null;
  readonly out_err_per_min: number | null;
  readonly flaps_1h?: number;
  readonly optical?: OpticalDdmMetrics | null;
}

const UPLINK_DEGRADED_SPEED_MBPS = 100;
const WIRELESS_IF_NAME_RE = /^(?:wifi|wlan|wireless)(?:$|[\d\-_.\s])/i;

export function isWirelessInterfaceName(name: string): boolean {
  return WIRELESS_IF_NAME_RE.test(name.trim());
}

function evaluateOpticalAndTemp(
  input: PortQualityInput,
  thresholds: MetricThresholds,
  reasons: LinkQualityReasonCode[]
): LinkQualityLevel {
  const opt = input.optical;
  if (!opt) return 'ok';
  let level: LinkQualityLevel = 'ok';
  if (input.status === 'up' && opt.rx_loss === true) {
    reasons.push('rx_loss');
    level = 'crit';
  }
  if (input.status === 'up' && opt.tx_fault === true) {
    reasons.push('tx_fault');
    level = 'crit';
  }
  if (input.status === 'up' && opt.rx_dbm !== null) {
    if (opt.rx_dbm < thresholds.optical_rx_dbm.crit) {
      reasons.push('optical_rx_crit');
      level = worstLevel(level, 'crit');
    } else if (opt.rx_dbm < thresholds.optical_rx_dbm.warn) {
      reasons.push('optical_rx_warn');
      level = worstLevel(level, 'warn');
    }
  }
  if (opt.temp_c !== null) {
    if (opt.temp_c >= thresholds.sfp_temp_c.crit) {
      reasons.push('sfp_temp_crit');
      level = worstLevel(level, 'crit');
    } else if (opt.temp_c >= thresholds.sfp_temp_c.warn) {
      reasons.push('sfp_temp_warn');
      level = worstLevel(level, 'warn');
    }
  }
  return level;
}

function evaluateCopperAndFlaps(
  input: PortQualityInput,
  thresholds: MetricThresholds,
  reasons: LinkQualityReasonCode[]
): LinkQualityLevel {
  // Wireless IF-MIB interfaces report radio retransmissions and client-driven up/down transitions
  // as errors/flaps; real Wi-Fi signal health is monitored via RSSI (dBm) alerts on clients/APs.
  if (input.medium === 'wireless') return 'ok';
  let level: LinkQualityLevel = 'ok';
  if (input.status === 'up') {
    const hasErr = input.in_err_per_min !== null || input.out_err_per_min !== null;
    if (hasErr) {
      const maxErr = Math.max(input.in_err_per_min ?? 0, input.out_err_per_min ?? 0);
      if (maxErr >= thresholds.port_err_rate.crit) {
        reasons.push('err_rate_crit');
        level = worstLevel(level, 'crit');
      } else if (maxErr >= thresholds.port_err_rate.warn) {
        reasons.push('err_rate_warn');
        level = worstLevel(level, 'warn');
      }
    }
    if (input.duplex === 'half') {
      reasons.push('half_duplex');
      level = worstLevel(level, 'warn');
    }
    if (
      input.is_uplink &&
      input.speed_mbps !== null &&
      input.speed_mbps > 0 &&
      input.speed_mbps <= UPLINK_DEGRADED_SPEED_MBPS
    ) {
      reasons.push('speed_degraded');
      level = worstLevel(level, 'warn');
    }
  }
  const flaps = input.flaps_1h ?? 0;
  if (flaps >= thresholds.port_flaps_1h.crit) {
    reasons.push('flaps_crit');
    level = worstLevel(level, 'crit');
  } else if (flaps >= thresholds.port_flaps_1h.warn) {
    reasons.push('flaps_warn');
    level = worstLevel(level, 'warn');
  }
  return level;
}

export function evaluatePortQuality(
  input: PortQualityInput,
  thresholds: MetricThresholds
): PortQualityMetrics {
  const reasons: LinkQualityReasonCode[] = [];
  const optLevel = evaluateOpticalAndTemp(input, thresholds, reasons);
  const copperLevel = evaluateCopperAndFlaps(input, thresholds, reasons);
  const quality = worstLevel(optLevel, copperLevel);
  return {
    medium: input.medium,
    duplex: input.duplex,
    in_err_per_min: input.in_err_per_min,
    out_err_per_min: input.out_err_per_min,
    ...(input.flaps_1h !== undefined ? { flaps_1h: input.flaps_1h } : {}),
    ...(input.optical !== undefined ? { optical: input.optical } : {}),
    quality,
    quality_reasons: sortUniqueReasons(reasons)
  };
}

export function recalcUplinkEndpointQuality<
  T extends {
    readonly status: string;
    readonly speed_mbps?: number | null;
    readonly is_uplink?: boolean;
    readonly quality?: PortQualityMetrics;
  }
>(entry: T, role: 'router' | 'switch', thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS): T {
  const q = entry.quality;
  if (!q) return { ...entry, is_uplink: true };
  const th = resolveThresholdsForKind(role, thresholdsConfig);
  const nextQ = evaluatePortQuality(
    {
      status: entry.status === 'down' ? 'down' : 'up',
      medium: q.medium,
      duplex: q.duplex,
      speed_mbps: entry.speed_mbps ?? null,
      is_uplink: true,
      in_err_per_min: q.in_err_per_min,
      out_err_per_min: q.out_err_per_min,
      ...(q.flaps_1h !== undefined ? { flaps_1h: q.flaps_1h } : {}),
      ...(q.optical !== undefined ? { optical: q.optical } : {})
    },
    th
  );
  return { ...entry, is_uplink: true, quality: nextQ };
}

export function mergeLinkQuality(a: PortQualityMetrics, b: PortQualityMetrics): PortQualityMetrics {
  const medium: LinkMedium = MEDIUM_RANK[a.medium] >= MEDIUM_RANK[b.medium] ? a.medium : b.medium;
  const duplex: LinkDuplexMode =
    DUPLEX_RANK[a.duplex] >= DUPLEX_RANK[b.duplex] ? a.duplex : b.duplex;
  const flaps =
    a.flaps_1h === undefined && b.flaps_1h === undefined
      ? undefined
      : Math.max(a.flaps_1h ?? 0, b.flaps_1h ?? 0);
  const optical = pickWorseOptical(a.optical, b.optical);
  return {
    medium,
    duplex,
    in_err_per_min: maxNullable(a.in_err_per_min, b.in_err_per_min),
    out_err_per_min: maxNullable(a.out_err_per_min, b.out_err_per_min),
    ...(flaps !== undefined ? { flaps_1h: flaps } : {}),
    ...(optical !== null ? { optical } : {}),
    quality: worstLevel(a.quality, b.quality),
    quality_reasons: sortUniqueReasons([...(a.quality_reasons ?? []), ...(b.quality_reasons ?? [])])
  };
}
