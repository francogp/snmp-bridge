/**
 * Pure offline-node retention and anti-cascade transition helpers for BridgeState.
 */
import {
  isRetainedState,
  type TopologyLink,
  type TopologyNode,
  type WifiBand
} from '../shared/types.ts';
import type { DbNodeIdentity, DbNodeOverride, DbOfflineNode, MetricsDB } from './db.ts';
import { isMacLinkedToOtherNode } from './nodeIdentityGuard.ts';
import type { ManagedDevice } from './pollerUtils.ts';

export interface OfflineTrackerState {
  readonly db: MetricsDB;
  readonly offlineRetentionHours: number;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly nodeOverrides: ReadonlyMap<string, DbNodeOverride>;
  readonly nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>;
  readonly offlineNodes: Map<string, DbOfflineNode>;
  readonly lastKnownNodes: Map<string, TopologyNode>;
  readonly lastKnownLinks: Map<string, TopologyLink>;
  readonly lastOnlineTs: Map<string, number>;
  readonly lastKnownBand?: ReadonlyMap<string, WifiBand>;
}

const WIRED_ZERO_DBM_RE = /^wired\s+0dBm$/i;

function isParentTracked(state: OfflineTrackerState, parentId: string): boolean {
  return (
    state.devices.has(parentId) ||
    state.lastKnownNodes.has(parentId) ||
    state.offlineNodes.has(parentId)
  );
}

function evictLastKnownNode(state: OfflineTrackerState, nodeId: string): void {
  state.lastKnownNodes.delete(nodeId);
  state.lastKnownLinks.delete(nodeId);
  state.lastOnlineTs.delete(nodeId);
}

function buildOfflineNodeEntry(
  state: OfflineTrackerState,
  id: string,
  prev: TopologyNode,
  prevLink: TopologyLink | undefined,
  nowTs: number
): DbOfflineNode {
  const lastOnline = state.lastOnlineTs.get(id);
  if (lastOnline === undefined) {
    throw new Error(`Missing lastOnlineTs invariant for node '${id}'`);
  }
  const lastBand = state.lastKnownBand?.get(id) ?? null;
  const rawLabel = prevLink?.label?.trim();
  const parentLabel = rawLabel && !WIRED_ZERO_DBM_RE.test(rawLabel) ? rawLabel : (lastBand ?? null);
  return {
    node_id: id,
    name: prev.host_name ?? prev.name,
    node_type: prev.type,
    ip: prev.ip ?? null,
    mac: prev.mac ?? null,
    vendor: prev.vendor ?? null,
    parent_id: prevLink?.source ?? null,
    parent_label: parentLabel,
    last_band: lastBand,
    last_online_ts: lastOnline,
    offline_since_ts: nowTs
  };
}

function handleMissingLastKnownNode(
  state: OfflineTrackerState,
  id: string,
  prev: TopologyNode,
  liveConnectedIds: ReadonlySet<string>,
  nowTs: number
): void {
  if (prev.type === 'hub' || isMacLinkedToOtherNode(id, prev.mac, state.nodeIdentities)) {
    evictLastKnownNode(state, id);
    return;
  }
  const ov = state.nodeOverrides.get(id);
  const retained = isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal');
  const prevLink = state.lastKnownLinks.get(id);
  const parentId = prevLink?.source;
  // Bypass anti-cascade skip/evict for saved or critical nodes so they always enter offline_nodes.
  if (!retained && parentId && parentId !== id && !liveConnectedIds.has(parentId)) {
    if (!isParentTracked(state, parentId)) evictLastKnownNode(state, id);
    return;
  }
  if ((state.offlineRetentionHours > 0 || retained) && !state.offlineNodes.has(id)) {
    const entry = buildOfflineNodeEntry(state, id, prev, prevLink, nowTs);
    state.db.recordOfflineNode(entry);
    state.offlineNodes.set(id, entry);
  }
  evictLastKnownNode(state, id);
}

export function syncOfflineTransitions(
  state: OfflineTrackerState,
  liveConnectedIds: ReadonlySet<string>,
  presentIds: ReadonlySet<string>,
  nowTs: number
): void {
  for (const [id, prev] of state.lastKnownNodes) {
    if (liveConnectedIds.has(id) || presentIds.has(id)) continue;
    handleMissingLastKnownNode(state, id, prev, liveConnectedIds, nowTs);
  }
}
