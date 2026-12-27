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

function resolveLiveNodeId(
  rawMac: string | null | undefined,
  input: DetectIpConflictsInput
): { readonly nodeId: string; readonly mac: string } | null {
  const mac = normalizeMac(rawMac);
  if (!mac || !isEligiblePhysicalMac(mac)) {
    return null;
  }
  const nodeId = input.resolveCanonicalNodeId(mac);
  if (!isLiveNode(input.nodesById.get(nodeId))) {
    return null;
  }
  return { nodeId, mac };
}

function emitPeerConflicts(
  sortedIds: readonly string[],
  ip: string,
  reason: IpConflictInfo['reason'],
  macOf: (peerId: string) => string | null,
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  for (const selfId of sortedIds) {
    const peerId = sortedIds.find((id) => id !== selfId);
    if (!peerId) {
      continue;
    }
    const peerNode = input.nodesById.get(peerId);
    addConflict(result, seenKeys, selfId, {
      ip,
      peer_id: peerId,
      peer_name: peerNode?.name ?? null,
      peer_mac: macOf(peerId),
      reason
    });
  }
}

function collectLiveMacsForIp(
  rawMacs: Iterable<string>,
  input: DetectIpConflictsInput
): Map<string, string> {
  const macByNodeId = new Map<string, string>();
  for (const rawMac of rawMacs) {
    const resolved = resolveLiveNodeId(rawMac, input);
    if (!resolved) {
      continue;
    }
    if (!macByNodeId.has(resolved.nodeId)) {
      macByNodeId.set(resolved.nodeId, resolved.mac);
    }
  }
  return macByNodeId;
}

function detectActiveArpClashes(
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  for (const [scopeIp, rawMacs] of input.macsByScopeIp) {
    const macByNodeId = collectLiveMacsForIp(rawMacs, input);
    if (macByNodeId.size < 2) {
      continue;
    }
    const sortedIds = [...macByNodeId.keys()].sort((a, b) => a.localeCompare(b));
    const ip = splitScopeIp(scopeIp);
    emitPeerConflicts(
      sortedIds,
      ip,
      'active_arp_clash',
      (peerId) => macByNodeId.get(peerId) ?? null,
      input,
      result,
      seenKeys
    );
  }
}

function collapseRecentObservations(
  observations: readonly IpMacObservation[],
  input: DetectIpConflictsInput
): {
  readonly transitions: number;
  readonly lastMacByNodeId: Map<string, { mac: string; ts: number }>;
} {
  const collapsed: Array<{ readonly nodeId: string; readonly mac: string; readonly ts: number }> =
    [];
  const lastMacByNodeId = new Map<string, { mac: string; ts: number }>();

  for (const obs of observations) {
    if (input.nowTs - obs.ts > IP_MAC_HISTORY_WINDOW_SEC) {
      continue;
    }
    const resolved = resolveLiveNodeId(obs.mac, input);
    if (!resolved) {
      continue;
    }
    lastMacByNodeId.set(resolved.nodeId, { mac: resolved.mac, ts: obs.ts });
    const prev = collapsed.at(-1);
    if (!prev || prev.nodeId !== resolved.nodeId) {
      collapsed.push({ nodeId: resolved.nodeId, mac: resolved.mac, ts: obs.ts });
    }
  }
  return { transitions: collapsed.length - 1, lastMacByNodeId };
}

function detectArpFlipFlops(
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  for (const [scopeIp, observations] of input.ipMacHistory) {
    const { transitions, lastMacByNodeId } = collapseRecentObservations(observations, input);
    if (transitions < 2 || lastMacByNodeId.size < 2) {
      continue;
    }
    const sortedByRecency = [...lastMacByNodeId.entries()].sort(
      (a, b) => b[1].ts - a[1].ts || a[0].localeCompare(b[0])
    );
    const sortedIds = sortedByRecency.map(([id]) => id);
    const ip = splitScopeIp(scopeIp);
    emitPeerConflicts(
      sortedIds,
      ip,
      'arp_flip_flop',
      (peerId) => lastMacByNodeId.get(peerId)?.mac ?? null,
      input,
      result,
      seenKeys
    );
  }
}

function collectDhcpAffectedIds(
  entry: DhcpConflictEntry,
  singleScope: boolean,
  input: DetectIpConflictsInput
): Set<string> {
  const affectedIds = new Set<string>();
  const direct = resolveLiveNodeId(entry.mac, input);
  if (direct) {
    affectedIds.add(direct.nodeId);
  }
  const scopeMacs = input.macsByScopeIp.get(`${entry.scope}|${entry.ip}`);
  if (scopeMacs) {
    for (const rawMac of scopeMacs) {
      const resolved = resolveLiveNodeId(rawMac, input);
      if (resolved) {
        affectedIds.add(resolved.nodeId);
      }
    }
  }
  if (singleScope) {
    for (const node of input.nodesById.values()) {
      if (!isLiveNode(node)) {
        continue;
      }
      if (node.ip === entry.ip || node.all_ips?.includes(entry.ip)) {
        affectedIds.add(node.id);
      }
    }
  }
  return affectedIds;
}

function detectDhcpConflicts(
  input: DetectIpConflictsInput,
  result: Map<string, IpConflictInfo[]>,
  seenKeys: Set<string>
): void {
  const scopes = new Set<string>();
  for (const key of input.macsByScopeIp.keys()) {
    const sep = key.indexOf('|');
    if (sep > 0) {
      scopes.add(key.slice(0, sep));
    }
  }
  const singleScope = scopes.size <= 1;

  for (const entry of input.dhcpConflicts) {
    const peerMac = normalizeMac(entry.mac);
    const peerId =
      peerMac && isEligiblePhysicalMac(peerMac) ? input.resolveCanonicalNodeId(peerMac) : null;
    const affectedIds = collectDhcpAffectedIds(entry, singleScope, input);
    for (const nodeId of affectedIds) {
      const effectivePeerId = peerId && peerId !== nodeId ? peerId : null;
      const peerName = effectivePeerId
        ? (input.nodesById.get(effectivePeerId)?.name ?? null)
        : null;
      addConflict(result, seenKeys, nodeId, {
        ip: entry.ip,
        peer_id: effectivePeerId,
        peer_name: peerName,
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
