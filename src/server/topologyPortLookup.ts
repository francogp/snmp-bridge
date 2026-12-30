/**
 * Switch and router active access-port lookup and uplink classification helpers.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import { groupFdbByPort, isUplinkPort, resolveRouterPortLabels } from './topologyFdbUtils.ts';
import { firstNonEmpty } from './topologyNodeUtils.ts';
import { WAN_NAME_RE } from './topologyTreeLabels.ts';

export interface ActivePortMeta {
  readonly port: string;
  readonly label: string;
  readonly display: string;
  readonly status: string;
  readonly speed_mbps: number | null;
}

export interface ActiveAccessPort {
  readonly sw: ManagedDevice;
  readonly ifIdx: number;
  readonly macsOnPort: ReadonlySet<string>;
  readonly portInfo: ActivePortMeta | undefined;
}

export interface PortLinkCtx {
  readonly switches: readonly ManagedDevice[];
  readonly routers: readonly ManagedDevice[];
  readonly managedMacs: ReadonlySet<string>;
  readonly depthMap: ReadonlyMap<string, number>;
  readonly defaultParentId: string | undefined;
  readonly managedNameToId: ReadonlyMap<string, string>;
}

interface RouterPortLookup {
  readonly router: ManagedDevice;
  readonly defaultWanIdx: ReadonlySet<number>;
  readonly ifacesByIf: ReadonlyMap<
    number,
    NonNullable<NonNullable<ManagedDevice['metrics']>['interfaces']>[number]
  >;
  readonly byPort: ReadonlyMap<number, ReadonlySet<string>>;
}

function sortSwitchesByDepthDesc(
  switches: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>
): ManagedDevice[] {
  return [...switches].sort((a, b) => (depthMap.get(b.id) ?? 1) - (depthMap.get(a.id) ?? 1));
}

function buildRouterPortLookup(router: ManagedDevice): RouterPortLookup {
  return {
    router,
    defaultWanIdx: new Set(router.topo?.default_wan_if_indices ?? []),
    ifacesByIf: new Map((router.metrics?.interfaces ?? []).map((it) => [it.if_index, it])),
    byPort: groupFdbByPort(router)
  };
}

function buildRouterAccessPortMeta(
  lookup: RouterPortLookup,
  ifIdx: number,
  macsOnPort: ReadonlySet<string>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  apMacs?: ReadonlySet<string>
): ActiveAccessPort | null {
  if (lookup.defaultWanIdx.has(ifIdx)) return null;
  const iface = lookup.ifacesByIf.get(ifIdx);
  if (iface && iface.status !== 'up') return null;
  const ifName = firstNonEmpty(iface?.name);
  const resolved = ifName ? resolveRouterPortLabels(iface, ifName) : undefined;
  const display = resolved?.display ?? ifName;
  if (isUplinkPort(lookup.router, macsOnPort, managedMacs, managedNameToId, display, apMacs)) {
    return null;
  }
  if (ifName && (/\bbridge\b/i.test(ifName) || WAN_NAME_RE.test(ifName))) return null;
  const portInfo: ActivePortMeta | undefined =
    ifName && resolved
      ? {
          port: ifName,
          label: resolved.label,
          display: resolved.display,
          status: iface?.status ?? 'up',
          speed_mbps: iface?.speed_mbps && iface.speed_mbps > 0 ? iface.speed_mbps : null
        }
      : undefined;
  return { sw: lookup.router, ifIdx, macsOnPort, portInfo };
}

function appendRouterAccessPorts(
  routers: readonly ManagedDevice[],
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  out: ActiveAccessPort[],
  apMacs?: ReadonlySet<string>
): void {
  const sortedRouters = [...routers].sort((a, b) => a.id.localeCompare(b.id));
  for (const r of sortedRouters) {
    if (!r.topo?.fdb?.length) continue;
    const lookup = buildRouterPortLookup(r);
    for (const [ifIdx, macsOnPort] of [...lookup.byPort.entries()].sort(([a], [b]) => a - b)) {
      const entry = buildRouterAccessPortMeta(
        lookup,
        ifIdx,
        macsOnPort,
        managedMacs,
        managedNameToId,
        apMacs
      );
      if (entry) out.push(entry);
    }
  }
}

export function iterActiveAccessPorts(
  switches: readonly ManagedDevice[],
  depthMap: ReadonlyMap<string, number>,
  managedMacs: ReadonlySet<string>,
  managedNameToId: ReadonlyMap<string, string>,
  routers: readonly ManagedDevice[] = [],
  apMacs?: ReadonlySet<string>
): ActiveAccessPort[] {
  const out: ActiveAccessPort[] = [];
  for (const sw of sortSwitchesByDepthDesc(switches, depthMap)) {
    const portsByIf = new Map((sw.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const byPort = groupFdbByPort(sw);
    for (const [ifIdx, macsOnPort] of [...byPort.entries()].sort(([a], [b]) => a - b)) {
      const rawPort = portsByIf.get(ifIdx);
      if (rawPort && rawPort.status !== 'up') continue;
      if (isUplinkPort(sw, macsOnPort, managedMacs, managedNameToId, rawPort?.display, apMacs)) {
        continue;
      }
      const portInfo: ActivePortMeta | undefined = rawPort
        ? {
            port: rawPort.port,
            label: rawPort.label,
            display: rawPort.display,
            status: rawPort.status,
            speed_mbps: rawPort.speed_mbps > 0 ? rawPort.speed_mbps : null
          }
        : undefined;
      out.push({ sw, ifIdx, macsOnPort, portInfo });
    }
  }
  appendRouterAccessPorts(routers, managedMacs, managedNameToId, out, apMacs);
  return out;
}

export function resolveDevicePortLink(
  mac: string | null | undefined,
  linkCtx: PortLinkCtx
): { source: string | undefined; label: string | undefined } {
  const normMac = normalizeMac(mac);
  if (!normMac) return { source: linkCtx.defaultParentId, label: undefined };

  for (const port of iterActiveAccessPorts(
    linkCtx.switches,
    linkCtx.depthMap,
    linkCtx.managedMacs,
    linkCtx.managedNameToId,
    linkCtx.routers
  )) {
    if (!port.macsOnPort.has(normMac)) continue;
    const label = firstNonEmpty(port.portInfo?.display) ?? `if${String(port.ifIdx)}`;
    return { source: port.sw.id, label };
  }

  const sortedRouters = [...linkCtx.routers].sort((a, b) => a.id.localeCompare(b.id));
  for (const router of sortedRouters) {
    let lookup: RouterPortLookup | null = null;
    for (const hit of router.topo?.arp ?? []) {
      if (normalizeMac(hit.mac) !== normMac) continue;
      lookup ??= buildRouterPortLookup(router);
      const entry = buildRouterAccessPortMeta(
        lookup,
        hit.if_index,
        lookup.byPort.get(hit.if_index) ?? new Set(),
        linkCtx.managedMacs,
        linkCtx.managedNameToId
      );
      if (entry?.portInfo) {
        return { source: router.id, label: entry.portInfo.display };
      }
    }
  }

  return { source: linkCtx.defaultParentId, label: undefined };
}
