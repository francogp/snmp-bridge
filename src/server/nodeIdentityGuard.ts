/**
 * Shared guard detecting whether a node or MAC is already linked to another canonical node.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { DbNodeIdentity } from './db.ts';

export function isMacLinkedToOtherNode(
  nodeId: string,
  mac: string | null | undefined,
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): boolean {
  if (!nodeIdentities?.size) return false;
  const candidates: string[] = [];
  const normMac = normalizeMac(mac);
  if (normMac) candidates.push(normMac);
  if (nodeId.startsWith('dev:')) {
    const idMac = normalizeMac(nodeId.slice('dev:'.length));
    if (idMac && idMac !== normMac) candidates.push(idMac);
  }
  for (const m of candidates) {
    const ident = nodeIdentities.get(`mac:${m}`);
    if (ident && ident.node_id !== nodeId) return true;
  }
  return false;
}
