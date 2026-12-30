/**
 * Leaf FDB grouping and uplink-port predicates shared by router, switch, and port lookup modules.
 */
import { isWirelessInterfaceName } from '../shared/linkQuality.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import { IF_TYPE_IEEE80211 } from './snmpOids.ts';
import type { SnmpInterfaceMetric } from './snmpTypes.ts';
import { resolvePortLabelManagedDeviceId } from './topologyTreeLabels.ts';

export function resolveRouterPortLabels(
  iface: SnmpInterfaceMetric | undefined,
  ifName: string
): { readonly label: string; readonly display: string } {
  const isWireless = iface?.if_type === IF_TYPE_IEEE80211 || isWirelessInterfaceName(ifName);
  const rawAlias = isWireless ? '' : (iface?.alias?.trim() ?? '');
  const customAlias = rawAlias && rawAlias.toLowerCase() !== ifName.toLowerCase() ? rawAlias : '';
  return {
    label: customAlias || ifName,
    display: customAlias ? `${ifName} (${customAlias})` : ifName
  };
}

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
