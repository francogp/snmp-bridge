/**
 * Host IP ownership lookup, telemetry resolution, and host node builder.
 */
import type { TopologyNode } from '../shared/types.ts';
import { isPublicIp } from './ipUtils.ts';
import type { TopologyBuildInput } from './topologyBuildTypes.ts';
import { resolveEndpointNodeId } from './topologyEndpointHelpers.ts';
import { buildHostStatsIpsByMac, linuxHostname } from './topologyHostStats.ts';
import { mergeHostStatsRecords } from './topologyHostStatsMerge.ts';
import {
  type ActiveHostStatsSource,
  extractHostTelemetry,
  firstNonEmpty,
  HOST_STATS_SOURCE_PRIORITY,
  type HostStatsSource,
  isSnmpHypervisorStats,
  resolveCanonicalNodeName
} from './topologyNodeUtils.ts';

export { buildHostStatsIpsByMac };

export interface HostBuildCtx {
  readonly input: TopologyBuildInput;
  readonly allIpsByMac: ReadonlyMap<string, string[]>;
  readonly lanArpByMac: ReadonlyMap<string, string>;
  readonly lanArpMacsByIp: ReadonlyMap<string, ReadonlySet<string>>;
  readonly managedIpToId: ReadonlyMap<string, string>;
  readonly dhcpOwnerNodesByIp: ReadonlyMap<string, ReadonlySet<string>>;
  readonly hostStatsIpsByMac: ReadonlyMap<string, readonly string[]>;
}

function isIpOwnedByOtherCanonicalNode(
  ip: string,
  candidateMac: string | null | undefined,
  ctx: HostBuildCtx
): boolean {
  const candNodeId = candidateMac
    ? resolveEndpointNodeId(candidateMac, ctx.input.nodeIdentities)
    : null;
  const managedId = ctx.managedIpToId.get(ip);
  if (managedId && managedId !== candNodeId) return true;

  const arpMacs = ctx.lanArpMacsByIp.get(ip);
  if (arpMacs && arpMacs.size > 0) {
    if (!candNodeId) return true;
    for (const arpMac of arpMacs) {
      if (resolveEndpointNodeId(arpMac, ctx.input.nodeIdentities) === candNodeId) {
        return false;
      }
    }
    return true;
  }

  const dhcpOwners = ctx.dhcpOwnerNodesByIp.get(ip);
  if (dhcpOwners && dhcpOwners.size > 0) {
    return !candNodeId || !dhcpOwners.has(candNodeId);
  }
  return false;
}

interface LookupStatsHit {
  readonly ip: string;
  readonly stats: Record<string, unknown>;
  readonly statsSource: ActiveHostStatsSource;
  readonly statsSources: readonly ActiveHostStatsSource[];
  readonly matchedIps: readonly string[];
}

function getSourceMap(
  ctx: HostBuildCtx,
  source: ActiveHostStatsSource
): ReadonlyMap<string, Record<string, unknown>> | undefined {
  if (source === 'snmpv3') return ctx.input.hostSnmpStats;
  if (source === 'win_exporter') return ctx.input.winHostData;
  return ctx.input.linuxHostData;
}

function lookupHostStatsByIps(
  ctx: HostBuildCtx,
  candidates: readonly string[]
): LookupStatsHit | null {
  const hits: Array<{
    readonly source: ActiveHostStatsSource;
    readonly ip: string;
    readonly stats: Record<string, unknown>;
  }> = [];

  for (const source of HOST_STATS_SOURCE_PRIORITY) {
    const map = getSourceMap(ctx, source);
    if (!map) continue;
    for (const candidate of candidates) {
      const hit = map.get(candidate);
      if (hit && Object.keys(hit).length > 0) {
        hits.push({ source, ip: candidate, stats: hit });
        break;
      }
    }
  }

  const first = hits[0];
  if (!first) return null;
  let mergedStats: Record<string, unknown> = first.stats;
  const matchedIps: string[] = [first.ip];
  for (let i = 1; i < hits.length; i += 1) {
    const next = hits[i];
    if (!next) continue;
    mergedStats = mergeHostStatsRecords(mergedStats, next.stats);
    if (!matchedIps.includes(next.ip)) matchedIps.push(next.ip);
  }
  return {
    ip: first.ip,
    stats: mergedStats,
    statsSource: first.source,
    statsSources: hits.map((h) => h.source),
    matchedIps
  };
}

