/**
 * Leaf topology node lookup, naming, setting-host extraction, and telemetry helpers.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { WifiBand } from '../shared/types.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { mergeHardwareInventory } from './topologyHardwareMerge.ts';
import { extractHostTelemetry } from './topologyTelemetry.ts';

export { extractHostTelemetry, mergeHardwareInventory };

export const MAX_STALE_MISSES = 3;

export const HOST_STATS_SOURCE_PRIORITY = ['snmpv3', 'win_exporter', 'node_exporter'] as const;
export type ActiveHostStatsSource = (typeof HOST_STATS_SOURCE_PRIORITY)[number];
export type HostStatsSource = ActiveHostStatsSource | null;

export function formatStatsSourceTag(sources: readonly ActiveHostStatsSource[]): string | null {
  return sources.length > 0 ? sources.join('+') : null;
}

export function formatWifiClientLinkLabel(band: WifiBand, rssi: number | null): string | undefined {
  if (rssi !== null && rssi !== 0 && band !== 'unknown' && band !== 'wired') {
    return `${band} ${String(rssi)}dBm`;
  }
  return band !== 'unknown' ? band : undefined;
}

export function firstNonEmpty(...values: ReadonlyArray<string | null | undefined>): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return null;
}

export function resolveCanonicalNodeName(opts: {
  readonly id: string;
  readonly customName?: string | null;
  readonly lease?: { readonly comment?: string | null; readonly hostname?: string | null } | null;
  readonly parentTag?: string | null;
  readonly deviceName?: string | null;
  readonly ip?: string | null;
  readonly mac?: string | null;
}): string {
  return (
    firstNonEmpty(
      opts.customName,
      opts.lease?.comment,
      opts.deviceName,
      opts.lease?.hostname,
      opts.parentTag,
      opts.ip,
      opts.mac
    ) ?? opts.id
  );
}

export function findLeaseForDevice(
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  macs: Iterable<string>
): DhcpLeaseEntry | undefined {
  for (const raw of macs) {
    const m = normalizeMac(raw);
    if (!m) continue;
    const hit = dhcpLeases.get(m);
    if (hit) return hit;
  }
  return undefined;
}

const HYPERVISOR_DESCR_RE =
  /vmware\s+esxi|\besxi\b|\bproxmox\b|\bxcp-ng\b|\bxenserver\b|\bhyper-v\b/i;

export function isSnmpHypervisorStats(stats: Record<string, unknown>): boolean {
  if (stats.is_hypervisor === true) return true;
  const sysDescr = typeof stats.sys_descr === 'string' ? stats.sys_descr : '';
  if (sysDescr && HYPERVISOR_DESCR_RE.test(sysDescr)) return true;
  if (Array.isArray(stats.storage)) {
    return stats.storage.some((vol) => {
      if (!vol || typeof vol !== 'object') return false;
      const name = (vol as Record<string, unknown>).name;
      return typeof name === 'string' && /^\/?vmfs/i.test(name.trim());
    });
  }
  return false;
}
