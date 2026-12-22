/**
 * Critical-node snapshot builders and change-detection helpers for persistent offline retention.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { CriticalNodeSnapshot, DbNodeOverride } from './db.ts';

export function buildCriticalSnapshot(
  node: TopologyNode,
  link: TopologyLink | undefined,
  nowTs: number
): CriticalNodeSnapshot {
  return {
    last_name: node.real_name ?? node.name,
    last_type: node.type,
    last_ip: node.ip ?? null,
    last_mac: node.mac ?? null,
    last_parent_id: link?.source ?? null,
    last_parent_label: link?.label ?? null,
    last_seen_ts: nowTs
  };
}

export function hasCriticalSnapshotChanged(
  snap: CriticalNodeSnapshot,
  ov: DbNodeOverride
): boolean {
  return (
    snap.last_name !== ov.last_name ||
    snap.last_type !== ov.last_type ||
    snap.last_ip !== ov.last_ip ||
    snap.last_mac !== ov.last_mac ||
    snap.last_parent_id !== ov.last_parent_id ||
    snap.last_parent_label !== ov.last_parent_label
  );
}
