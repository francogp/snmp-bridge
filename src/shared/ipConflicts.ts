/**
 * Pure IP conflict detection engine supporting:
 * - active_arp_clash (fresh ARP observations only)
 * - arp_flip_flop (15-minute rolling window A->B->A / >= 2 transitions)
 * - dhcp_conflict (RouterOS DHCP conflict/busy entries)
 */
import { isEligiblePhysicalMac } from './deviceIdentity.ts';
import { normalizeMac } from './mac.ts';
import type { IpConflictInfo, TopologyNode } from './types.ts';

export const IP_MAC_HISTORY_WINDOW_SEC = 900;
export const IP_MAC_HISTORY_MAX_PER_IP = 16;

export interface IpMacObservation {
  readonly mac: string;
  readonly ts: number;
  readonly scope: string;
}

export interface DhcpConflictEntry {
  readonly ip: string;
  readonly mac: string | null;
  readonly status: 'conflict' | 'busy';
  readonly scope: string;
}

export interface DetectIpConflictsInput {
  readonly nowTs: number;
  readonly macsByScopeIp: ReadonlyMap<string, ReadonlySet<string>>;
  readonly ipMacHistory: ReadonlyMap<string, readonly IpMacObservation[]>;
  readonly dhcpConflicts: readonly DhcpConflictEntry[];
  readonly nodesById: ReadonlyMap<string, TopologyNode>;
  readonly resolveCanonicalNodeId: (mac: string) => string;
}

function isLiveNode(node: TopologyNode | undefined): node is TopologyNode {
  if (!node) return false;
  return node.source !== 'offline_retained' && node.source !== 'critical_retained';
}

function addConflict(
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>,
  nodeId: string,
  info: IpConflictInfo
): void {
  const dedupKey = `${nodeId}|${info.ip}|${info.reason}|${info.peer_id ?? ''}`;
  if (seenKeys.has(dedupKey)) return;
  seenKeys.add(dedupKey);
  const list = result.get(nodeId);
  if (list) {
    list.push(info);
  } else {
    result.set(nodeId, [info]);
  }
}

function splitScopeIp(scopeIpKey: string): string {
  const sep = scopeIpKey.indexOf('|');
  return sep >= 0 ? scopeIpKey.slice(sep + 1) : scopeIpKey;
}

function detectActiveArpClashes(
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  for (const [scopeIp, rawMacs] of input.macsByScopeIp) {
    const ip = splitScopeIp(scopeIp);
    const macByNodeId = new Map<string, string>();
    for (const rawMac of rawMacs) {
      const mac = normalizeMac(rawMac);
      if (!mac || !isEligiblePhysicalMac(mac)) continue;
      const nodeId = input.resolveCanonicalNodeId(mac);
      if (!isLiveNode(input.nodesById.get(nodeId))) continue;
      if (!macByNodeId.has(nodeId)) {
        macByNodeId.set(nodeId, mac);
      }
    }
    if (macByNodeId.size < 2) continue;
    const sortedIds = [...macByNodeId.keys()].sort((a, b) => a.localeCompare(b));
    for (const selfId of sortedIds) {
      const peerId = sortedIds.find((id) => id !== selfId);
      if (!peerId) continue;
      const peerNode = input.nodesById.get(peerId);
      addConflict(result, seenKeys, selfId, {
        ip,
        peer_id: peerId,
        peer_name: peerNode?.name ?? null,
        peer_mac: macByNodeId.get(peerId) ?? null,
        reason: 'active_arp_clash'
      });
    }
  }
}

function detectArpFlipFlops(
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  for (const [scopeIp, observations] of input.ipMacHistory) {
    const ip = splitScopeIp(scopeIp);
    const collapsed: Array<{ readonly nodeId: string; readonly mac: string; readonly ts: number }> =
      [];
    const lastMacByNodeId = new Map<string, { mac: string; ts: number }>();

    for (const obs of observations) {
      if (input.nowTs - obs.ts > IP_MAC_HISTORY_WINDOW_SEC) continue;
      const mac = normalizeMac(obs.mac);
      if (!mac || !isEligiblePhysicalMac(mac)) continue;
      const nodeId = input.resolveCanonicalNodeId(mac);
      if (!isLiveNode(input.nodesById.get(nodeId))) continue;
      lastMacByNodeId.set(nodeId, { mac, ts: obs.ts });
      const prev = collapsed.at(-1);
      if (!prev || prev.nodeId !== nodeId) {
        collapsed.push({ nodeId, mac, ts: obs.ts });
      }
    }

    const transitions = collapsed.length - 1;
    if (transitions < 2 || lastMacByNodeId.size < 2) continue;

    const sortedByRecency = [...lastMacByNodeId.entries()].sort(
      (a, b) => b[1].ts - a[1].ts || a[0].localeCompare(b[0])
    );
    for (const [selfId] of sortedByRecency) {
      const peerEntry = sortedByRecency.find(([id]) => id !== selfId);
      if (!peerEntry) continue;
      const [peerId, peerMeta] = peerEntry;
      addConflict(result, seenKeys, selfId, {
        ip,
        peer_id: peerId,
        peer_name: input.nodesById.get(peerId)?.name ?? null,
        peer_mac: peerMeta.mac,
        reason: 'arp_flip_flop'
      });
    }
  }
}

function detectDhcpConflicts(
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  const scopes = new Set<string>();
  for (const key of input.macsByScopeIp.keys()) {
    const sep = key.indexOf('|');
    if (sep > 0) scopes.add(key.slice(0, sep));
  }
  const singleScope = scopes.size <= 1;

  for (const entry of input.dhcpConflicts) {
    const peerMac = normalizeMac(entry.mac);
    const affectedIds = new Set<string>();
    if (peerMac && isEligiblePhysicalMac(peerMac)) {
      const nid = input.resolveCanonicalNodeId(peerMac);
      if (isLiveNode(input.nodesById.get(nid))) affectedIds.add(nid);
    }
    const scopeMacs = input.macsByScopeIp.get(`${entry.scope}|${entry.ip}`);
    if (scopeMacs) {
      for (const rawMac of scopeMacs) {
        const mac = normalizeMac(rawMac);
        if (!mac || !isEligiblePhysicalMac(mac)) continue;
        const nid = input.resolveCanonicalNodeId(mac);
        if (isLiveNode(input.nodesById.get(nid))) affectedIds.add(nid);
      }
    }
    if (singleScope) {
      for (const node of input.nodesById.values()) {
        if (!isLiveNode(node)) continue;
        if (node.ip === entry.ip || node.all_ips?.includes(entry.ip)) {
          affectedIds.add(node.id);
        }
      }
    }
    for (const nodeId of affectedIds) {
      const peerId =
        peerMac && isEligiblePhysicalMac(peerMac) ? input.resolveCanonicalNodeId(peerMac) : null;
      const effectivePeerId = peerId && peerId !== nodeId ? peerId : null;
      addConflict(result, seenKeys, nodeId, {
        ip: entry.ip,
        peer_id: effectivePeerId,
        peer_name: effectivePeerId ? (input.nodesById.get(effectivePeerId)?.name ?? null) : null,
        peer_mac: peerMac,
        reason: 'dhcp_conflict'
      });
    }
  }
}

export function detectIpConflicts(
  input: DetectIpConflictsInput
): Map<string, readonly IpConflictInfo[]> {
  const result = new Map<string, IpConflictInfo[]>();
  const seenKeys = new Set<string>();
  detectActiveArpClashes(input, result, seenKeys);
  detectArpFlipFlops(input, result, seenKeys);
  detectDhcpConflicts(input, result, seenKeys);
  return result;
}
