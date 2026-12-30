/**
 * Pure port-label vs. device host_name drift detection helpers.
 * Shared between topology assembly (server) and UI/tests with zero DOM or side effects.
 */
import { normName } from './normalize.ts';
import { isRouterFallbackLinkLabel } from './routerFallbackLabels.ts';
import {
  isRetainedOfflineSource,
  type LabelDriftInfo,
  type TopologyLink,
  type TopologyNode
} from './types.ts';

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

export function formatLabelDriftText(drift: LabelDriftInfo): string {
  if (!drift.parent_tag) {
    return `Puerto sin etiqueta (esperado: ${drift.host_name})`;
  }
  return `Etiqueta desincronizada (${drift.parent_tag} ≠ ${drift.host_name})`;
}

export function resolveNodeLabelDrift(
  node: TopologyNode,
  parentLink?: TopologyLink,
  parentNode?: TopologyNode
): LabelDriftInfo | null {
  if (!isLabelDriftEligibleType(node.type)) {
    return null;
  }
  if (node.status === 'down' || isRetainedOfflineSource(node.source)) {
    return null;
  }
  if (!parentNode || (parentNode.type !== 'switch' && parentNode.type !== 'router')) {
    return null;
  }
  if (parentLink?.band === '2.4G' || parentLink?.band === '5G' || parentLink?.band === '6G') {
    return null;
  }
  if (isRouterFallbackLinkLabel(parentLink?.label)) {
    return null;
  }
  const hostName = node.host_name?.trim() ?? '';
  if (!hostName) return null;
  const parentTag = resolveParentTag(node, parentLink);
  if (!parentTag) {
    return { parent_tag: null, host_name: hostName };
  }
  const normTag = normName(parentTag);
  if (normTag === normName(hostName)) return null;
  if (parentNode.host_name && normTag === normName(parentNode.host_name)) return null;
  if (normTag === normName(parentNode.name)) return null;
  return { parent_tag: parentTag, host_name: hostName };
}
