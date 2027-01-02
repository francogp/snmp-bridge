import { isDeviceKind } from '../shared/deviceKinds.ts';
/**
 * Unified retained offline and critical node synthesis helper for topology assembly.
 */
import type { DeviceProfile } from '../shared/deviceProfiles.ts';
import { normalizeMac } from '../shared/mac.ts';
import {
  DEFAULT_NODE_NAME_ORDER,
  type NodeNameSource,
  resolveDisplayNodeName
} from '../shared/nodeDisplayName.ts';
import {
  isRetainedState,
  isTopologyNodeType,
  isWifiBand,
  type TopologyLink,
  type TopologyNode
} from '../shared/types.ts';
import type { DbNodeIdentity, DbNodeOverride, DbOfflineNode, DbPortAnchor } from './db.ts';
import { isMacLinkedToOtherNode } from './nodeIdentityGuard.ts';
import type { ManagedDevice } from './pollerUtils.ts';

const SECONDS_PER_HOUR = 3600;
const MS_PER_SECOND = 1000;

export interface RetainedNodesInput {
  readonly settings: { readonly offlineRetentionHours: number };
  readonly devices?: ReadonlyMap<string, ManagedDevice>;
  readonly portAnchors?: ReadonlyMap<string, DbPortAnchor>;
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly deviceProfilesById?: ReadonlyMap<string, DeviceProfile>;
  readonly nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>;
  readonly placedMacs?: ReadonlySet<string>;
  readonly lastKnownNodes?: ReadonlyMap<string, TopologyNode>;
  readonly lastKnownLinks?: ReadonlyMap<string, TopologyLink>;
  readonly offlineNodes?: ReadonlyMap<string, DbOfflineNode>;
  readonly offlineRetentionHours?: number;
  readonly nameOrder?: readonly NodeNameSource[];
  readonly nowTs?: number;
}

function collectNormalizedMacs(nodes: readonly TopologyNode[]): Set<string> {
  const macs = new Set<string>();
  for (const n of nodes) {
    const nm = normalizeMac(n.mac);
    if (nm) macs.add(nm);
    for (const linked of n.linked_macs ?? []) {
      const lm = normalizeMac(linked);
      if (lm) macs.add(lm);
    }
  }
  return macs;
}

function resolveRetainedOverrideFields(
  ov: DbNodeOverride | undefined,
  deviceProfilesById?: ReadonlyMap<string, DeviceProfile>
): Pick<
  TopologyNode,
  | 'name_source'
  | 'icon_kind'
  | 'device_profile_id'
  | 'device_profile_icon_kind'
  | 'saved'
  | 'alert_mode'
  | 'wol_enabled'
  | 'ignore_label_drift'
  | 'status'
  | 'source'
> {
  const nameSource = ov?.name_source && ov.name_source !== 'auto' ? ov.name_source : undefined;
  const profileId = ov?.device_profile_id ?? null;
  const profile = profileId ? deviceProfilesById?.get(profileId) : undefined;
  const profileIconKind =
    profile?.icon_kind && isDeviceKind(profile.icon_kind) ? profile.icon_kind : null;
  const alertMode = ov?.alert_mode ?? 'normal';
  return {
    ...(nameSource ? { name_source: nameSource } : {}),
    ...(ov?.icon_kind && isDeviceKind(ov.icon_kind) ? { icon_kind: ov.icon_kind } : {}),
    ...(profileId
      ? { device_profile_id: profileId, device_profile_icon_kind: profileIconKind }
      : {}),
    saved: ov?.saved === true,
    alert_mode: alertMode,
    ...(ov?.wol_enabled === true ? { wol_enabled: true } : {}),
    ...(ov?.ignore_label_drift === true ? { ignore_label_drift: true } : {}),
    status: 'down' as const,
    source:
      alertMode === 'critical' ? ('critical_retained' as const) : ('offline_retained' as const)
  };
}

function buildRetainedOfflineEntry(
  nodeId: string,
  off: DbOfflineNode,
  ov: DbNodeOverride | undefined,
  nameOrder: readonly NodeNameSource[],
  deviceProfilesById?: ReadonlyMap<string, DeviceProfile>
): TopologyNode | null {
  if (!isTopologyNodeType(off.node_type)) return null;
  const custom = ov?.display_name?.trim();
  const hostName = off.name.trim();
  if (!custom && !hostName) {
    throw new Error(`Retained offline node '${nodeId}' is missing a display name snapshot`);
  }
  const baseDraft = {
    id: nodeId,
    type: off.node_type,
    name: custom || hostName,
    ...(custom ? { custom_name: custom } : {}),
    ...(hostName ? { host_name: hostName } : {}),
    ...(off.ip ? { ip: off.ip } : {}),
    ...(off.mac ? { mac: off.mac } : {}),
    ...(off.vendor ? { vendor: off.vendor } : {}),
    ...resolveRetainedOverrideFields(ov, deviceProfilesById)
  };
  const base = { ...baseDraft, name: resolveDisplayNodeName(baseDraft, nameOrder) };
  if (off.node_type === 'router') {
    return { ...base, type: 'router', detect_intruders: ov?.detect_intruders === true };
  }
  if (off.node_type === 'host' || off.node_type === 'wifi_client') {
    const band =
      isWifiBand(off.last_band) && off.last_band !== 'unknown' ? off.last_band : undefined;
    return { ...base, type: off.node_type, ...(band ? { band } : {}) };
  }
  return base;
}

const WIRED_ZERO_DBM_RE = /^wired\s+0dBm$/i;