export function pickHostIpAndStats(
  ctx: HostBuildCtx,
  mac: string
): {
  ip: string | null;
  stats: Record<string, unknown>;
  statsSource: HostStatsSource;
  statsSources: readonly ActiveHostStatsSource[];
  allIps: string[];
} {
  const ips = ctx.allIpsByMac.get(mac) ?? [];
  const leaseIp = ctx.input.dhcpLeases.get(mac)?.ip ?? null;
  const statsIps = ctx.hostStatsIpsByMac.get(mac) ?? [];
  const rawCandidates = [...new Set([...ips, ...(leaseIp ? [leaseIp] : []), ...statsIps])];
  const candidates = rawCandidates.filter((ip) => !isIpOwnedByOtherCanonicalNode(ip, mac, ctx));
  const found = lookupHostStatsByIps(ctx, candidates);
  if (found) {
    const combinedIps = [...new Set([...found.matchedIps, ...ips])];
    return {
      ip: found.ip,
      stats: found.stats,
      statsSource: found.statsSource,
      statsSources: found.statsSources,
      allIps: combinedIps
    };
  }
  return {
    ip: ctx.lanArpByMac.get(mac) ?? leaseIp ?? null,
    stats: {},
    statsSource: null,
    statsSources: [],
    allIps: ips
  };
}

export function findPromotableHypervisorMac(
  leafMacs: readonly string[],
  ctx: HostBuildCtx
): string | null {
  const matches: string[] = [];
  for (const mac of leafMacs) {
    const { stats } = pickHostIpAndStats(ctx, mac);
    if (isSnmpHypervisorStats(stats)) matches.push(mac);
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export function resolveWifiClientStats(
  ctx: HostBuildCtx,
  mac: string | null,
  resolvedIp: string | null,
  isNatIsolated: boolean
): {
  stats: Record<string, unknown>;
  statsSource: HostStatsSource;
  statsSources: readonly ActiveHostStatsSource[];
  allIps: string[];
} {
  if (isNatIsolated) {
    return { stats: {}, statsSource: null, statsSources: [], allIps: [] };
  }
  if (mac) {
    const picked = pickHostIpAndStats(ctx, mac);
    if (picked.statsSource !== null) {
      return {
        stats: picked.stats,
        statsSource: picked.statsSource,
        statsSources: picked.statsSources,
        allIps: picked.allIps
      };
    }
  }
  if (resolvedIp && !isIpOwnedByOtherCanonicalNode(resolvedIp, mac, ctx)) {
    const found = lookupHostStatsByIps(ctx, [resolvedIp]);
    if (found) {
      return {
        stats: found.stats,
        statsSource: found.statsSource,
        statsSources: found.statsSources,
        allIps: []
      };
    }
  }
  return { stats: {}, statsSource: null, statsSources: [], allIps: [] };
}

export function buildHostNode(
  ctx: HostBuildCtx,
  opts: {
    id: string;
    mac: string;
    ip: string | null;
    stats: Record<string, unknown>;
    allIps: string[];
    status: 'up' | 'arp';
    source: string;
    parentTag?: string | null;
  }
): TopologyNode {
  const ov = ctx.input.nodeOverrides?.get(opts.id);
  const lease = ctx.input.dhcpLeases.get(opts.mac);
  const hostNm = firstNonEmpty(linuxHostname(opts.stats), lease?.hostname);
  const routerNm = firstNonEmpty(lease?.comment);
  const customNm = firstNonEmpty(ov?.display_name);
  const resolvedIp = opts.ip ?? lease?.ip ?? null;
  const primaryName = resolveCanonicalNodeName({
    id: opts.id,
    customName: customNm,
    lease,
    parentTag: opts.parentTag,
    deviceName: linuxHostname(opts.stats),
    ip: resolvedIp,
    mac: opts.mac
  });
  const isPub = isPublicIp(resolvedIp);
  return {
    id: opts.id,
    name: primaryName,
    type: 'host',
    ip: resolvedIp,
    all_ips: opts.allIps.length > 1 ? opts.allIps : undefined,
    mac: opts.mac,
    vendor: ctx.input.oui.lookup(opts.mac),
    status: opts.status,
    source: opts.source,
    ...(isSnmpHypervisorStats(opts.stats) ? { is_hypervisor: true } : {}),
    ...(lease?.disabled ? { arp_disabled: true } : {}),
    zone: isPub ? 'public' : undefined,
    host_name: hostNm,
    custom_name: customNm,
    router_comment: routerNm,
    parent_tag: opts.parentTag ?? null,
    ...extractHostTelemetry(opts.stats)
  };
}
