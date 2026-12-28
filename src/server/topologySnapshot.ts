/**
 * Non-secret runtime topology snapshot serializer/parser for instant warm restarts.
 */
import { isNullableString } from '../shared/normalize.ts';
import type { TopologyPayload } from '../shared/types.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { SimpleQueueRestEntry } from './routerQueues.ts';
import { isRecord, parseDevicesMap } from './topologySnapshotDeviceParsers.ts';
import { parseTopology } from './topologySnapshotTopologyParsers.ts';

const SNAPSHOT_VERSION = 3;

interface SerializedDevice extends Omit<ManagedDevice, 'macs'> {
  readonly macs: readonly string[];
}

interface SerializedRuntimeSnapshot {
  readonly version: typeof SNAPSHOT_VERSION;
  readonly saved_at: number;
  readonly site_name: string;
  readonly devices: readonly SerializedDevice[];
  readonly topology: TopologyPayload;
  readonly last_online_ts: ReadonlyArray<readonly [string, number]>;
  readonly dhcp_leases: ReadonlyArray<readonly [string, DhcpLeaseEntry]>;
  readonly router_queues_rest: readonly SimpleQueueRestEntry[];
}

export interface RuntimeSnapshotInput {
  readonly siteName: string;
  readonly savedAt: number;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly topology: TopologyPayload;
  readonly lastOnlineTs: ReadonlyMap<string, number>;
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly routerQueuesRest: readonly SimpleQueueRestEntry[];
}

export interface RestoredRuntimeSnapshot {
  readonly savedAt: number;
  readonly devices: Map<string, ManagedDevice>;
  readonly topology: TopologyPayload;
  readonly lastOnlineTs: Map<string, number>;
  readonly dhcpLeases: Map<string, DhcpLeaseEntry>;
  readonly routerQueuesRest: SimpleQueueRestEntry[];
}

function withDiscoveryInactive(topology: TopologyPayload): TopologyPayload {
  const disc = topology.collectors?.discovery;
  if (!disc || !disc.active) return topology;
  return {
    ...topology,
    collectors: {
      ...topology.collectors,
      discovery: { ...disc, active: false }
    }
  };
}

function toSerializedDevice(d: ManagedDevice): SerializedDevice {
  return {
    id: d.id,
    ip: d.ip,
    ...(d.alt_ips && d.alt_ips.length > 0 ? { alt_ips: [...d.alt_ips] } : {}),
    ...(d.engine_id !== undefined ? { engine_id: d.engine_id } : {}),
    name: d.name,
    role: d.role,
    version: d.version,
    sys_descr: d.sys_descr,
    macs: Array.from(d.macs),
    metrics: d.metrics,
    topo: d.topo,
    last_ok_ts: d.last_ok_ts,
    miss_count: d.miss_count
  };
}

function parseDhcpLeaseEntry(value: unknown): DhcpLeaseEntry | null {
  if (!isRecord(value)) return null;
  if (
    !isNullableString(value.ip) ||
    !isNullableString(value.hostname) ||
    !isNullableString(value.comment) ||
    typeof value.status !== 'string' ||
    (value.disabled !== undefined && typeof value.disabled !== 'boolean') ||
    (value.invalid !== undefined && typeof value.invalid !== 'boolean')
  ) {
    return null;
  }
  return {
    ip: value.ip,
    hostname: value.hostname,
    comment: value.comment,
    status: value.status,
    ...(value.disabled ? { disabled: true } : {}),
    ...(value.invalid ? { invalid: true } : {})
  };
}

function parseSimpleQueueRestEntry(value: unknown): SimpleQueueRestEntry | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.name !== 'string' ||
    !isNullableString(value.parent) ||
    typeof value.order !== 'number' ||
    !Number.isFinite(value.order) ||
    typeof value.disabled !== 'boolean' ||
    typeof value.invalid !== 'boolean' ||
    !isNullableString(value.max_limit)
  ) {
    return null;
  }
  return {
    name: value.name,
    parent: value.parent,
    order: value.order,
    disabled: value.disabled,
    invalid: value.invalid,
    max_limit: value.max_limit
  };
}

function parseLastOnlineTsMap(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!Array.isArray(raw)) return out;
  for (const pair of raw) {
    if (
      Array.isArray(pair) &&
      typeof pair[0] === 'string' &&
      typeof pair[1] === 'number' &&
      Number.isFinite(pair[1])
    ) {
      out.set(pair[0], pair[1]);
    }
  }
  return out;
}

function parseDhcpLeasesMap(raw: unknown): Map<string, DhcpLeaseEntry> {
  const out = new Map<string, DhcpLeaseEntry>();
  if (!Array.isArray(raw)) return out;
  for (const pair of raw) {
    if (Array.isArray(pair) && typeof pair[0] === 'string') {
      const entry = parseDhcpLeaseEntry(pair[1]);
      if (entry) out.set(pair[0], entry);
    }
  }
  return out;
}

function parseQueuesRestList(raw: unknown): SimpleQueueRestEntry[] {
  const out: SimpleQueueRestEntry[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    const entry = parseSimpleQueueRestEntry(item);
    if (entry) out.push(entry);
  }
  return out;
}

export function serializeRuntimeSnapshot(input: RuntimeSnapshotInput): string {
  const devices: SerializedDevice[] = Array.from(input.devices.values()).map(toSerializedDevice);
  const payload: SerializedRuntimeSnapshot = {
    version: SNAPSHOT_VERSION,
    saved_at: input.savedAt,
    site_name: input.siteName,
    devices,
    topology: withDiscoveryInactive(input.topology),
    last_online_ts: Array.from(input.lastOnlineTs.entries()),
    dhcp_leases: Array.from(input.dhcpLeases.entries()),
    router_queues_rest: input.routerQueuesRest
  };
  return JSON.stringify(payload);
}

export function parseRuntimeSnapshot(
  raw: string | null,
  expectedSiteName: string
): RestoredRuntimeSnapshot | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== SNAPSHOT_VERSION || parsed.site_name !== expectedSiteName) return null;
  if (!Array.isArray(parsed.devices)) return null;
  const topo = parseTopology(parsed.topology);
  if (!topo) return null;
  const savedAt =
    typeof parsed.saved_at === 'number' && Number.isFinite(parsed.saved_at) ? parsed.saved_at : 0;
  return {
    savedAt,
    devices: parseDevicesMap(parsed.devices),
    topology: withDiscoveryInactive(topo),
    lastOnlineTs: parseLastOnlineTsMap(parsed.last_online_ts),
    dhcpLeases: parseDhcpLeasesMap(parsed.dhcp_leases),
    routerQueuesRest: parseQueuesRestList(parsed.router_queues_rest)
  };
}
