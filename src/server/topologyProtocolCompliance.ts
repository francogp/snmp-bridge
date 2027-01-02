/**
 * Computes required template protocols that are not currently responding on online nodes.
 * Never flags non-up nodes, nodes without a device profile, passive profiles, or protocols
 * explicitly opted out per node in `node_protocol_bindings`.
 */
import type { TopologyNode } from '../shared/types.ts';
import type { NodeDeviceProtocol } from '../shared/vault.ts';
import type { TopologyBuildInput } from './topologyBuildTypes.ts';
import { MAX_STALE_MISSES } from './topologyNodeUtils.ts';

function collectNodeIps(node: TopologyNode): string[] {
  const ips: string[] = [];
  if (node.ip) ips.push(node.ip);
  for (const ip of node.all_ips ?? []) {
    if (ip && !ips.includes(ip)) ips.push(ip);
  }
  return ips;
}

function sourceTokensOf(node: TopologyNode): Set<string> {
  if (!node.source) return new Set<string>();
  return new Set<string>(
    node.source
      .split('+')
      .map((t) => t.trim())
      .filter(Boolean)
  );
}

export interface ProtocolComplianceInput {
  readonly devices: ReadonlyMap<
    string,
    Pick<
      TopologyBuildInput['devices'] extends ReadonlyMap<string, infer V> ? V : never,
      'last_ok_ts' | 'miss_count' | 'version'
    >
  >;
  readonly nvrResults: TopologyBuildInput['nvrResults'];
  readonly wifiData: TopologyBuildInput['wifiData'];
  readonly hostSnmpStats?: TopologyBuildInput['hostSnmpStats'];
  readonly winHostData?: TopologyBuildInput['winHostData'];
  readonly linuxHostData?: TopologyBuildInput['linuxHostData'];
  readonly deviceProfilesById?: TopologyBuildInput['deviceProfilesById'];
  readonly initialDiscoveryDone?: TopologyBuildInput['initialDiscoveryDone'];
  readonly disabledNodeProtocols?: TopologyBuildInput['disabledNodeProtocols'];
  readonly routerRestOkHosts?: TopologyBuildInput['routerRestOkHosts'];
  readonly swosHttpOkDeviceIds?: TopologyBuildInput['swosHttpOkDeviceIds'];
}

function isProtocolResponding(
  proto: NodeDeviceProtocol,
  node: TopologyNode,
  ips: readonly string[],
  sourceTokens: ReadonlySet<string>,
  input: ProtocolComplianceInput
): boolean {
  const managedDev = input.devices.get(node.id);
  const managedOnline =
    managedDev !== undefined &&
    managedDev.last_ok_ts !== null &&
    managedDev.miss_count < MAX_STALE_MISSES;

  switch (proto) {
    case 'snmp_v3':
      return (
        (managedOnline && managedDev.version === '3') ||
        ips.some((ip) => input.hostSnmpStats?.has(ip) === true) ||
        sourceTokens.has('snmpv3') ||
        node.printer?.snmp_version === '3'
      );
    case 'snmp_v2c':
      return (
        (managedOnline && managedDev.version === '2c') ||
        sourceTokens.has('snmpv2c') ||
        node.printer?.snmp_version === '2c'
      );
    case 'snmp_v1':
      return sourceTokens.has('snmpv1') || node.printer?.snmp_version === '1';
    case 'router_rest':
      return (
        ips.some((ip) => input.routerRestOkHosts?.has(ip) === true) ||
        (node.type === 'router' && (node.queues?.length ?? 0) > 0)
      );
    case 'swos_http':
      return input.swosHttpOkDeviceIds?.has(node.id) === true;
    case 'nvr_isapi': {
      if (node.type !== 'nvr') return false;
      const candidateKeys = [
        node.id,
        ...(node.id.startsWith('nvr:') ? [node.id.slice('nvr:'.length)] : []),
        ...ips
      ];
      return candidateKeys.some((key) => {
        const entry = input.nvrResults.get(key);
        return entry !== undefined && entry.data !== null && entry.lastErr === null;
      });
    }
    case 'tplink':
      return node.type === 'ap' && !input.wifiData.stale && input.wifiData.aps.length > 0;
    case 'windows_exporter':
      return (
        ips.some((ip) => input.winHostData?.has(ip) === true) || sourceTokens.has('win_exporter')
      );
    case 'node_exporter':
      return (
        ips.some((ip) => input.linuxHostData?.has(ip) === true) || sourceTokens.has('node_exporter')
      );
  }
}

export function enrichMissingProtocols(
  nodes: readonly TopologyNode[],
  input: ProtocolComplianceInput
): readonly TopologyNode[] {
  if (input.initialDiscoveryDone === false || !input.deviceProfilesById?.size) {
    return nodes;
  }
  return nodes.map((node) => {
    if (node.status !== 'up' || !node.device_profile_id) return node;
    const profile = input.deviceProfilesById?.get(node.device_profile_id);
    if (!profile || profile.protocols.length === 0) return node;
    const disabled = input.disabledNodeProtocols?.get(node.id);
    const ips = collectNodeIps(node);
    const sourceTokens = sourceTokensOf(node);
    const missing: NodeDeviceProtocol[] = [];
    for (const proto of profile.protocols) {
      if (disabled?.has(proto)) continue;
      if (!isProtocolResponding(proto, node, ips, sourceTokens, input)) {
        missing.push(proto);
      }
    }
    if (missing.length === 0) return node;
    return { ...node, missing_protocols: missing };
  });
}
