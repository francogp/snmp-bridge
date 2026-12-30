/**
 * Host IP ownership lookup, telemetry resolution, and host node builder.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyNode } from '../shared/types.ts';
import { isIpInCidr, type Settings } from './config.ts';
import { isPublicIp } from './ipUtils.ts';
import type { TopologyBuildInput } from './topologyBuildTypes.ts';
import { resolveEndpointNodeId } from './topologyEndpointHelpers.ts';
import {
  extractHostTelemetry,
  firstNonEmpty,
  isSnmpHypervisorStats,
  resolveCanonicalNodeName
} from './topologyNodeUtils.ts';

export interface HostBuildCtx {
  readonly input: TopologyBuildInput;
  readonly allIpsByMac: ReadonlyMap<string, string[]>;
  readonly lanArpByMac: ReadonlyMap<string, string>;
  readonly lanArpMacsByIp: ReadonlyMap<string, ReadonlySet<string>>;
  readonly managedIpToId: ReadonlyMap<string, string>;
  readonly dhcpOwnerNodesByIp: ReadonlyMap<string, ReadonlySet<string>>;
  readonly hostStatsIpsByMac: ReadonlyMap<string, readonly string[]>;
}

export function buildHostStatsIpsByMac(
  lanCidrs: Settings['lanCidrs'],
  ...sources: Array<ReadonlyMap<string, Record<string, unknown>> | undefined>
): Map<string, readonly string[]> {
  const index = new Map<string, Set<string>>();
  for (const map of sources) {
    if (!map) continue;
    for (const [ip, stats] of map) {
      if (!Array.isArray(stats.macs)) continue;
      if (!lanCidrs.some((c) => isIpInCidr(ip, c))) continue;
      for (const rawMac of stats.macs) {
        if (typeof rawMac !== 'string') continue;
        const mac = normalizeMac(rawMac);
        if (!mac) continue;
        let ips = index.get(mac);
        if (!ips) {
          ips = new Set<string>();
          index.set(mac, ips);
        }
        ips.add(ip);
      }
    }
  }
  const result = new Map<string, readonly string[]>();
  for (const [mac, ips] of index) {
    result.set(mac, [...ips]);
  }
  return result;
}

function linuxHostname(hstats: Record<string, unknown> | undefined): string | null {
  const sd = typeof hstats?.sys_descr === 'string' ? hstats.sys_descr.trim() : '';
  const parts = sd.split(/\s+/);
  if (parts.length >= 2 && parts[0]?.toLowerCase() === 'linux' && parts[1]) {
    return parts[1];
  }
  return null;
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

type HostStatsSource = 'snmpv3' | 'win_exporter' | null;

function lookupHostStatsByIps(
  ctx: HostBuildCtx,
  candidates: readonly string[]
): {
  ip: string;
  stats: Record<string, unknown>;
  statsSource: Exclude<HostStatsSource, null>;
} | null {
  const sources: ReadonlyArray<
    readonly [
      Exclude<HostStatsSource, null>,
      ReadonlyMap<string, Record<string, unknown>> | undefined
    ]
  > = [
    ['snmpv3', ctx.input.hostSnmpStats],
    ['win_exporter', ctx.input.winHostData]
  ];
  for (const [source, map] of sources) {
    if (!map) continue;
    for (const candidate of candidates) {
      const hit = map.get(candidate);
      if (hit && Object.keys(hit).length > 0) {
        return { ip: candidate, stats: hit, statsSource: source };
      }
    }
  }
  return null;
}

export function pickHostIpAndStats(
  ctx: HostBuildCtx,
  mac: string
): {
  ip: string | null;
  stats: Record<string, unknown>;
  statsSource: HostStatsSource;
  allIps: string[];
} {
  const ips = ctx.allIpsByMac.get(mac) ?? [];
  const leaseIp = ctx.input.dhcpLeases.get(mac)?.ip ?? null;
  const statsIps = ctx.hostStatsIpsByMac.get(mac) ?? [];
  const rawCandidates = [...new Set([...ips, ...(leaseIp ? [leaseIp] : []), ...statsIps])];
  const candidates = rawCandidates.filter((ip) => !isIpOwnedByOtherCanonicalNode(ip, mac, ctx));
  const found = lookupHostStatsByIps(ctx, candidates);
  if (found) {
    return {
      ip: found.ip,
      stats: found.stats,
      statsSource: found.statsSource,
      allIps: ips.includes(found.ip) ? ips : [found.ip, ...ips]
    };
  }
  return {
    ip: ctx.lanArpByMac.get(mac) ?? leaseIp ?? null,
    stats: {},
    statsSource: null,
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
  allIps: string[];
} {
  if (isNatIsolated) {
    return { stats: {}, statsSource: null, allIps: [] };
  }
  if (mac) {
    const picked = pickHostIpAndStats(ctx, mac);
    if (picked.statsSource !== null) {
      return { stats: picked.stats, statsSource: picked.statsSource, allIps: picked.allIps };
    }
  }
  if (resolvedIp && !isIpOwnedByOtherCanonicalNode(resolvedIp, mac, ctx)) {
    const found = lookupHostStatsByIps(ctx, [resolvedIp]);
    if (found) {
      return { stats: found.stats, statsSource: found.statsSource, allIps: [] };
    }
  }
  return { stats: {}, statsSource: null, allIps: [] };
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
  const realNm = firstNonEmpty(linuxHostname(opts.stats), lease?.hostname);
  const aliasNm = firstNonEmpty(lease?.comment);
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
    real_name: realNm,
    custom_name: customNm,
    alias: aliasNm,
    parent_tag: opts.parentTag ?? null,
    ...extractHostTelemetry(opts.stats)
  };
}
