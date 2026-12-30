/**
 * Leaf port-label and managed-device name lookup helpers shared across topology tree
 * and access-port modules without pulling in the full tree inference graph.
 */
import { normName } from '../shared/normalize.ts';

export const WAN_NAME_RE = /(isp|wan|pppoe)/i;

export function buildUniqueNameToId(
  devices: Iterable<{ readonly id: string; readonly name?: string | null }>
): Map<string, string> {
  const list = [...devices];
  const nameCounts = new Map<string, number>();
  for (const d of list) {
    const nm = normName(d.name);
    if (nm) nameCounts.set(nm, (nameCounts.get(nm) ?? 0) + 1);
  }
  const uniqueNameToId = new Map<string, string>();
  for (const d of list) {
    const nm = normName(d.name);
    if (nm && nameCounts.get(nm) === 1) uniqueNameToId.set(nm, d.id);
  }
  return uniqueNameToId;
}

export function resolvePortLabelManagedDeviceId(
  portLabel: string | null | undefined,
  ownerId: string,
  uniqueNameToId: ReadonlyMap<string, string>
): string | null {
  if (!portLabel) return null;
  for (const match of portLabel.matchAll(/\(([^()]+)\)/g)) {
    const nm = normName(match[1]);
    if (!nm) continue;
    const devId = uniqueNameToId.get(nm);
    if (devId && devId !== ownerId) return devId;
  }
  return null;
}
