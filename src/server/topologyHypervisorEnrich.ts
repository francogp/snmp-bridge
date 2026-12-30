/**
 * Hypervisor multi-NIC deduplication and uplink port metadata enrichment for topology nodes.
 */
import { shortPortLabel } from '../shared/format.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';

interface MergedNicMeta {
  readonly names: string[];
  readonly nameKeys: Set<string>;
  readonly routerComments: string[];
  readonly routerCommentKeys: Set<string>;
}

function addUniqueText(
  list: string[],
  seen: Set<string>,
  raw: string | null | undefined,
  skipValue: string | null | undefined
): void {
  const val = raw?.trim();
  if (!val || (skipValue && val === skipValue.trim())) return;
  const key = val.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(val);
}

function recordNicMeta(map: Map<string, MergedNicMeta>, node: TopologyNode): void {
  if (!node.ip) return;
  let entry = map.get(node.ip);
  if (!entry) {
    entry = { names: [], nameKeys: new Set(), routerComments: [], routerCommentKeys: new Set() };
    map.set(node.ip, entry);
  }
  addUniqueText(entry.names, entry.nameKeys, node.name, node.ip);
  addUniqueText(entry.routerComments, entry.routerCommentKeys, node.router_comment, node.ip);
}

function resolveMergedNicLabels(
  n: TopologyNode,
  nicMetaByIp: ReadonlyMap<string, MergedNicMeta>
): { readonly name?: string; readonly router_comment?: string } {
  if (!n.is_hypervisor || !n.ip) return {};
  const nicMeta = nicMetaByIp.get(n.ip);
  if (!nicMeta) return {};
  const mergedName = !n.custom_name && nicMeta.names.length > 0 ? nicMeta.names.join(' · ') : '';
  const mergedRouterComment =
    nicMeta.routerComments.length > 0 ? nicMeta.routerComments.join(' · ') : '';
  return {
    ...(mergedName && mergedName !== n.name ? { name: mergedName } : {}),
    ...(mergedRouterComment && mergedRouterComment !== (n.router_comment ?? '')
      ? { router_comment: mergedRouterComment }
      : {})
  };
}

function enrichNodeWithHypervisorMeta(
  n: TopologyNode,
  nodeById: ReadonlyMap<string, TopologyNode>,
  linkByTarget: ReadonlyMap<string, TopologyLink>,
  uplinkPortsByIp: ReadonlyMap<string, ReadonlySet<string>>,
  nicMetaByIp: ReadonlyMap<string, MergedNicMeta>
): TopologyNode {
  const incoming = linkByTarget.get(n.id);
  if (!incoming) return n;
  const parent = nodeById.get(incoming.source);
  const isParentVirtualHost =
    (parent?.type === 'hub' && parent.hub_kind === 'virtual_host') ||
    parent?.is_hypervisor === true;
  const rawPort =
    incoming.label?.trim() ||
    (isParentVirtualHost ? linkByTarget.get(parent.id)?.label?.trim() : '');
  const uplinkPort = rawPort ? shortPortLabel(rawPort) : undefined;
  const hvPortsSet = n.is_hypervisor && n.ip ? uplinkPortsByIp.get(n.ip) : undefined;
  const uplinkPorts = hvPortsSet && hvPortsSet.size > 0 ? [...hvPortsSet].sort() : undefined;
  const hvId = isParentVirtualHost && !n.hypervisor_id ? parent.id : undefined;
  const hvName = isParentVirtualHost && !n.hypervisor_name ? parent.name : undefined;
  const nicLabels = resolveMergedNicLabels(n, nicMetaByIp);
  if (
    !uplinkPort &&
    !uplinkPorts &&
    !hvId &&
    !hvName &&
    !nicLabels.name &&
    !nicLabels.router_comment
  ) {
    return n;
  }
  return {
    ...n,
    ...nicLabels,
    ...(uplinkPort ? { uplink_port: uplinkPort } : {}),
    ...(uplinkPorts ? { uplink_ports: uplinkPorts } : {}),
    ...(hvId ? { hypervisor_id: hvId } : {}),
    ...(hvName ? { hypervisor_name: hvName } : {})
  };
}

export function enrichHypervisorAndUplinkPorts(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): TopologyNode[] {
  const placedHypervisorIps = new Set<string>();
  const nicMetaByIp = new Map<string, MergedNicMeta>();
  const dedupedNodes: TopologyNode[] = [];
  for (const n of nodes) {
    if (n.is_hypervisor && n.ip && n.source?.startsWith('fdb')) {
      placedHypervisorIps.add(n.ip);
    }
  }
  for (const n of nodes) {
    if (n.is_hypervisor && n.ip && placedHypervisorIps.has(n.ip)) {
      recordNicMeta(nicMetaByIp, n);
    }
    // Drop secondary arp:* cards belonging to an already-placed physical hypervisor IP (e.g. second NIC).
    if (n.is_hypervisor && n.ip && n.source?.startsWith('arp') && placedHypervisorIps.has(n.ip)) {
      continue;
    }
    dedupedNodes.push(n);
  }
  const nodeById = new Map<string, TopologyNode>(dedupedNodes.map((n) => [n.id, n]));
  const linkByTarget = new Map<string, TopologyLink>();
  for (const l of links) {
    if (!linkByTarget.has(l.target)) linkByTarget.set(l.target, l);
  }
  const uplinkPortsByIp = new Map<string, Set<string>>();
  for (const n of nodes) {
    if (!n.is_hypervisor || !n.ip) continue;
    const rawPort = linkByTarget.get(n.id)?.label?.trim();
    if (!rawPort || rawPort.toLowerCase() === 'snmpv3') continue;
    let set = uplinkPortsByIp.get(n.ip);
    if (!set) {
      set = new Set<string>();
      uplinkPortsByIp.set(n.ip, set);
    }
    set.add(shortPortLabel(rawPort));
  }
  return dedupedNodes.map((n) =>
    enrichNodeWithHypervisorMeta(n, nodeById, linkByTarget, uplinkPortsByIp, nicMetaByIp)
  );
}
