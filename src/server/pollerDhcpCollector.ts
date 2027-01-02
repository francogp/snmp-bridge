/**
 * RouterOS REST DHCP, ARP comments, Simple Queues, and Wi-Fi registration collector helpers.
 */
import type { DhcpConflictEntry } from '../shared/ipConflicts.ts';
import type { RouterRestTarget } from './config.ts';
import {
  collectDhcpLeasesWithConflicts,
  type DhcpLeaseEntry,
  type RawDhcpConflict
} from './dhcpClient.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import {
  collectArpComments,
  mergeMultiRouterNameEntries,
  mergeRouterNameEntries
} from './routerArpComments.ts';
import { collectSimpleQueuesRest, type SimpleQueueRestEntry } from './routerQueues.ts';
import {
  collectRouterWifiClients,
  mergeRouterWifiMaps,
  type RouterWifiClient
} from './routerWifi.ts';

export interface DhcpCollectorState {
  readonly targets: readonly RouterRestTarget[];
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly routerLeasesByHost: Map<string, Map<string, DhcpLeaseEntry>>;
  readonly routerDhcpConflictsByHost: Map<string, RawDhcpConflict[]>;
  readonly routerArpByHost: Map<string, Map<string, DhcpLeaseEntry>>;
  readonly routerNamesByHost: Map<string, Map<string, DhcpLeaseEntry>>;
  readonly routerQueuesByHost: Map<string, SimpleQueueRestEntry[]>;
  readonly routerWifiByHost: Map<string, Map<string, RouterWifiClient>>;
  readonly routerRestOkHosts?: Set<string>;
  dhcpLeases: Map<string, DhcpLeaseEntry>;
  routerWifiClients: Map<string, RouterWifiClient>;
  dhcpConflicts: DhcpConflictEntry[];
}

function computeDhcpFingerprint(
  dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>,
  routerWifiClients: ReadonlyMap<string, RouterWifiClient>,
  dhcpConflicts: readonly DhcpConflictEntry[],
  routerQueuesByHost: ReadonlyMap<string, readonly SimpleQueueRestEntry[]>
): string {
  const leases = [...dhcpLeases.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([mac, e]) => [mac, e.ip, e.hostname ?? '', e.comment ?? '', e.status ?? '']);
  const wifi = [...routerWifiClients.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([mac, c]) => [
      mac,
      c.ip ?? '',
      c.hostname ?? '',
      c.iface ?? '',
      c.ssid ?? '',
      c.band,
      c.rssi ?? null
    ]);
  const conflicts = [...dhcpConflicts]
    .sort((a, b) =>
      `${a.scope}|${a.ip}|${a.mac ?? ''}`.localeCompare(`${b.scope}|${b.ip}|${b.mac ?? ''}`)
    )
    .map((c) => [c.scope, c.ip, c.mac ?? '', c.status]);
  const queues = [...routerQueuesByHost.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, list]) => [
      host,
      [...list]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((q) => [q.name, q.parent ?? '', q.order, q.disabled, q.invalid, q.max_limit ?? ''])
    ]);
  return JSON.stringify([leases, wifi, conflicts, queues]);
}

export async function collectDhcpBatch(state: DhcpCollectorState): Promise<string> {
  const { targets } = state;
  await Promise.allSettled(
    targets.map(async (target) => {
      const [leasesRes, arpRes, queuesRes, wifiRes] = await Promise.allSettled([
        collectDhcpLeasesWithConflicts(target),
        collectArpComments(target),
        collectSimpleQueuesRest(target),
        collectRouterWifiClients(target)
      ]);
      if (leasesRes.status === 'fulfilled') {
        state.routerLeasesByHost.set(target.hostname, leasesRes.value.leases);
        state.routerDhcpConflictsByHost.set(target.hostname, leasesRes.value.conflicts);
      }
      if (arpRes.status === 'fulfilled') {
        state.routerArpByHost.set(target.hostname, arpRes.value);
      }
      if (leasesRes.status === 'fulfilled' || arpRes.status === 'fulfilled') {
        const leases =
          state.routerLeasesByHost.get(target.hostname) ?? new Map<string, DhcpLeaseEntry>();
        const arpComments =
          state.routerArpByHost.get(target.hostname) ?? new Map<string, DhcpLeaseEntry>();
        state.routerNamesByHost.set(target.hostname, mergeRouterNameEntries(leases, arpComments));
      }
      if (queuesRes.status === 'fulfilled') {
        state.routerQueuesByHost.set(target.hostname, queuesRes.value);
      }
      if (wifiRes.status === 'fulfilled') {
        state.routerWifiByHost.set(target.hostname, wifiRes.value);
      }
      if (state.routerRestOkHosts) {
        const anyOk =
          leasesRes.status === 'fulfilled' ||
          arpRes.status === 'fulfilled' ||
          queuesRes.status === 'fulfilled' ||
          wifiRes.status === 'fulfilled';
        if (anyOk) state.routerRestOkHosts.add(target.hostname);
        else state.routerRestOkHosts.delete(target.hostname);
      }
    })
  );
  const orderedMaps: ReadonlyMap<string, DhcpLeaseEntry>[] = [];
  const orderedWifiMaps: ReadonlyMap<string, RouterWifiClient>[] = [];
  for (const target of targets) {
    const m = state.routerNamesByHost.get(target.hostname);
    if (m) orderedMaps.push(m);
    const wm = state.routerWifiByHost.get(target.hostname);
    if (wm) orderedWifiMaps.push(wm);
  }
  if (orderedMaps.length > 0) {
    state.dhcpLeases = mergeMultiRouterNameEntries(orderedMaps);
  }
  if (orderedWifiMaps.length > 0) {
    state.routerWifiClients = mergeRouterWifiMaps(orderedWifiMaps);
  }
  const routerDevices = [...state.devices.values()].filter((d) => d.role === 'router');
  const singleRouter = routerDevices.length <= 1;
  const routerIdByIp = new Map<string, string>();
  for (const r of routerDevices) routerIdByIp.set(r.ip, r.id);
  const nextConflicts: DhcpConflictEntry[] = [];
  for (const target of targets) {
    const rawConflicts = state.routerDhcpConflictsByHost.get(target.hostname);
    if (!rawConflicts?.length) continue;
    const scope = singleRouter ? 'lan' : (routerIdByIp.get(target.hostname) ?? target.hostname);
    for (const c of rawConflicts) {
      nextConflicts.push({ ...c, scope });
    }
  }
  state.dhcpConflicts = nextConflicts;
  return computeDhcpFingerprint(
    state.dhcpLeases,
    state.routerWifiClients,
    state.dhcpConflicts,
    state.routerQueuesByHost
  );
}
