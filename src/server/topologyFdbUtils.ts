/**
 * Leaf FDB grouping and uplink-port predicates shared by router, switch, and port lookup modules.
 */
import type { ManagedDevice } from './pollerUtils.ts';
import { resolvePortLabelManagedDeviceId } from './topologyTreeLabels.ts';

export function isUplinkPort(
  sw: ManagedDevice,
  macsOnPort: ReadonlySet<string>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  portLabel?: string | null,
  apMacs?: ReadonlySet<string>
): boolean {
  for (const m of macsOnPort) {
    if (managedMacs.has(m) && !sw.macs.has(m)) return true;
    if (apMacs?.has(m)) return true;
  }
  return resolvePortLabelManagedDeviceId(portLabel, sw.id, managedNameToId) !== null;
}

export function groupFdbByPort(sw: ManagedDevice): Map<number, Set<string>> {
  const byPort = new Map<number, Set<string>>();
  for (const f of sw.topo?.fdb ?? []) {
    let set = byPort.get(f.if_index);
    if (!set) {
      set = new Set<string>();
      byPort.set(f.if_index, set);
    }
    set.add(f.mac);
  }
  return byPort;
}
