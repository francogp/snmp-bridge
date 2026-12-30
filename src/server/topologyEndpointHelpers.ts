/**
 * Leaf endpoint node-id resolution, manual linked MAC indexing, and parent link helpers.
 */
import { canonicalEndpointId } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyLink } from '../shared/types.ts';
import type { DbNodeIdentity } from './db.ts';

export function resolveEndpointNodeId(
  mac: string,
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): string {
  const norm = normalizeMac(mac);
  if (!norm) return canonicalEndpointId(mac);
  const ident = nodeIdentities?.get(`mac:${norm}`);
  return ident ? ident.node_id : canonicalEndpointId(norm);
}

export function collectManualLinkedMacsByNodeId(
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!nodeIdentities) return out;
  for (const ident of nodeIdentities.values()) {
    if (ident.id_type !== 'mac' || ident.source !== 'manual') continue;
    const mac = normalizeMac(ident.id_value);
    if (!mac) continue;
    const list = out.get(ident.node_id);
    if (list) list.push(mac);
    else out.set(ident.node_id, [mac]);
  }
  for (const list of out.values()) list.sort();
  return out;
}

export function setParentLink(links: TopologyLink[], link: TopologyLink): void {
  if (link.source === link.target) return;
  const idx = links.findIndex((l) => l.target === link.target);
  if (idx >= 0) {
    links[idx] = link;
  } else {
    links.push(link);
  }
}
