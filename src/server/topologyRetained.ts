/**
 * Retained critical and offline node synthesis helpers for topology assembly.
 */
import { isDeviceKind } from '../shared/deviceKinds.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { DbNodeOverride, DbOfflineNode } from './db.ts';

const SECONDS_PER_HOUR = 3600;
const MS_PER_SECOND = 1000;

export interface RetainedNodesInput {
  readonly settings: { readonly offlineRetentionHours: number };
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly lastKnownNodes?: ReadonlyMap<string, TopologyNode>;
  readonly lastKnownLinks?: ReadonlyMap<string, TopologyLink>;
  readonly offlineNodes?: ReadonlyMap<string, DbOfflineNode>;
  readonly offlineRetentionHours?: number;
  readonly nowTs?: number;
}

const VALID_NODE_TYPES: ReadonlySet<string> = new Set<TopologyNode['type']>([
  'wan',
  'router',
  'switch',
  'hub',
  'nvr',
  'ap',
  'camera',
  'wifi_client',
  'host'
]);

function isTopologyNodeType(value: string): value is TopologyNode['type'] {
  return VALID_NODE_TYPES.has(value);
}

function buildRetainedOfflineNode(
  nodeId: string,
  ov: DbNodeOverride,
  memNode: TopologyNode | undefined
): TopologyNode {
  const resolvedLabel = (ov.display_name ?? memNode?.name ?? ov.last_name)?.trim();
  if (!resolvedLabel) {
    throw new Error(`Critical node '${nodeId}' is missing a display name snapshot`);
  }
  const rawType = memNode?.type ?? ov.last_type ?? 'host';
  if (!isTopologyNodeType(rawType)) {
    throw new Error(`Critical node '${nodeId}' has invalid persisted type '${rawType}'`);
  }
  return {
    id: nodeId,
    type: rawType,
    name: resolvedLabel,
    real_name: memNode?.real_name ?? ov.last_name ?? null,
    custom_name: ov.display_name ?? null,
    ip: memNode?.ip ?? ov.last_ip ?? null,
    mac: memNode?.mac ?? ov.last_mac ?? null,
    ...(ov.icon_kind && isDeviceKind(ov.icon_kind) ? { icon_kind: ov.icon_kind } : {}),
    status: 'down',
    source: 'critical_retained',
    critical: true
  };
}

function collectNormalizedMacs(nodes: readonly TopologyNode[]): Set<string> {
  const macs = new Set<string>();
  for (const n of nodes) {
    const nm = normalizeMac(n.mac);
    if (nm) macs.add(nm);
  }
  return macs;
}

function resolveRetainedParent(
  nodeId: string,
  ov: DbNodeOverride,
  seen: ReadonlySet<string>,
  lastKnownLinks: RetainedNodesInput['lastKnownLinks'],
  fallbackParentId: string | undefined
): { parentId: string | undefined; linkLabel: string | undefined } {
  const lastLink = lastKnownLinks?.get(nodeId);
  if (lastLink && lastLink.source !== nodeId && seen.has(lastLink.source)) {
    return { parentId: lastLink.source, linkLabel: lastLink.label ?? undefined };
  }
  if (ov.last_parent_id && ov.last_parent_id !== nodeId && seen.has(ov.last_parent_id)) {
    return { parentId: ov.last_parent_id, linkLabel: ov.last_parent_label ?? undefined };
  }
  return { parentId: fallbackParentId, linkLabel: undefined };
}

export function appendRetainedCriticalNodes(
  input: RetainedNodesInput,
  seen: Set<string>,
  nodes: TopologyNode[],
  links: TopologyLink[],
  fallbackParentId: string | undefined
): void {
  if (!input.nodeOverrides) return;
  const seenMacs = collectNormalizedMacs(nodes);
  for (const [nodeId, ov] of input.nodeOverrides) {
    if (!ov.critical || seen.has(nodeId)) continue;
    const memNode = input.lastKnownNodes?.get(nodeId);
    const retainedMac = normalizeMac(memNode?.mac ?? ov.last_mac);
    if (retainedMac && seenMacs.has(retainedMac)) continue;
    const retained = buildRetainedOfflineNode(nodeId, ov, memNode);
    const { parentId, linkLabel } = resolveRetainedParent(
      nodeId,
      ov,
      seen,
      input.lastKnownLinks,
      fallbackParentId
    );
    seen.add(nodeId);
    if (retainedMac) seenMacs.add(retainedMac);
    nodes.push(retained);
    if (parentId && parentId !== nodeId) {
      links.push({
        source: parentId,
        target: nodeId,
        ...(linkLabel ? { label: linkLabel } : {}),
        status: 'down'
      });
    }
  }
}

function buildRetainedOfflineEntry(
  nodeId: string,
  off: DbOfflineNode,
  ov: DbNodeOverride | undefined
): TopologyNode | null {
  if (!isTopologyNodeType(off.node_type)) return null;
  const custom = ov?.display_name?.trim();
  return {
    id: nodeId,
    type: off.node_type,
    name: custom || off.name,
    ...(custom ? { custom_name: custom, real_name: off.name } : {}),
    ...(off.ip ? { ip: off.ip } : {}),
    ...(off.mac ? { mac: off.mac } : {}),
    ...(off.vendor ? { vendor: off.vendor } : {}),
    ...(ov?.icon_kind && isDeviceKind(ov.icon_kind) ? { icon_kind: ov.icon_kind } : {}),
    ...(ov?.ignore_alerts ? { ignore_alerts: true } : {}),
    status: 'down',
    source: 'offline_retained'
  };
}

export function appendRetainedOfflineNodes(
  input: RetainedNodesInput,
  seen: Set<string>,
  nodes: TopologyNode[],
  links: TopologyLink[],
  fallbackParentId: string | undefined
): void {
  if (!input.offlineNodes || !input.offlineNodes.size) return;
  const retentionHours = input.offlineRetentionHours ?? input.settings.offlineRetentionHours;
  if (retentionHours <= 0) return;
  const nowSec =
    input.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  const cutoff = nowSec - retentionHours * SECONDS_PER_HOUR;
  const seenMacs = collectNormalizedMacs(nodes);

  for (const [nodeId, off] of input.offlineNodes) {
    if (seen.has(nodeId) || off.offline_since_ts < cutoff) continue;
    if (off.node_type === 'hub') continue;
    const offMac = normalizeMac(off.mac);
    if (offMac && seenMacs.has(offMac)) continue;
    const retainedNode = buildRetainedOfflineEntry(nodeId, off, input.nodeOverrides?.get(nodeId));
    if (!retainedNode) continue;
    seen.add(nodeId);
    if (offMac) seenMacs.add(offMac);
    nodes.push(retainedNode);
    const parentId =
      off.parent_id && off.parent_id !== nodeId && seen.has(off.parent_id)
        ? off.parent_id
        : fallbackParentId;
    if (!parentId || parentId === nodeId) continue;
    const linkLabel = parentId === off.parent_id ? (off.parent_label ?? undefined) : undefined;
    links.push({
      source: parentId,
      target: nodeId,
      ...(linkLabel ? { label: linkLabel } : {}),
      status: 'down'
    });
  }
}
