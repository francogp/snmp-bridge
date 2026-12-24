/**
 * Port family and Wi-Fi band sort key parsing for deterministic topology layout ordering.
 */
import type { TopologyLink } from '../shared/types.ts';

const PORT_FAMILY_RANK = {
  ether: 0,
  sfp: 1,
  qsfp: 2,
  wlan: 3,
  other: 4,
  none: 9
} as const;
type PortFamilyRank = (typeof PORT_FAMILY_RANK)[keyof typeof PORT_FAMILY_RANK];

export interface PortSortKey {
  readonly family: PortFamilyRank;
  readonly num: number;
  readonly raw: string;
}

const BAND_RANK = new Map<string, number>([
  ['2.4g', 0],
  ['5g', 1],
  ['6g', 2]
]);
const UNKNOWN_BAND_RANK = 9;

const PORT_TOKEN_RE =
  /^(ether|eth|gi|fa|te|sfp-sfpplus|sfp\+|sfp28|sfp|qsfp\+|qsfp28|qsfp|wlan|wifi)[\s-]*(\d+)/i;

function classifyPortFamily(prefix: string): PortFamilyRank {
  const lower = prefix.toLowerCase();
  if (lower === 'ether' || lower === 'eth' || lower === 'gi' || lower === 'fa' || lower === 'te') {
    return PORT_FAMILY_RANK.ether;
  }
  if (lower === 'sfp' || lower === 'sfp+' || lower === 'sfp-sfpplus' || lower === 'sfp28') {
    return PORT_FAMILY_RANK.sfp;
  }
  if (lower === 'qsfp' || lower === 'qsfp+' || lower === 'qsfp28') {
    return PORT_FAMILY_RANK.qsfp;
  }
  if (lower === 'wlan' || lower === 'wifi') {
    return PORT_FAMILY_RANK.wlan;
  }
  return PORT_FAMILY_RANK.other;
}

export function parsePortSortKey(link: TopologyLink | undefined): PortSortKey {
  const rawLabel = link?.label?.trim() ?? '';
  if (rawLabel) {
    const m = PORT_TOKEN_RE.exec(rawLabel);
    if (m?.[1] && m[2]) {
      return {
        family: classifyPortFamily(m[1]),
        num: Number.parseInt(m[2], 10),
        raw: rawLabel
      };
    }
    return { family: PORT_FAMILY_RANK.other, num: Number.MAX_SAFE_INTEGER, raw: rawLabel };
  }
  const bandKey = link?.band?.trim().toLowerCase() ?? '';
  if (bandKey) {
    return {
      family: PORT_FAMILY_RANK.wlan,
      num: BAND_RANK.get(bandKey) ?? UNKNOWN_BAND_RANK,
      raw: bandKey
    };
  }
  return { family: PORT_FAMILY_RANK.none, num: Number.MAX_SAFE_INTEGER, raw: '' };
}
