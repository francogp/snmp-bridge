/**
 * Leaf topology node lookup, naming, setting-host extraction, and telemetry helpers.
 */
import { numOrNull } from '../shared/format.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyNode, WifiBand } from '../shared/types.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';

export const MAX_STALE_MISSES = 3;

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

export function extractHostFromSetting(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://')) return new URL(trimmed).hostname;
  } catch {
    // Fall through to raw trimmed string
  }
  return trimmed.split(':')[0] ?? trimmed;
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

export interface HostTelemetryFields {
  readonly cpu_pct: number | null;
  readonly mem_used_pct: number | null;
  readonly temp_c: number | null;
  readonly hdd_temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly uptime_sec: number | null;
  readonly storage: TopologyNode['storage'];
  readonly storage_used_pct: number | null;
  readonly sys_descr?: string;
  readonly serial_number?: string;
}

export function extractHostTelemetry(stats: Record<string, unknown>): HostTelemetryFields {
  const hasStats = Object.keys(stats).length > 0;
  const rawTemp = numOrNull(stats.temp_c);
  const rawHddTemp = numOrNull(stats.hdd_temp_c);
  const sysDescr = typeof stats.sys_descr === 'string' ? stats.sys_descr.trim() : '';
  const serialNumber = typeof stats.serial_number === 'string' ? stats.serial_number.trim() : '';
  return {
    cpu_pct: hasStats ? numOrNull(stats.cpu_pct) : null,
    mem_used_pct: hasStats ? numOrNull(stats.mem_used_pct) : null,
    temp_c: rawTemp !== null && rawTemp > 0 ? rawTemp : null,
    hdd_temp_c: rawHddTemp !== null && rawHddTemp > 0 ? rawHddTemp : null,
    fan_rpm: hasStats ? numOrNull(stats.fan_rpm) : null,
    uptime_sec: hasStats ? numOrNull(stats.uptime_sec) : null,
    storage: Array.isArray(stats.storage) ? (stats.storage as TopologyNode['storage']) : undefined,
    storage_used_pct: hasStats ? numOrNull(stats.storage_used_pct) : null,
    ...(sysDescr ? { sys_descr: sysDescr } : {}),
    ...(serialNumber ? { serial_number: serialNumber } : {})
  };
}
