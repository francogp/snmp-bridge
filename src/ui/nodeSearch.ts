/**
 * Pure topology node search matching and zoom-preserving camera centering helpers.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import {
  formatNodeSource,
  formatNodeStatus,
  formatSyntheticLinkLabel,
  formatWifiBand
} from './detailLabels.ts';
import type { ViewBox } from './svgCamera.ts';

const DOUBLE = 2;

export function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function buildSearchHaystack(node: TopologyNode, incomingLink?: TopologyLink): string {
  const band = node.type === 'wifi_client' || node.type === 'host' ? node.band : undefined;
  const parts: Array<string | null | undefined> = [
    node.id,
    node.name,
    node.host_name,
    node.custom_name,
    node.router_comment,
    node.location_name,
    node.location_path,
    node.ip,
    ...(node.all_ips ?? []),
    node.mac,
    ...(node.linked_macs ?? []),
    node.vendor,
    node.model,
    node.firmware_version,
    node.type,
    node.status,
    node.status ? formatNodeStatus(node.status) : undefined,
    node.source,
    node.source ? formatNodeSource(node.source) : undefined,
    band,
    band ? formatWifiBand(band) : undefined,
    node.sys_descr,
    node.hypervisor_name,
    node.vm_notes,
    node.wol_enabled ? 'wol wake-on-lan' : undefined,
    incomingLink?.label,
    incomingLink?.label ? formatSyntheticLinkLabel(incomingLink.label) : undefined
  ];
  return normalizeSearchText(parts.filter(Boolean).join(' '));
}

export function findMatchingNodeIds(
  nodes: readonly TopologyNode[],
  incomingLinks: ReadonlyMap<string, TopologyLink>,
  rawQuery: string
): string[] {
  const query = normalizeSearchText(rawQuery.trim());
  if (!query) return [];
  const matches: string[] = [];
  for (const node of nodes) {
    if (buildSearchHaystack(node, incomingLinks.get(node.id)).includes(query)) {
      matches.push(node.id);
    }
  }
  return matches;
}

export function centerViewBoxOnPoint(vb: ViewBox, targetX: number, targetY: number): ViewBox {
  return {
    x: targetX - vb.w / DOUBLE,
    y: targetY - vb.h / DOUBLE,
    w: vb.w,
    h: vb.h
  };
}
