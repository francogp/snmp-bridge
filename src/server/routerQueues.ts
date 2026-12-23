/**
 * MikroTik RouterOS REST API Simple Queue hierarchy collector and merger.
 */
import type { RouterQueueMetric } from '../shared/types.ts';
import type { RouterRestTarget } from './config.ts';
import { fetchRouterRestArray, toRestBool, toTrimmedOrNull } from './routerRestHttp.ts';

export interface SimpleQueueRestEntry {
  readonly name: string;
  readonly parent: string | null;
  readonly order: number;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly max_limit: string | null;
}

export function parseSimpleQueuesRest(rawQueues: readonly unknown[]): SimpleQueueRestEntry[] {
  const result: SimpleQueueRestEntry[] = [];
  rawQueues.forEach((row, idx) => {
    if (!row || typeof row !== 'object') return;
    const rec = row as Record<string, unknown>;
    const name = toTrimmedOrNull(rec.name);
    if (!name) return;
    const rawParent = toTrimmedOrNull(rec.parent);
    const parent = rawParent && rawParent.toLowerCase() !== 'none' ? rawParent : null;
    result.push({
      name,
      parent,
      order: idx,
      disabled: toRestBool(rec.disabled),
      invalid: toRestBool(rec.invalid),
      max_limit: toTrimmedOrNull(rec['max-limit'])
    });
  });
  return result;
}

const EMPTY_METRICS = {
  rx_mbps: null,
  tx_mbps: null,
  bytes_in: null,
  bytes_out: null,
  packets_in: null,
  packets_out: null,
  queues_in: null,
  queues_out: null
} as const;

function toMergedQueue(
  r: SimpleQueueRestEntry,
  s: RouterQueueMetric | undefined,
  depth: number
): RouterQueueMetric {
  const { name, parent, order, disabled, invalid, max_limit } = r;
  return { ...(s ?? EMPTY_METRICS), name, parent, depth, order, disabled, invalid, max_limit };
}

function buildQueueMaps(restQueues: readonly SimpleQueueRestEntry[]): {
  childrenByParent: Map<string, SimpleQueueRestEntry[]>;
  roots: SimpleQueueRestEntry[];
} {
  const restByName = new Map(restQueues.map((r) => [r.name, r]));
  const childrenByParent = new Map<string, SimpleQueueRestEntry[]>();
  const roots: SimpleQueueRestEntry[] = [];
  for (const r of restQueues) {
    if (r.parent && restByName.has(r.parent) && r.parent !== r.name) {
      const list = childrenByParent.get(r.parent) ?? [];
      list.push(r);
      childrenByParent.set(r.parent, list);
    } else {
      roots.push(r);
    }
  }
  return { childrenByParent, roots };
}

export function mergeQueueHierarchy(
  snmpQueues: readonly RouterQueueMetric[],
  restQueues: readonly SimpleQueueRestEntry[]
): readonly RouterQueueMetric[] {
  if (!restQueues.length) return snmpQueues;
  const snmpByName = new Map(snmpQueues.map((q) => [q.name, q]));
  const { childrenByParent, roots } = buildQueueMaps(restQueues);
  const visited = new Set<string>();
  const merged: RouterQueueMetric[] = [];
  const pushEntry = (r: SimpleQueueRestEntry, depth: number): void => {
    if (visited.has(r.name)) return;
    visited.add(r.name);
    merged.push(toMergedQueue(r, snmpByName.get(r.name), depth));
    for (const child of childrenByParent.get(r.name) ?? []) pushEntry(child, depth + 1);
  };
  for (const root of roots) pushEntry(root, 0);
  for (const r of restQueues) if (!visited.has(r.name)) pushEntry(r, 0);
  for (const s of snmpQueues)
    if (!visited.has(s.name)) merged.push({ ...s, parent: null, depth: 0 });
  return merged;
}

export async function collectSimpleQueuesRest(
  target: RouterRestTarget
): Promise<SimpleQueueRestEntry[]> {
  const parsed = await fetchRouterRestArray(target, '/rest/queue/simple', 'simple queues');
  return parseSimpleQueuesRest(parsed);
}
