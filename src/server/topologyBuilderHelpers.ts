/**
 * Pure anchor-invalidation, MAC seeding, parent-map enrichment, and IP ownership
 * index helpers extracted from `topologyBuilder.ts`.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { DbNodeIdentity } from './db.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { TopologyBuildInput } from './topologyBuildTypes.ts';
import { resolveEndpointNodeId } from './topologyEndpointHelpers.ts';
import { MAX_STALE_MISSES } from './topologyNodeUtils.ts';
import { inferMultiDeviceTree, type ParentTuple } from './topologyTree.ts';

function isAnchorPortHijacked(
  sw: ManagedDevice,
  mac: string,
  ifIndex: number,
  managedMacs: ReadonlySet<string>
): boolean {
  if (sw.last_ok_ts === null || sw.miss_count >= MAX_STALE_MISSES) return false;
  const isPortUp =
    sw.role === 'router'
      ? sw.metrics?.interfaces?.find((it) => it.if_index === ifIndex)?.status === 'up'
      : sw.metrics?.ports?.find((p) => p.if_index === ifIndex)?.status === 'up';
  if (!isPortUp) return false;
  const otherMacs = new Set<string>();
  let hasSelf = false;
  for (const row of sw.topo?.fdb ?? []) {
    if (row.if_index !== ifIndex || managedMacs.has(row.mac)) continue;
    if (row.mac === mac) {
      hasSelf = true;
      continue;
    }
    otherMacs.add(row.mac);
  }
  return !hasSelf && otherMacs.size === 1;
}

export function collectInvalidatedAnchorMacs(
  input: TopologyBuildInput,
  managedMacs: ReadonlySet<string>,
  anchorDeletes: Set<string>
): Set<string> {
  const invalidated = new Set<string>();
  if (!input.portAnchors?.size || input.wifiData.stale) return invalidated;

  const activeWifiMacs = new Set<string>();
  for (const cl of input.wifiData.clients) {
    const m = normalizeMac(cl.mac);
    if (m) activeWifiMacs.add(m);
  }
  for (const m of input.routerWifiClients?.keys() ?? []) {
    const nm = normalizeMac(m);
    if (nm) activeWifiMacs.add(nm);
  }

  for (const [rawMac, anchor] of input.portAnchors) {
    const mac = normalizeMac(rawMac);
    if (!mac) continue;
    const sw = input.devices.get(anchor.switch_id);
    if (
      activeWifiMacs.has(mac) ||
      (sw && isAnchorPortHijacked(sw, mac, anchor.if_index, managedMacs))
    ) {
      invalidated.add(mac);
      anchorDeletes.add(mac);
    }
  }
  return invalidated;
}

export function seedInitialPlacedMacs(
  input: TopologyBuildInput,
  managedMacs: ReadonlySet<string>,
  lanArpByIp: ReadonlyMap<string, string>
): { placedMacs: Set<string>; apMacs: Set<string> } {
  const placedMacs = new Set<string>(managedMacs);
  for (const target of input.settings.nvrTargets) {
    const res = input.nvrResults.get(target.hostKey);
    if (!res?.data) continue;
    const nvrMac = res.data.mac ?? lanArpByIp.get(target.hostKey);
    if (nvrMac) placedMacs.add(nvrMac);
  }
  const apMacs = new Set<string>();
  for (const ap of input.wifiData.aps) {
    const apMac = normalizeMac(ap.mac) ?? (ap.ip ? (lanArpByIp.get(ap.ip) ?? null) : null);
    if (apMac) {
      apMacs.add(apMac);
      placedMacs.add(apMac);
    }
  }
  return { placedMacs, apMacs };
}

export function enrichAndPersistParentMap(
  routers: readonly ManagedDevice[],
  switches: readonly ManagedDevice[],
  lanArpByIp: ReadonlyMap<string, string>,
  input: TopologyBuildInput
): {
  managedMacs: Set<string>;
  parentMap: Map<string, ParentTuple>;
  depthMap: Map<string, number>;
} {
  const managedMacs = new Set<string>();
  for (const d of [...routers, ...switches]) {
    const arpMac = lanArpByIp.get(d.ip);
    if (arpMac) d.macs.add(arpMac);
    for (const m of d.macs) managedMacs.add(m);
  }
  const { parentMap, depthMap } = inferMultiDeviceTree(
    routers,
    switches,
    input.lldpById,
    input.lastParents
  );
  for (const [sid, [pid, pp, cp, ev]] of parentMap) {
    if (ev !== 'wan_arp') input.lastParents.set(sid, [pid, pp, cp]);
  }
  return { managedMacs, parentMap, depthMap };
}

export function buildIpOwnershipIndices(
  devices: Iterable<ManagedDevice>,
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): {
  readonly managedIpToId: Map<string, string>;
  readonly dhcpOwnerNodesByIp: Map<string, Set<string>>;
} {
  const managedIpToId = new Map<string, string>();
  for (const dev of devices) {
    if (dev.ip) managedIpToId.set(dev.ip, dev.id);
    for (const altIp of dev.alt_ips ?? []) {
      if (altIp) managedIpToId.set(altIp, dev.id);
    }
  }
  const dhcpOwnerNodesByIp = new Map<string, Set<string>>();
  for (const [mac, lease] of dhcpLeases) {
    if (!lease.ip || lease.disabled || lease.invalid) continue;
    const ownerId = resolveEndpointNodeId(mac, nodeIdentities);
    let set = dhcpOwnerNodesByIp.get(lease.ip);
    if (!set) {
      set = new Set<string>();
      dhcpOwnerNodesByIp.set(lease.ip, set);
    }
    set.add(ownerId);
  }
  return { managedIpToId, dhcpOwnerNodesByIp };
}
