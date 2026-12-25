/**
 * Vendor-agnostic Wi-Fi 7 MLO and LAA secondary-MAC correlation helpers.
 * Combines explicit protocol links (RouterOS mld-link-addresses, EasyMesh linked_macs)
 * with safe IP-less LAA /40 sibling deduplication across all switch/router FDB sources.
 */
import { macLaaKey, mergeLinkedMacs, normalizeMac } from '../shared/mac.ts';
import type { MeshClient, TopologyLink, TopologyNode } from '../shared/types.ts';
import type { DbNodeIdentity } from './db.ts';
import type { RouterWifiClient } from './routerWifi.ts';

function recordLinkedMac(
  linkedByPrimary: Map<string, Set<string>>,
  primaryMac: string,
  secondaryMac: string
): void {
  if (primaryMac === secondaryMac) return;
  const set = linkedByPrimary.get(primaryMac) ?? new Set<string>();
  set.add(secondaryMac);
  linkedByPrimary.set(primaryMac, set);
}

function addExplicitLinks(
  linkedByPrimary: Map<string, Set<string>>,
  placedMacs: Set<string>,
  primaryMac: string | null,
  rawLinks: readonly string[] | undefined
): void {
  if (!primaryMac || !rawLinks?.length) return;
  for (const raw of rawLinks) {
    const sec = normalizeMac(raw);
    if (!sec || sec === primaryMac) continue;
    recordLinkedMac(linkedByPrimary, primaryMac, sec);
    placedMacs.add(sec);
  }
}

export function seedExplicitLinkedMacs(
  wifiClients: readonly MeshClient[],
  routerWifiClients: ReadonlyMap<string, RouterWifiClient> | undefined,
  placedMacs: Set<string>,
  nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>
): Map<string, Set<string>> {
  const linkedByPrimary = new Map<string, Set<string>>();
  const liveWifiPrimaryMacs = new Set<string>();
  for (const client of wifiClients) {
    const mac = normalizeMac(client.mac);
    if (mac) liveWifiPrimaryMacs.add(mac);
    addExplicitLinks(linkedByPrimary, placedMacs, mac, client.linked_macs);
  }
  if (routerWifiClients) {
    for (const rw of routerWifiClients.values()) {
      liveWifiPrimaryMacs.add(rw.mac);
      addExplicitLinks(linkedByPrimary, placedMacs, rw.mac, rw.link_macs);
    }
  }
  if (nodeIdentities) {
    for (const ident of nodeIdentities.values()) {
      if (ident.id_type !== 'mac' || !ident.node_id.startsWith('dev:')) continue;
      const primaryMac = normalizeMac(ident.node_id.slice('dev:'.length));
      const secMac = normalizeMac(ident.id_value);
      if (!primaryMac || !secMac || primaryMac === secMac) continue;
      if (liveWifiPrimaryMacs.has(primaryMac)) {
        recordLinkedMac(linkedByPrimary, primaryMac, secMac);
        placedMacs.add(secMac);
      }
    }
  }
  return linkedByPrimary;
}

export function collapseLaaFdbDuplicates(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  linkedByPrimary: Map<string, Set<string>>
): { nodes: TopologyNode[]; links: TopologyLink[] } {
  const primaryByLaaKey = new Map<string, string>();
  for (const node of nodes) {
    if (!node.ip) continue;
    if (node.type !== 'wifi_client' && node.type !== 'host') continue;
    const mac = normalizeMac(node.mac);
    if (!mac) continue;
    const laa = macLaaKey(mac);
    if (laa && !laa.isLaa && !primaryByLaaKey.has(laa.key)) {
      primaryByLaaKey.set(laa.key, mac);
    }
  }

  const droppedIds = new Set<string>();
  const keptNodes: TopologyNode[] = [];
  for (const node of nodes) {
    const mac = normalizeMac(node.mac);
    const isCandidate =
      (node.type === 'host' || node.type === 'wifi_client') &&
      !node.ip &&
      !node.saved &&
      node.alert_mode !== 'critical' &&
      mac !== null;
    if (isCandidate && mac) {
      const laa = macLaaKey(mac);
      const owner = laa?.isLaa ? primaryByLaaKey.get(laa.key) : undefined;
      if (owner && owner !== mac) {
        recordLinkedMac(linkedByPrimary, owner, mac);
        droppedIds.add(node.id);
        continue;
      }
    }
    keptNodes.push(node);
  }

  const attachedNodes = keptNodes.map((node) => {
    const mac = normalizeMac(node.mac);
    const merged = mac ? mergeLinkedMacs(node.linked_macs, linkedByPrimary.get(mac)) : undefined;
    return merged ? { ...node, linked_macs: merged } : node;
  });

  if (droppedIds.size === 0) {
    return { nodes: attachedNodes, links: [...links] };
  }
  return {
    nodes: attachedNodes,
    links: links.filter((l) => !droppedIds.has(l.source) && !droppedIds.has(l.target))
  };
}
