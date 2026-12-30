/**
 * Printer telemetry enrichment and ARP-fallback promotion for topology nodes/links.
 */
import { normalizeMac } from '../shared/mac.ts';
import { formatRouterFallbackLinkLabel } from '../shared/routerFallbackLabels.ts';
import type {
  LastKnownPrinterInks,
  PrinterTelemetry,
  TopologyLink,
  TopologyNode
} from '../shared/types.ts';
import type { PrinterDataEntry } from './pollerPrinterCollector.ts';

export function extractLastKnownPrinterInks(
  telemetry: PrinterTelemetry
): LastKnownPrinterInks | null {
  const supplies = telemetry.supplies.filter((s) => s.supply_class === 'consumed');
  const inkOk = telemetry.brother?.ink_ok_by_color;
  const hasInkOk = Boolean(inkOk && Object.values(inkOk).some((v) => v !== undefined));
  if (supplies.length === 0 && !hasInkOk) return null;
  return {
    supplies,
    ...(hasInkOk ? { ink_ok_by_color: inkOk } : {}),
    polled_at: telemetry.polled_at
  };
}

function resolveLastKnownInksForNode(
  node: TopologyNode,
  lastPrinterInks: ReadonlyMap<string, LastKnownPrinterInks> | undefined,
  liveCountByIp: ReadonlyMap<string, number>,
  natIsolatedNodeIds?: ReadonlySet<string>
): LastKnownPrinterInks | null {
  if (!lastPrinterInks || lastPrinterInks.size === 0) return null;
  const direct = lastPrinterInks.get(node.id);
  if (direct) return direct;
  const mac = normalizeMac(node.mac);
  if (mac) return lastPrinterInks.get(`dev:${mac}`) ?? null;
  if (!node.ip) return null;
  if (natIsolatedNodeIds?.has(node.id) || (liveCountByIp.get(node.ip) ?? 0) > 1) {
    return null;
  }
  return lastPrinterInks.get(node.ip) ?? null;
}

function mergePrinterSourceToken(
  currentSource: string | undefined,
  nodeType: TopologyNode['type'],
  snmpVersion: '3' | '2c' | '1'
): string {
  const token = `snmpv${snmpVersion}`;
  if (currentSource === 'arp_fallback') return `arp+${token}`;
  if (currentSource === 'anchored+arp') return `anchored+${token}`;
  if (!currentSource) return nodeType === 'wifi_client' ? `wifi+${token}` : token;
  const parts = currentSource.split('+').filter((p) => p && !/^snmpv(?:1|2c|3)$/.test(p));
  parts.push(token);
  return parts.join('+');
}

function isRetainedOrWol(source: string | undefined): boolean {
  return (
    source === 'offline_retained' || source === 'critical_retained' || source === 'anchored_wol'
  );
}

function selectBestPrinterEntry(
  node: TopologyNode,
  printerData: ReadonlyMap<string, PrinterDataEntry>,
  liveCountByIp: ReadonlyMap<string, number>,
  natIsolatedNodeIds?: ReadonlySet<string>
): PrinterDataEntry | null {
  const candidateIps: string[] = [];
  if (node.ip) candidateIps.push(node.ip);
  for (const ip of node.all_ips ?? []) {
    if (ip !== node.ip) candidateIps.push(ip);
  }
  const nodeMac = normalizeMac(node.mac);
  const isNatIsolated = Boolean(natIsolatedNodeIds?.has(node.id));
  let best: PrinterDataEntry | null = null;
  for (const ip of candidateIps) {
    const entry = printerData.get(ip);
    if (!entry) continue;
    if (entry.mac) {
      if (!nodeMac || nodeMac !== entry.mac) continue;
    } else if (isNatIsolated || (liveCountByIp.get(ip) ?? 0) > 1) {
      continue;
    }
    const replacesBest =
      !best ||
      (entry.ip === node.ip && best.ip !== node.ip) ||
      (entry.ip !== node.ip &&
        best.ip !== node.ip &&
        entry.telemetry.polled_at > best.telemetry.polled_at);
    if (replacesBest) best = entry;
  }
  return best;
}

