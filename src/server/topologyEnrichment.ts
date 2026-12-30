/**
 * Link quality and label drift enrichment helpers for built topology payloads.
 */
import { normalizeTopologyPortKey } from '../shared/format.ts';
import { extractPortCustomLabel, resolveNodeLabelDrift } from '../shared/labelDrift.ts';
import { mergeLinkQuality, recalcUplinkEndpointQuality } from '../shared/linkQuality.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import type { PortQualityMetrics, TopologyLink, TopologyNode } from '../shared/types.ts';

function positiveSpeedMbps(speed: number | null | undefined): number | null {
  return typeof speed === 'number' && speed > 0 ? speed : null;
}

function updateNodeEndpointForLink(
  node: TopologyNode,
  labelKey: string,
  preferFirstUplink: boolean,
  thresholdsConfig: ThresholdsConfig
): {
  node: TopologyNode;
  quality: PortQualityMetrics | undefined;
  speedMbps: number | null;
} {
  if (node.type === 'switch') {
    const ports = node.details?.ports;
    if (!ports?.length) return { node, quality: undefined, speedMbps: null };
    const idx = labelKey
      ? ports.findIndex(
          (p) =>
            normalizeTopologyPortKey(p.display ?? p.port) === labelKey ||
            normalizeTopologyPortKey(p.port) === labelKey
        )
      : preferFirstUplink
        ? ports.findIndex((p) => p.is_uplink)
        : -1;
    if (idx < 0) return { node, quality: undefined, speedMbps: null };
    const updated = recalcUplinkEndpointQuality(ports[idx]!, 'switch', thresholdsConfig);
    return {
      node: {
        ...node,
        details: { ...node.details, ports: ports.map((p, i) => (i === idx ? updated : p)) }
      },
      quality: updated.quality,
      speedMbps: positiveSpeedMbps(updated.speed_mbps)
    };
  }
  if (node.type === 'router') {
    const ifaces = node.details?.interfaces;
    if (!ifaces?.length) return { node, quality: undefined, speedMbps: null };
    const idx = labelKey
      ? ifaces.findIndex((it) => normalizeTopologyPortKey(it.name) === labelKey)
      : preferFirstUplink
        ? ifaces.findIndex((it) => it.is_uplink)
        : -1;
    if (idx < 0) return { node, quality: undefined, speedMbps: null };
    const updated = recalcUplinkEndpointQuality(ifaces[idx]!, 'router', thresholdsConfig);
    return {
      node: {
        ...node,
        details: { ...node.details, interfaces: ifaces.map((it, i) => (i === idx ? updated : it)) }
      },
      quality: updated.quality,
      speedMbps: positiveSpeedMbps(updated.speed_mbps)
    };
  }
  return { node, quality: undefined, speedMbps: null };
}

function findReadOnlyPortTelemetry(
  node: TopologyNode,
  labelKey: string
): { readonly speedMbps: number | null; readonly quality: PortQualityMetrics | undefined } {
  if (!labelKey) return { speedMbps: null, quality: undefined };
  if (node.type === 'switch') {
    const port = node.details?.ports?.find(
      (p) =>
        normalizeTopologyPortKey(p.display ?? p.port) === labelKey ||
        normalizeTopologyPortKey(p.port) === labelKey
    );
    return port
      ? { speedMbps: positiveSpeedMbps(port.speed_mbps), quality: port.quality }
      : { speedMbps: null, quality: undefined };
  }
  if (node.type === 'router') {
    const iface = node.details?.interfaces?.find(
      (it) => normalizeTopologyPortKey(it.name) === labelKey
    );
    return iface
      ? { speedMbps: positiveSpeedMbps(iface.speed_mbps), quality: iface.quality }
      : { speedMbps: null, quality: undefined };
  }
  return { speedMbps: null, quality: undefined };
}

function isWirelessLinkBand(band: TopologyLink['band']): boolean {
  return band === '2.4G' || band === '5G' || band === '6G' || band === 'backhaul';
}

export function enrichManagedLinkQuality(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  thresholdsConfig: ThresholdsConfig
): { nodes: TopologyNode[]; links: TopologyLink[] } {
  const byId = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const updatedLinks = links.map((link) => {
    const src = byId.get(link.source);
    const tgt = byId.get(link.target);
    if (!src || !tgt) return link;
    if (src.type !== 'router' && src.type !== 'switch') return link;
    const labelKey = link.label ? normalizeTopologyPortKey(link.label) : '';
    if (tgt.type !== 'router' && tgt.type !== 'switch') {
      if (
        link.status !== 'up' ||
        link.synthetic === true ||
        link.anchored === true ||
        isWirelessLinkBand(link.band) ||
        !labelKey
      ) {
        return link;
      }
      const ro = findReadOnlyPortTelemetry(src, labelKey);
      if (ro.speedMbps === null && !ro.quality) return link;
      return {
        ...link,
        ...(ro.speedMbps !== null ? { speed_mbps: ro.speedMbps } : {}),
        ...(ro.quality ? { quality: ro.quality } : {})
      };
    }
    const srcRes = updateNodeEndpointForLink(src, labelKey, false, thresholdsConfig);
    byId.set(src.id, srcRes.node);
    const tgtRes = updateNodeEndpointForLink(tgt, '', true, thresholdsConfig);
    byId.set(tgt.id, tgtRes.node);
    const quality =
      srcRes.quality && tgtRes.quality
        ? mergeLinkQuality(srcRes.quality, tgtRes.quality)
        : (srcRes.quality ?? tgtRes.quality);
    if (!quality && srcRes.speedMbps === null) return link;
    return {
      ...link,
      ...(srcRes.speedMbps !== null ? { speed_mbps: srcRes.speedMbps } : {}),
      ...(quality ? { quality } : {})
    };
  });
  return {
    nodes: nodes.map((n) => byId.get(n.id) ?? n),
    links: updatedLinks
  };
}

function shouldReplaceParentLink(
  prev: TopologyLink | undefined,
  prevParent: TopologyNode | undefined,
  next: TopologyLink,
  nextParent: TopologyNode
): boolean {
  if (!prev || !prevParent) return true;
  const prevHasLabel = extractPortCustomLabel(prev.label) !== null;
  const nextHasLabel = extractPortCustomLabel(next.label) !== null;
  if (nextHasLabel !== prevHasLabel) return nextHasLabel;
  if (nextParent.type === 'switch' && prevParent.type !== 'switch') return true;
  return false;
}

export function enrichLabelDrift(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): TopologyNode[] {
  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const parentLinkByTarget = new Map<string, TopologyLink>();
  for (const link of links) {
    if (link.synthetic === true || link.status !== 'up') continue;
    const parent = nodeById.get(link.source);
    if (!parent || (parent.type !== 'switch' && parent.type !== 'router')) continue;
    const prev = parentLinkByTarget.get(link.target);
    const prevParent = prev ? nodeById.get(prev.source) : undefined;
    if (shouldReplaceParentLink(prev, prevParent, link, parent)) {
      parentLinkByTarget.set(link.target, link);
    }
  }
  return nodes.map((node) => {
    const parentLink = parentLinkByTarget.get(node.id);
    const parentNode = parentLink ? nodeById.get(parentLink.source) : undefined;
    const drift = resolveNodeLabelDrift(node, parentLink, parentNode);
    return drift ? { ...node, label_drift: drift } : node;
  });
}
