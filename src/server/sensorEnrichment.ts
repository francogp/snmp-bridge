/**
 * Applies ephemeral passive sensor metadata (`passive_names`, `dhcp_fingerprint`,
 * `last_sensor_seen_ts`) onto built topology nodes and synthesizes sensor-only
 * hosts (`source: 'sensor_arp'`) under the matching router (matching `subnet`
 * against router IPs before falling back to the primary router). Reuses
 * `resolveNearestRouterIntruders` so unsaved sensor-only hosts surface as
 * intruders and move to ARP cache once saved.
 */
import { resolveNearestRouterIntruders } from '../shared/intruder.ts';
import { normalizeMac } from '../shared/mac.ts';
import { ipv4MatchesCidr, type PassiveNodeEnrichment } from '../shared/sensor.ts';
import {
  SENSOR_ARP_SOURCE,
  type TopologyLink,
  type TopologyNode,
  type TopologyPayload
} from '../shared/types.ts';
import type { DbNodeOverride } from './db.ts';

function ipInSubnet(ip: string | null | undefined, subnet: string | null): boolean {
  if (!ip || !subnet) return false;
  return ipv4MatchesCidr(ip, subnet);
}

function findMatchingRouterId(
  nodes: readonly TopologyNode[],
  subnet: string | null
): string | null {
  let fallback: string | null = null;
  for (const n of nodes) {
    if (n.type !== 'router') continue;
    if (fallback === null) fallback = n.id;
    if (ipInSubnet(n.ip, subnet)) return n.id;
    if (n.all_ips?.some((addr) => ipInSubnet(addr, subnet))) return n.id;
  }
  return fallback;
}

export function collectDeviceMacOwners(
  devices: ReadonlyMap<
    string,
    {
      readonly macs?: Iterable<string>;
      readonly topo?: { readonly router_macs?: readonly string[] } | null;
    }
  >
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [id, dev] of devices) {
    if (dev.macs) {
      for (const raw of dev.macs) {
        const mac = normalizeMac(raw);
        if (mac) owners.set(mac, id);
      }
    }
    for (const raw of dev.topo?.router_macs ?? []) {
      const mac = normalizeMac(raw);
      if (mac) owners.set(mac, id);
    }
  }
  return owners;
}

function findMatchingSensorHost(
  node: TopologyNode,
  byMac: ReadonlyMap<string, PassiveNodeEnrichment>,
  extraMacsByNodeId: ReadonlyMap<string, readonly string[]>,
  matchedMacs: Set<string>
): PassiveNodeEnrichment | null {
  let best: PassiveNodeEnrichment | null = null;
  const checkMac = (raw: string | null | undefined): void => {
    const mac = normalizeMac(raw);
    if (!mac) return;
    const info = byMac.get(mac);
    if (!info) return;
    matchedMacs.add(mac);
    if (best === null || info.last_seen_ts > best.last_seen_ts) {
      best = info;
    }
  };
  checkMac(node.mac);
  for (const linked of node.linked_macs ?? []) checkMac(linked);
  for (const owned of extraMacsByNodeId.get(node.id) ?? []) checkMac(owned);
  return best;
}

export function applySensorEnrichmentToPayload(
  payload: TopologyPayload,
  sensorHosts: readonly PassiveNodeEnrichment[],
  nodeOverrides: ReadonlyMap<string, DbNodeOverride>,
  extraMacOwners?: ReadonlyMap<string, string>
): TopologyPayload {
  if (sensorHosts.length === 0) {
    return payload;
  }
  const byMac = new Map<string, PassiveNodeEnrichment>();
  for (const host of sensorHosts) {
    const key = normalizeMac(host.mac);
    if (key) byMac.set(key, host);
  }
  const extraMacsByNodeId = new Map<string, string[]>();
  if (extraMacOwners) {
    for (const [rawMac, nodeId] of extraMacOwners) {
      const mac = normalizeMac(rawMac);
      if (!mac) continue;
      let list = extraMacsByNodeId.get(nodeId);
      if (!list) {
        list = [];
        extraMacsByNodeId.set(nodeId, list);
      }
      list.push(mac);
    }
  }

  const matchedMacs = new Set<string>();
  const enrichedNodes: TopologyNode[] = payload.nodes.map((node) => {
    const info = findMatchingSensorHost(node, byMac, extraMacsByNodeId, matchedMacs);
    if (!info) return node;
    return {
      ...node,
      passive_names: info.passive_names,
      dhcp_fingerprint: info.dhcp_fingerprint,
      last_sensor_seen_ts: info.last_seen_ts
    };
  });

  const addedLinks: TopologyLink[] = [];
  let addedAny = false;

  for (const host of sensorHosts) {
    const macKey = normalizeMac(host.mac);
    if (!macKey || matchedMacs.has(macKey)) continue;
    const id = macKey.toLowerCase();
    const override = nodeOverrides.get(id);
    const saved = override?.saved ?? false;
    const label = override?.display_name ?? host.passive_names[0] ?? host.ip ?? macKey;
    const synthesized: TopologyNode = {
      id,
      type: 'host',
      name: label,
      ip: host.ip,
      mac: macKey,
      status: saved ? 'arp' : 'up',
      source: SENSOR_ARP_SOURCE,
      saved,
      passive_names: host.passive_names,
      dhcp_fingerprint: host.dhcp_fingerprint,
      last_sensor_seen_ts: host.last_seen_ts
    };
    enrichedNodes.push(synthesized);
    const routerId = findMatchingRouterId(enrichedNodes, host.subnet);
    if (routerId !== null) {
      addedLinks.push({
        source: routerId,
        target: id,
        label: host.subnet ?? host.iface
      });
    }
    addedAny = true;
  }

  if (!addedAny) {
    return { ...payload, nodes: enrichedNodes };
  }
  const allLinks = [...payload.links, ...addedLinks];
  const withIntruders = resolveNearestRouterIntruders(enrichedNodes, allLinks);
  return { ...payload, nodes: withIntruders, links: allLinks };
}