export function applyPrinterEnrichment(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  printerData: ReadonlyMap<string, PrinterDataEntry> | undefined,
  nowTs: number | null,
  natIsolatedNodeIds?: ReadonlySet<string>,
  lastPrinterInks?: ReadonlyMap<string, LastKnownPrinterInks>
): { nodes: TopologyNode[]; links: TopologyLink[] } {
  const hasLive = Boolean(printerData && printerData.size > 0);
  const hasLastInks = Boolean(lastPrinterInks && lastPrinterInks.size > 0);
  if (!hasLive && !hasLastInks) {
    return { nodes: [...nodes], links: [...links] };
  }
  const liveCountByIp = new Map<string, number>();
  for (const n of nodes) {
    if (isRetainedOrWol(n.source)) continue;
    if (n.ip) liveCountByIp.set(n.ip, (liveCountByIp.get(n.ip) ?? 0) + 1);
  }
  const attachLastInksOnly = (node: TopologyNode): TopologyNode => {
    const last = resolveLastKnownInksForNode(
      node,
      lastPrinterInks,
      liveCountByIp,
      natIsolatedNodeIds
    );
    return last ? { ...node, printer_last_inks: last } : node;
  };
  const promotedLinks = new Map<string, { status: 'up'; label?: string }>();
  const outNodes = nodes.map((node) => {
    if (node.type !== 'host' && node.type !== 'wifi_client') return node;
    if (isRetainedOrWol(node.source)) return attachLastInksOnly(node);
    const best = printerData
      ? selectBestPrinterEntry(node, printerData, liveCountByIp, natIsolatedNodeIds)
      : null;
    if (!best) return attachLastInksOnly(node);
    const ver = best.telemetry.snmp_version;
    const isArpFallback = node.source === 'arp_fallback';
    const isAnchoredArp = node.source === 'anchored+arp';
    if ((isArpFallback || isAnchoredArp) && best.miss_count > 0) {
      const fromLive = extractLastKnownPrinterInks(best.telemetry);
      const last =
        fromLive ??
        resolveLastKnownInksForNode(node, lastPrinterInks, liveCountByIp, natIsolatedNodeIds);
      return last ? { ...node, printer_last_inks: last } : node;
    }
    const nextSource = mergePrinterSourceToken(node.source, node.type, ver);
    if (isArpFallback) {
      promotedLinks.set(node.id, {
        status: 'up',
        label: formatRouterFallbackLinkLabel(`snmpv${ver}`, node.zone === 'public')
      });
    } else if (isAnchoredArp) {
      promotedLinks.set(node.id, { status: 'up' });
    }
    return {
      ...node,
      printer: best.telemetry,
      source: nextSource,
      ...(isArpFallback || isAnchoredArp ? { status: 'up' as const } : {}),
      ...((isArpFallback || isAnchoredArp) && nowTs !== null ? { last_seen_ts: nowTs } : {}),
      ...(!node.model && best.telemetry.model ? { model: best.telemetry.model } : {}),
      ...(!node.serial_number && best.telemetry.serial_number
        ? { serial_number: best.telemetry.serial_number }
        : {}),
      ...((node.uptime_sec === undefined || node.uptime_sec === null) &&
      best.telemetry.uptime_sec !== null
        ? { uptime_sec: best.telemetry.uptime_sec }
        : {}),
      ...(!node.sys_descr && best.telemetry.sys_descr
        ? { sys_descr: best.telemetry.sys_descr }
        : {})
    };
  });
  const outLinks =
    promotedLinks.size === 0
      ? [...links]
      : links.map((l) => {
          const promo = promotedLinks.get(l.target);
          if (!promo) return l;
          return {
            ...l,
            status: promo.status,
            ...(promo.label !== undefined ? { label: promo.label } : {})
          };
        });
  return { nodes: outNodes, links: outLinks };
}