interface RetainedResolveContext {
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly deviceProfilesById?: ReadonlyMap<string, DeviceProfile>;
  readonly nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>;
  readonly retentionHours: number;
  readonly cutoff: number;
  readonly seen: ReadonlySet<string>;
  readonly seenMacs: ReadonlySet<string>;
  readonly nameOrder: readonly NodeNameSource[];
}

function resolveRetainedOfflineNode(
  nodeId: string,
  off: DbOfflineNode,
  ctx: RetainedResolveContext
): { readonly node: TopologyNode; readonly mac: string | null } | null {
  if (ctx.seen.has(nodeId) || off.node_type === 'hub') return null;
  if (isMacLinkedToOtherNode(nodeId, off.mac, ctx.nodeIdentities)) return null;
  const ov = ctx.nodeOverrides?.get(nodeId);
  const retained = isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal');
  if (!retained && (ctx.retentionHours <= 0 || off.offline_since_ts < ctx.cutoff)) return null;
  const offMac = normalizeMac(off.mac);
  if (offMac && ctx.seenMacs.has(offMac)) return null;
  const node = buildRetainedOfflineEntry(nodeId, off, ov, ctx.nameOrder, ctx.deviceProfilesById);
  return node ? { node, mac: offMac } : null;
}

function resolveRetainedPortLabel(
  off: DbOfflineNode,
  portAnchors: ReadonlyMap<string, DbPortAnchor> | undefined,
  devices: ReadonlyMap<string, ManagedDevice> | undefined
): string | undefined {
  const MAX_STALE_MISSES = 3;
  const normMac = normalizeMac(off.mac);
  const anchor = normMac ? portAnchors?.get(normMac) : undefined;
  if (anchor && devices) {
    const sw = devices.get(anchor.switch_id);
    if (sw && sw.last_ok_ts !== null && sw.miss_count < MAX_STALE_MISSES) {
      if (sw.role === 'router') {
        const iface = sw.metrics?.interfaces?.find((it) => it.if_index === anchor.if_index);
        if (iface?.name) return iface.name;
      } else {
        const port = sw.metrics?.ports?.find((p) => p.if_index === anchor.if_index);
        if (port?.display) return port.display;
      }
    }
    if (anchor.port_label?.trim()) return anchor.port_label.trim();
  }
  const rawLabel = off.parent_label?.trim();
  const validBand =
    isWifiBand(off.last_band) && off.last_band !== 'unknown' ? off.last_band : undefined;
  return rawLabel && !WIRED_ZERO_DBM_RE.test(rawLabel) ? rawLabel : validBand;
}

function appendRetainedOfflineLink(
  off: DbOfflineNode,
  seen: ReadonlySet<string>,
  fallbackParentId: string | undefined,
  links: TopologyLink[],
  portAnchors?: ReadonlyMap<string, DbPortAnchor>,
  devices?: ReadonlyMap<string, ManagedDevice>
): void {
  const nodeId = off.node_id;
  const hasRealParent = Boolean(
    off.parent_id && off.parent_id !== nodeId && seen.has(off.parent_id)
  );
  const parentId = hasRealParent ? off.parent_id : fallbackParentId;
  if (!parentId || parentId === nodeId) return;
  const resolvedLabel = resolveRetainedPortLabel(off, portAnchors, devices);
  const linkLabel = hasRealParent ? resolvedLabel : undefined;
  links.push({
    source: parentId,
    target: nodeId,
    ...(linkLabel ? { label: linkLabel } : {}),
    ...(hasRealParent ? {} : { synthetic: true as const }),
    status: 'down'
  });
}

export function appendRetainedOfflineNodes(
  input: RetainedNodesInput,
  seen: Set<string>,
  nodes: TopologyNode[],
  links: TopologyLink[],
  fallbackParentId: string | undefined
): void {
  if (!input.offlineNodes?.size) return;
  const retentionHours = input.offlineRetentionHours ?? input.settings.offlineRetentionHours;
  const nowSec =
    input.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  const cutoff = nowSec - retentionHours * SECONDS_PER_HOUR;
  const seenMacs = collectNormalizedMacs(nodes);
  for (const d of input.devices?.values() ?? []) {
    for (const m of d.macs) {
      const nm = normalizeMac(m);
      if (nm) seenMacs.add(nm);
    }
  }
  for (const m of input.placedMacs ?? []) {
    const nm = normalizeMac(m);
    if (nm) seenMacs.add(nm);
  }

  // Pass 1: filter eligible entries, synthesize nodes, and populate seen/seenMacs.
  const resolveCtx: RetainedResolveContext = {
    nodeOverrides: input.nodeOverrides,
    deviceProfilesById: input.deviceProfilesById,
    nodeIdentities: input.nodeIdentities,
    retentionHours,
    cutoff,
    seen,
    seenMacs,
    nameOrder: input.nameOrder ?? DEFAULT_NODE_NAME_ORDER
  };
  const added: DbOfflineNode[] = [];
  for (const [nodeId, off] of input.offlineNodes) {
    const resolved = resolveRetainedOfflineNode(nodeId, off, resolveCtx);
    if (!resolved) continue;
    seen.add(nodeId);
    if (resolved.mac) seenMacs.add(resolved.mac);
    nodes.push(resolved.node);
    added.push(off);
  }

  // Pass 2: resolve parent links against the full seen set; stamp synthetic on fallback edges.
  for (const off of added) {
    appendRetainedOfflineLink(off, seen, fallbackParentId, links, input.portAnchors, input.devices);
  }
}
