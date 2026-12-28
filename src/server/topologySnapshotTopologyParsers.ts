/**
 * Pure runtime-snapshot topology and collector parsing helpers extracted from
 * `topologySnapshot.ts`.
 */
import { stripIntruder } from '../shared/intruder.ts';
import { isNullableString } from '../shared/normalize.ts';
import type { CollectorStatus, TopologyPayload } from '../shared/types.ts';
import { isFiniteOrNull, isRecord } from './topologySnapshotDeviceParsers.ts';

function isTopologyNodeType(value: unknown): value is TopologyPayload['nodes'][number]['type'] {
  return (
    value === 'wan' ||
    value === 'router' ||
    value === 'switch' ||
    value === 'hub' ||
    value === 'nvr' ||
    value === 'camera' ||
    value === 'ap' ||
    value === 'wifi_client' ||
    value === 'host'
  );
}

function parseCollectorStatus(raw: unknown): CollectorStatus | null {
  if (!isRecord(raw) || typeof raw.online !== 'boolean') return null;
  return {
    online: raw.online,
    ...(typeof raw.stale === 'boolean' ? { stale: raw.stale } : {}),
    ...(typeof raw.status === 'string' ? { status: raw.status } : {}),
    ...(typeof raw.online_count === 'number' && Number.isFinite(raw.online_count)
      ? { online_count: raw.online_count }
      : {}),
    ...(typeof raw.total_count === 'number' && Number.isFinite(raw.total_count)
      ? { total_count: raw.total_count }
      : {}),
    ...(isFiniteOrNull(raw.collected_at) ? { collected_at: raw.collected_at } : {}),
    ...(isFiniteOrNull(raw.age_seconds) ? { age_seconds: raw.age_seconds } : {}),
    ...(isFiniteOrNull(raw.topo_age_seconds) ? { topo_age_seconds: raw.topo_age_seconds } : {}),
    ...(isNullableString(raw.error) ? { error: raw.error } : {})
  };
}

function parseDiscoveryProgress(
  rawDisc: unknown
): NonNullable<TopologyPayload['collectors']>['discovery'] | null {
  if (!isRecord(rawDisc)) return null;
  const done = typeof rawDisc.done === 'number' && Number.isFinite(rawDisc.done) ? rawDisc.done : 0;
  const total =
    typeof rawDisc.total === 'number' && Number.isFinite(rawDisc.total) ? rawDisc.total : 0;
  return { active: false, done, total };
}

function parseCollectors(raw: unknown): TopologyPayload['collectors'] | null | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return null;
  if (raw.discovery !== undefined && !isRecord(raw.discovery)) return null;
  const router = parseCollectorStatus(raw.router);
  const sw = parseCollectorStatus(raw.switch);
  const wifi = parseCollectorStatus(raw.wifi);
  const nvr = parseCollectorStatus(raw.nvr);
  const printer = parseCollectorStatus(raw.printer);
  const discovery = raw.discovery !== undefined ? parseDiscoveryProgress(raw.discovery) : null;
  return {
    ...(router ? { router } : {}),
    ...(sw ? { switch: sw } : {}),
    ...(wifi ? { wifi } : {}),
    ...(nvr ? { nvr } : {}),
    ...(printer ? { printer } : {}),
    ...(discovery ? { discovery } : {})
  };
}

export function parseTopology(raw: unknown): TopologyPayload | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.links)) return null;
  const collectors = parseCollectors(raw.collectors);
  if (collectors === null) return null;
  const nodes = raw.nodes
    .filter(
      (n): n is TopologyPayload['nodes'][number] =>
        isRecord(n) &&
        typeof n.id === 'string' &&
        typeof n.name === 'string' &&
        isTopologyNodeType(n.type)
    )
    .map((n) => {
      const cleaned = stripIntruder(n);
      if (cleaned.ip_conflicts === undefined) return cleaned;
      const { ip_conflicts: _dropped, ...rest } = cleaned;
      return rest;
    });
  const links = raw.links.filter(
    (l): l is TopologyPayload['links'][number] =>
      isRecord(l) && typeof l.source === 'string' && typeof l.target === 'string'
  );
  return {
    nodes,
    links,
    ...(typeof raw.generated_at === 'number' && Number.isFinite(raw.generated_at)
      ? { generated_at: raw.generated_at }
      : {}),
    ...(collectors !== undefined ? { collectors } : {})
  };
}
