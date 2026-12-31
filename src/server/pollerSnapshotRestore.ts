/**
 * Pure runtime-snapshot restoration helpers extracted from `poller.ts`.
 */
import { normalizeMac } from '../shared/mac.ts';
import { isConfirmedOnlineNode, type TopologyNode, type TopologyPayload } from '../shared/types.ts';
import type { DbNodeIdentity } from './db.ts';
import { isDerivedFromDeviceId } from './deviceEngineId.ts';
import { isMacLinkedToOtherNode } from './nodeIdentityGuard.ts';
import type { PrinterDataEntry } from './pollerPrinterCollector.ts';

export interface WarmHostSeedTarget {
  readonly printerData: Map<string, PrinterDataEntry>;
  readonly lastLocalArpByMac: Map<
    string,
    { readonly ip: string; readonly mac: string; readonly seenTs: number }
  >;
  readonly hostSnmpStats: Map<string, Record<string, unknown>>;
  readonly isInLanCidrs: (ip: string) => boolean;
}

export function seedWarmHostState(
  target: WarmHostSeedTarget,
  nodes: readonly TopologyNode[],
  nowTs: number
): void {
  for (const n of nodes) {
    if (n.ip && 'printer' in n && n.printer) {
      target.printerData.set(n.ip, {
        ip: n.ip,
        mac: normalizeMac(n.mac),
        serial: n.printer.serial_number,
        telemetry: n.printer,
        last_ok_ts: n.printer.polled_at,
        miss_count: 0,
        error: null
      });
    }
    if (n.type !== 'host' || !n.ip || !isConfirmedOnlineNode(n)) continue;
    const mac = normalizeMac(n.mac);
    if (mac && target.isInLanCidrs(n.ip)) {
      target.lastLocalArpByMac.set(mac, { ip: n.ip, mac, seenTs: nowTs });
    }
    const hasSnmpMetrics =
      n.is_hypervisor === true ||
      n.cpu_pct !== null ||
      n.mem_used_pct !== null ||
      Boolean(n.storage?.length);
    if (!hasSnmpMetrics) continue;
    target.hostSnmpStats.set(n.ip, {
      ...(n.is_hypervisor ? { is_hypervisor: true } : {}),
      ...(n.cpu_pct !== null && n.cpu_pct !== undefined ? { cpu_pct: n.cpu_pct } : {}),
      ...(n.mem_used_pct !== null && n.mem_used_pct !== undefined
        ? { mem_used_pct: n.mem_used_pct }
        : {}),
      ...(n.storage ? { storage: n.storage } : {}),
      ...(n.storage_used_pct !== null && n.storage_used_pct !== undefined
        ? { storage_used_pct: n.storage_used_pct }
        : {}),
      ...(n.uptime_sec !== null && n.uptime_sec !== undefined ? { uptime_sec: n.uptime_sec } : {})
    });
  }
}

export function filterRestoredTopology(
  topology: TopologyPayload,
  orphanIds: ReadonlySet<string>,
  removedIds: readonly string[],
  nodeIdentities: ReadonlyMap<string, DbNodeIdentity>
): TopologyPayload {
  const isRemovedId = (nodeId: string): boolean =>
    orphanIds.has(nodeId) || removedIds.some((rid) => isDerivedFromDeviceId(nodeId, rid));
  const filteredNodes = topology.nodes.filter(
    (n) => !isRemovedId(n.id) && !isMacLinkedToOtherNode(n.id, n.mac, nodeIdentities)
  );
  if (filteredNodes.length === topology.nodes.length) return topology;
  const validIds = new Set(filteredNodes.map((n) => n.id));
  return {
    ...topology,
    nodes: filteredNodes,
    links: topology.links.filter((l) => validIds.has(l.source) && validIds.has(l.target))
  };
}
