/**
 * Pure helper utilities for printer LAN candidate discovery, status reporting, and API payloads.
 */
import { normalizeMac } from '../shared/mac.ts';
import type {
  CollectorStatus,
  MeshClient,
  PrinterTelemetry,
  TopologyNode
} from '../shared/types.ts';
import type { Settings } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { MAX_PRINTER_MISSES, type PrinterDataEntry } from './pollerPrinterCollector.ts';
import { ageSec, type ManagedDevice } from './pollerUtils.ts';
import type { RouterWifiClient } from './routerWifi.ts';

export interface PrintersApiItem {
  readonly node_id: string | null;
  readonly ip: string;
  readonly telemetry: PrinterTelemetry;
}

export interface PrintersApiPayload {
  readonly enabled: boolean;
  readonly collected_at: number | null;
  readonly age_sec: number | null;
  readonly error: string | null;
  readonly printers: readonly PrintersApiItem[];
}

export function collectPrinterCandidateLanIps(
  devices: ReadonlyMap<string, ManagedDevice>,
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  wifiClients: readonly MeshClient[],
  routerWifiClients: ReadonlyMap<string, RouterWifiClient>,
  stickyLocalArp: ReadonlyArray<{ readonly ip: string }>
): string[] {
  const ips = new Set<string>();
  for (const d of devices.values()) {
    for (const a of d.topo?.arp ?? []) if (a.ip) ips.add(a.ip);
  }
  for (const e of dhcpLeases.values()) if (e.ip) ips.add(e.ip);
  for (const c of wifiClients) if (c.ip) ips.add(c.ip);
  for (const c of routerWifiClients.values()) if (c.ip) ips.add(c.ip);
  for (const row of stickyLocalArp) if (row.ip) ips.add(row.ip);
  return Array.from(ips);
}

export function resolvePrinterMacByIp(
  ip: string,
  devices: ReadonlyMap<string, ManagedDevice>,
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  wifiClients: readonly MeshClient[],
  routerWifiClients: ReadonlyMap<string, RouterWifiClient>
): string | null {
  for (const [mac, e] of dhcpLeases) if (e.ip === ip) return normalizeMac(mac);
  for (const d of devices.values()) {
    for (const a of d.topo?.arp ?? []) if (a.ip === ip) return normalizeMac(a.mac);
  }
  for (const c of wifiClients) if (c.ip === ip) return normalizeMac(c.mac);
  for (const [mac, c] of routerWifiClients) if (c.ip === ip) return normalizeMac(mac);
  return null;
}

export function buildPrinterCollectorStatus(
  settings: Settings,
  printerData: ReadonlyMap<string, PrinterDataEntry>,
  lastCollectedAt: number | null,
  lastError: string | null,
  nowSec: number
): CollectorStatus | undefined {
  if (!settings.printerEnabled) return undefined;
  let onlineCount = 0;
  for (const e of printerData.values()) {
    if (e.miss_count < MAX_PRINTER_MISSES) onlineCount += 1;
  }
  const explicitCount = new Set([
    ...settings.printerHosts,
    ...settings.printerTargets.map((t) => t.host)
  ]).size;
  const totalCount = Math.max(printerData.size, explicitCount);
  const stale =
    lastCollectedAt !== null && nowSec - lastCollectedAt > settings.printerPollInterval * 2;
  const ageSeconds = lastCollectedAt !== null ? Math.max(0, nowSec - lastCollectedAt) : null;
  return {
    online: onlineCount > 0 || totalCount === 0,
    online_count: onlineCount,
    total_count: totalCount,
    ...(lastCollectedAt !== null ? { collected_at: lastCollectedAt, age_seconds: ageSeconds } : {}),
    ...(stale ? { stale: true } : {}),
    ...(totalCount > 0 && onlineCount === 0 && lastError ? { error: lastError } : {})
  };
}

export function buildPrintersApiPayload(
  enabled: boolean,
  nodes: readonly TopologyNode[],
  printerData: ReadonlyMap<string, PrinterDataEntry>,
  lastCollectedAt: number | null,
  lastError: string | null
): PrintersApiPayload {
  const nodeByMac = new Map<string, string>();
  const nodeByIp = new Map<string, string>();
  for (const n of nodes) {
    const m = normalizeMac(n.mac);
    if (m) nodeByMac.set(m, n.id);
    if (n.ip) nodeByIp.set(n.ip, n.id);
  }
  const printers = [...printerData.values()]
    .sort((a, b) => a.ip.localeCompare(b.ip))
    .map((e) => ({
      node_id: (e.mac ? nodeByMac.get(e.mac) : undefined) ?? nodeByIp.get(e.ip) ?? null,
      ip: e.ip,
      telemetry: e.telemetry
    }));
  return {
    enabled,
    collected_at: lastCollectedAt,
    age_sec: ageSec(lastCollectedAt),
    error: lastError,
    printers
  };
}
