/**
 * Pure port-label vs. device real_name drift detection helpers.
 * Shared between topology assembly (server) and UI/tests with zero DOM or side effects.
 */
import { normName } from './normalize.ts';
import type { LabelDriftInfo, TopologyLink, TopologyNode } from './types.ts';

const PAREN_LABEL_RE = /\(([^()]+)\)/g;
const GENERIC_PORT_LABEL_RE =
  /^(port|ether|eth|qsfp|sfp\+?|gigabitethernet|gi|fa|te|wlan|2\.4g|5g|6g)\s*[\d/+-]*$/i;

export function extractPortCustomLabel(linkLabel: string | null | undefined): string | null {
  if (!linkLabel) return null;
  let lastValid: string | null = null;
  for (const match of linkLabel.matchAll(PAREN_LABEL_RE)) {
    const candidate = match[1]?.trim() ?? '';
    if (candidate && !GENERIC_PORT_LABEL_RE.test(candidate)) {
      lastValid = candidate;
    }
  }
  return lastValid;
}

function resolveParentTag(node: TopologyNode, parentLink?: TopologyLink): string | null {
  const fromNode = node.parent_tag?.trim() ?? '';
  if (fromNode && !GENERIC_PORT_LABEL_RE.test(fromNode)) return fromNode;
  return extractPortCustomLabel(parentLink?.label);
}

export function isLabelDriftEligibleType(type: TopologyNode['type']): boolean {
  return type === 'router' || type === 'switch' || type === 'ap' || type === 'host';
}

export function resolveNodeLabelDrift(
  node: TopologyNode,
  parentLink?: TopologyLink,
  parentNode?: TopologyNode
): LabelDriftInfo | null {
  if (!isLabelDriftEligibleType(node.type)) {
    return null;
  }
  if (
    node.status === 'down' ||
    node.source === 'offline_retained' ||
    node.source === 'critical_retained'
  ) {
    return null;
  }
  const realName = node.real_name?.trim() ?? '';
  if (!realName) return null;
  const parentTag = resolveParentTag(node, parentLink);
  if (!parentTag) return null;
  const normTag = normName(parentTag);
  if (normTag === normName(realName)) return null;
  if (parentNode) {
    if (parentNode.real_name && normTag === normName(parentNode.real_name)) return null;
    if (normTag === normName(parentNode.name)) return null;
  }
  return { parent_tag: parentTag, real_name: realName };
}
