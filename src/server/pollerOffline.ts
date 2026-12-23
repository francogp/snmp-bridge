/**
 * Pure offline-node retention and anti-cascade transition helpers for BridgeState.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { DbNodeOverride, DbOfflineNode, MetricsDB } from './db.ts';
import type { ManagedDevice } from './pollerUtils.ts';

export interface OfflineTrackerState {
  readonly db: MetricsDB;
  readonly offlineRetentionHours: number;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly nodeOverrides: ReadonlyMap<string, DbNodeOverride>;
  readonly offlineNodes: Map<string, DbOfflineNode>;
  readonly lastKnownNodes: Map<string, TopologyNode>;
  readonly lastKnownLinks: Map<string, TopologyLink>;
  readonly lastOnlineTs: Map<string, number>;
}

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

export function buildUnpinnedOfflineEntry(
  state: OfflineTrackerState,
  nodeId: string,
  prevOv: DbNodeOverride | undefined,
  nowTs: number
): DbOfflineNode | null {
  if (!prevOv?.critical || state.offlineRetentionHours <= 0) return null;
  const memNode = state.lastKnownNodes.get(nodeId);
  const memLink = state.lastKnownLinks.get(nodeId);
  const resolvedName = (
    memNode?.real_name ??
    memNode?.name ??
    prevOv.last_name ??
    prevOv.display_name
  )?.trim();
  if (!resolvedName) {
    throw new Error(`Cannot transition unpinned critical node '${nodeId}' without a name`);
  }
  return {
    node_id: nodeId,
    name: resolvedName,
    node_type: memNode?.type ?? prevOv.last_type ?? 'host',
    ip: memNode?.ip ?? prevOv.last_ip ?? null,
    mac: memNode?.mac ?? prevOv.last_mac ?? null,
    vendor: memNode?.vendor ?? null,
    parent_id: memLink?.source ?? prevOv.last_parent_id ?? null,
    parent_label: memLink?.label ?? prevOv.last_parent_label ?? null,
    last_online_ts: state.lastOnlineTs.get(nodeId) ?? prevOv.last_seen_ts ?? nowTs,
    offline_since_ts: nowTs
  };
}

export function commitUnpinnedOfflineTransition(
  state: OfflineTrackerState,
  nodeId: string,
  entry: DbOfflineNode | null
): void {
  if (entry) {
    state.db.clearOfflineNodes([nodeId]);
    state.db.recordOfflineNode(entry);
    state.offlineNodes.set(nodeId, entry);
  }
  evictLastKnownNode(state, nodeId);
}

export function syncOfflineTransitions(
  state: OfflineTrackerState,
  liveConnectedIds: ReadonlySet<string>,
  presentIds: ReadonlySet<string>,
  nowTs: number
): void {
  for (const [id, prev] of state.lastKnownNodes) {
    if (liveConnectedIds.has(id) || presentIds.has(id)) continue;
    if (prev.type === 'hub') {
      evictLastKnownNode(state, id);
      continue;
    }
    if (state.nodeOverrides.get(id)?.critical) continue;
    const prevLink = state.lastKnownLinks.get(id);
    const parentId = prevLink?.source;
    if (parentId && parentId !== id && !liveConnectedIds.has(parentId)) {
      if (!isParentTracked(state, parentId)) evictLastKnownNode(state, id);
      continue;
    }
    if (state.offlineRetentionHours > 0 && !state.offlineNodes.has(id)) {
      const lastOnline = state.lastOnlineTs.get(id);
      if (lastOnline === undefined) {
        throw new Error(`Missing lastOnlineTs invariant for node '${id}'`);
      }
      const entry: DbOfflineNode = {
        node_id: id,
        name: prev.real_name ?? prev.name,
        node_type: prev.type,
        ip: prev.ip ?? null,
        mac: prev.mac ?? null,
        vendor: prev.vendor ?? null,
        parent_id: parentId ?? null,
        parent_label: prevLink?.label ?? null,
        last_online_ts: lastOnline,
        offline_since_ts: nowTs
      };
      state.db.recordOfflineNode(entry);
      state.offlineNodes.set(id, entry);
    }
    evictLastKnownNode(state, id);
  }
}
