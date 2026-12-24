/**
 * Pure topology node search matching and zoom-preserving camera centering helpers.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import type { ViewBox } from './svgCamera.ts';

const DOUBLE = 2;

function buildSearchHaystack(node: TopologyNode, incomingLink?: TopologyLink): string {
  const parts: Array<string | null | undefined> = [
    node.id,
    node.name,
    node.real_name,
    node.custom_name,
    node.alias,
    node.ip,
    ...(node.all_ips ?? []),
    node.mac,
    ...(node.linked_macs ?? []),
    node.vendor,
    node.model,
    node.firmware_version,
    node.type,
    node.status,
    node.source,
    node.type === 'wifi_client' || node.type === 'host' ? node.band : undefined,
    node.sys_descr,
    node.hypervisor_name,
    node.vm_notes,
    incomingLink?.label
  ];
  return parts.filter(Boolean).join(' ').toLowerCase();
}

export function findMatchingNodeIds(
  nodes: readonly TopologyNode[],
  incomingLinks: ReadonlyMap<string, TopologyLink>,
  rawQuery: string
): string[] {
  const query = rawQuery.trim().toLowerCase();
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
