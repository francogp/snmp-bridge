/**
 * Pure helper utilities for printer LAN candidate discovery, status reporting, and API payloads.
 */
import type { DeviceProfile } from '../shared/deviceProfiles.ts';
import { normalizeMac } from '../shared/mac.ts';
import type {
  CollectorStatus,
  MeshClient,
  PrinterTelemetry,
  TopologyNode
} from '../shared/types.ts';
import type { Settings } from './config.ts';
import type { DbNodeOverride } from './db.ts';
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

function buildNodeIpLookups(
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  lastKnownNodes: Iterable<TopologyNode>,
  topologyNodes: readonly TopologyNode[]
): { readonly ipByNodeId: Map<string, string>; readonly ipByMac: Map<string, string> } {
  const ipByNodeId = new Map<string, string>();
  const ipByMac = new Map<string, string>();
  for (const [mac, lease] of dhcpLeases) {
    const norm = normalizeMac(mac);
    if (norm && lease.ip) ipByMac.set(norm, lease.ip);
  }
  const indexNode = (n: TopologyNode): void => {
    if (!n.ip) return;
    ipByNodeId.set(n.id, n.ip);
    const norm = normalizeMac(n.mac);
    if (norm) ipByMac.set(norm, n.ip);
  };
  for (const n of lastKnownNodes) indexNode(n);
  for (const n of topologyNodes) indexNode(n);
  return { ipByNodeId, ipByMac };
}

function resolveOverridePrinterIp(
  nodeId: string,
  ipByNodeId: ReadonlyMap<string, string>,
  ipByMac: ReadonlyMap<string, string>
): string | null {
  const direct = ipByNodeId.get(nodeId);
  if (direct) return direct;
  if (nodeId.startsWith('dev:')) {
    const norm = normalizeMac(nodeId.slice(4));
    return norm ? (ipByMac.get(norm) ?? null) : null;
  }
  if (nodeId.startsWith('ip:')) {
    return nodeId.slice(3).trim() || null;
  }
  return null;
}

export function collectKnownPrinterSets(params: {
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly lastKnownNodes: Iterable<TopologyNode>;
  readonly topologyNodes: readonly TopologyNode[];
  readonly nodeOverrides: ReadonlyMap<string, DbNodeOverride>;
  readonly deviceProfiles: ReadonlyMap<string, DeviceProfile>;
}): { readonly knownIps: Set<string>; readonly knownV3Ips: Set<string> } {
  const knownIps = new Set<string>();
  const knownV3Ips = new Set<string>();
  const { ipByNodeId, ipByMac } = buildNodeIpLookups(
    params.dhcpLeases,
    params.lastKnownNodes,
    params.topologyNodes
  );
  for (const [nodeId, ov] of params.nodeOverrides) {
    const profile = ov.device_profile_id
      ? params.deviceProfiles.get(ov.device_profile_id)
      : undefined;
    const iconKind = ov.icon_kind ?? profile?.icon_kind ?? null;
    if (iconKind !== 'printer') continue;
    const ip = resolveOverridePrinterIp(nodeId, ipByNodeId, ipByMac);
    if (!ip) continue;
    knownIps.add(ip);
    if (
      profile &&
      profile.protocols.includes('snmp_v3') &&
      !profile.protocols.includes('snmp_v2c')
    ) {
      knownV3Ips.add(ip);
    }
  }
  return { knownIps, knownV3Ips };
}
