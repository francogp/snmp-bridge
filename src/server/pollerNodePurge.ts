/**
 * Deleted-node MAC, IP history, anchor, and printer state purge helpers extracted from `poller.ts`.
 */
import type { IpMacObservation } from '../shared/ipConflicts.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { LastKnownPrinterInks, TopologyNode } from '../shared/types.ts';
import type { DbOfflineNode, DbPortAnchor, MetricsDB } from './db.ts';
import type { PrinterDataEntry } from './pollerPrinterCollector.ts';

export interface PurgeDeletedMacStateParams {
  readonly db: MetricsDB;
  readonly portAnchors: Map<string, DbPortAnchor>;
  readonly wakingTargets: Map<string, number>;
  readonly ipMacHistory: Map<string, IpMacObservation[]>;
  readonly nodeMac: string;
}

export function purgeDeletedMacState(params: PurgeDeletedMacStateParams): void {
  const { db, portAnchors, wakingTargets, ipMacHistory, nodeMac } = params;
  db.deletePortAnchor(nodeMac);
  portAnchors.delete(nodeMac);
  wakingTargets.delete(nodeMac);
  for (const [k, obs] of ipMacHistory) {
    const filtered = obs.filter((o) => o.mac !== nodeMac);
    if (filtered.length === 0) ipMacHistory.delete(k);
    else if (filtered.length !== obs.length) ipMacHistory.set(k, filtered);
  }
}

export interface PurgeDeletedPrinterStateParams {
  readonly nodeId: string;
  readonly nodeMac: string | null;
  readonly liveNode: TopologyNode | undefined;
  readonly offlineRow: DbOfflineNode | undefined;
  readonly lastNode: TopologyNode | undefined;
  readonly printerPollInFlight: boolean;
  readonly deletedPrinterKeys: Set<string>;
  readonly lastPrinterInks: Map<string, LastKnownPrinterInks>;
  readonly printerData: Map<string, PrinterDataEntry>;
  readonly printerBackoffUntil: Map<string, number>;
  readonly printerNegBackoffUntil: Map<string, number>;
  readonly printerNegFails: Map<string, number>;
}

function purgeInkKeys(
  lastPrinterInks: Map<string, LastKnownPrinterInks>,
  keys: readonly (string | null | undefined)[]
): void {
  for (const key of keys) {
    if (key) lastPrinterInks.delete(key);
  }
}

export function purgeDeletedPrinterState(params: PurgeDeletedPrinterStateParams): void {
  const {
    nodeId,
    nodeMac,
    liveNode,
    offlineRow,
    lastNode,
    printerPollInFlight,
    deletedPrinterKeys,
    lastPrinterInks,
    printerData,
    printerBackoffUntil,
    printerNegBackoffUntil,
    printerNegFails
  } = params;
  const nodeIp = liveNode?.ip ?? offlineRow?.ip ?? lastNode?.ip ?? null;
  if (printerPollInFlight) {
    deletedPrinterKeys.add(nodeId);
    if (nodeMac) deletedPrinterKeys.add(nodeMac);
    if (nodeIp) deletedPrinterKeys.add(nodeIp);
  }
  purgeInkKeys(lastPrinterInks, [
    nodeId,
    nodeMac ? `dev:${nodeMac}` : null,
    nodeIp,
    ...(liveNode?.all_ips ?? []),
    ...(lastNode?.all_ips ?? [])
  ]);
  for (const [ip, entry] of printerData.entries()) {
    const matchesMac = nodeMac !== null && entry.mac === nodeMac;
    const matchesIp = nodeIp !== null && ip === nodeIp;
    if (!matchesMac && !matchesIp) continue;
    printerData.delete(ip);
    printerBackoffUntil.delete(ip);
    printerNegBackoffUntil.delete(ip);
    printerNegFails.delete(ip);
    if (printerPollInFlight) deletedPrinterKeys.add(ip);
  }
}

export function extractDeletedNodeMac(nodeId: string): string | null {
  return nodeId.startsWith('dev:') ? normalizeMac(nodeId.slice('dev:'.length)) : null;
}
