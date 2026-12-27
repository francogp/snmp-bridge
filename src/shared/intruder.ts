/**
 * Pure deterministic nearest-ancestor router intruder resolution shared between server and UI.
 */
import type { TopologyLink, TopologyNode } from './types.ts';

function buildParentsByTarget(links: readonly TopologyLink[]): Map<string, string[]> {
  const parents = new Map<string, string[]>();
  for (const link of links) {
    if (link.synthetic === true) continue;
    const list = parents.get(link.target) ?? [];
    if (!list.includes(link.source)) list.push(link.source);
    parents.set(link.target, list);
  }
  for (const list of parents.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  return parents;
}

function isIntruderEligible(node: TopologyNode): boolean {
  if (node.type === 'hub' || node.type === 'wan' || node.saved === true) return false;
  // Empty/unused NVR camera slots (down and never dropped) cannot be intruders.
  if (node.type === 'camera' && node.status !== 'up' && !node.dropped) return false;
  return true;
}

type RouterTopologyNode = Extract<TopologyNode, { type: 'router' }>;

function enqueueUnvisitedParents(
  parentIds: readonly string[],
  visited: Set<string>,
  target: string[]
): void {
  for (const parentId of parentIds) {
    if (visited.has(parentId)) {
      continue;
    }
    visited.add(parentId);
    target.push(parentId);
  }
}

function collectFrontierRoutersAndNext(
  frontier: readonly string[],
  nodeById: ReadonlyMap<string, TopologyNode>,
  parentsByTarget: ReadonlyMap<string, readonly string[]>,
  visited: Set<string>
): {
  readonly routersAtDepth: RouterTopologyNode[];
  readonly nextFrontier: string[];
} {
  const routersAtDepth: RouterTopologyNode[] = [];
  const nextFrontier: string[] = [];

  for (const curId of frontier) {
    const curNode = nodeById.get(curId);
    if (!curNode) {
      continue;
    }
    if (curNode.type === 'router') {
      routersAtDepth.push(curNode);
      continue;
    }
    enqueueUnvisitedParents(parentsByTarget.get(curId) ?? [], visited, nextFrontier);
  }

  return { routersAtDepth, nextFrontier };
}

/**
 * Finds the nearest ancestor depth containing one or more router nodes.
 * A router always starts from its own parents (never evaluates itself).
 */
function findNearestAncestorRouters(
  nodeId: string,
  nodeById: ReadonlyMap<string, TopologyNode>,
  parentsByTarget: ReadonlyMap<string, readonly string[]>
): RouterTopologyNode[] {
  const visited = new Set<string>([nodeId]);
  let frontier: string[] = [];
  enqueueUnvisitedParents(parentsByTarget.get(nodeId) ?? [], visited, frontier);

  while (frontier.length > 0) {
    const step = collectFrontierRoutersAndNext(frontier, nodeById, parentsByTarget, visited);
    if (step.routersAtDepth.length > 0) {
      return step.routersAtDepth;
    }
    frontier = step.nextFrontier;
  }
  return [];
}

export function stripIntruder(node: TopologyNode): TopologyNode {
  if (!node.is_intruder) return node;
  const { is_intruder: _drop, ...rest } = node;
  return rest;
}

function buildGraphContext(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): {
  readonly nodeById: Map<string, TopologyNode>;
  readonly parentsByTarget: Map<string, string[]>;
} {
  return {
    nodeById: new Map<string, TopologyNode>(nodes.map((n) => [n.id, n])),
    parentsByTarget: buildParentsByTarget(links)
  };
}

export function resolveNearestRouterIntruders(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[]
): TopologyNode[] {
  const { nodeById, parentsByTarget } = buildGraphContext(nodes, links);

  return nodes.map((node) => {
    if (!isIntruderEligible(node)) return stripIntruder(node);
    const nearestRouters = findNearestAncestorRouters(node.id, nodeById, parentsByTarget);
    const flagged = nearestRouters.some((r) => r.detect_intruders === true);
    if (flagged) {
      return node.is_intruder ? node : { ...node, is_intruder: true };
    }
    return stripIntruder(node);
  });
}

export function countUnsavedDescendantsForRouter(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  routerId: string
): number {
  const { nodeById, parentsByTarget } = buildGraphContext(nodes, links);
  let count = 0;
  for (const node of nodes) {
    if (!isIntruderEligible(node) || node.id === routerId) continue;
    const nearest = findNearestAncestorRouters(node.id, nodeById, parentsByTarget);
    if (nearest.some((r) => r.id === routerId)) {
      count += 1;
    }
  }
  return count;
}
