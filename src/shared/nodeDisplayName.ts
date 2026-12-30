/**
 * Shared canonical node display name resolution, preference validation,
 * and configurable global priority order helpers.
 */
import type { BaseTopologyNode } from './types.ts';

const NODE_NAME_SOURCES = ['custom', 'router', 'host'] as const;
export type NodeNameSource = (typeof NODE_NAME_SOURCES)[number];
export type NodeNamePreference = 'auto' | NodeNameSource;
export type ResolvedNodeNameSource = NodeNameSource | 'fallback';

export const DEFAULT_NODE_NAME_ORDER: readonly NodeNameSource[] = ['custom', 'router', 'host'];
export const NODE_NAME_ORDER_META_KEY = 'ui_name_order_v1';

const NODE_NAME_SOURCE_SET: ReadonlySet<string> = new Set<NodeNameSource>(NODE_NAME_SOURCES);

function isNodeNameSource(value: unknown): value is NodeNameSource {
  return typeof value === 'string' && NODE_NAME_SOURCE_SET.has(value);
}

export function isNodeNamePreference(value: unknown): value is NodeNamePreference {
  return value === 'auto' || isNodeNameSource(value);
}

export function isValidNodeNameOrder(value: unknown): value is readonly NodeNameSource[] {
  if (!Array.isArray(value) || value.length !== NODE_NAME_SOURCES.length) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!isNodeNameSource(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

export type NodeNameCandidateInput = Pick<
  BaseTopologyNode,
  | 'id'
  | 'name'
  | 'ip'
  | 'mac'
  | 'custom_name'
  | 'router_comment'
  | 'host_name'
  | 'parent_tag'
  | 'name_source'
>;

export function resolveNodeNameCandidates(
  node: NodeNameCandidateInput
): Readonly<Record<NodeNameSource, string>> {
  return {
    custom: node.custom_name?.trim() ?? '',
    router: node.router_comment?.trim() ?? '',
    host: node.host_name?.trim() ?? ''
  };
}

export interface EffectiveNameResolution {
  readonly source: ResolvedNodeNameSource;
  readonly name: string;
  readonly isAuto: boolean;
}

export function resolveEffectiveNameSource(
  node: NodeNameCandidateInput,
  order: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER
): EffectiveNameResolution {
  const candidates = resolveNodeNameCandidates(node);
  const pref: NodeNamePreference = node.name_source ?? 'auto';
  if (pref !== 'auto' && candidates[pref].length > 0) {
    return { source: pref, name: candidates[pref], isAuto: false };
  }
  const isAuto = pref === 'auto';
  for (const key of order) {
    if (candidates[key].length > 0) {
      return { source: key, name: candidates[key], isAuto };
    }
  }
  const fallbackName = node.parent_tag?.trim() || node.ip?.trim() || node.mac?.trim() || node.id;
  return { source: 'fallback', name: fallbackName, isAuto };
}

export function resolveDisplayNodeName(
  node: NodeNameCandidateInput,
  order?: readonly NodeNameSource[]
): string {
  return resolveEffectiveNameSource(node, order).name;
}
