/**
 * Non-secret runtime topology snapshot serializer/parser for instant warm restarts.
 */
import { stripIntruder } from '../shared/intruder.ts';
import { isNullableString } from '../shared/normalize.ts';
import type { CollectorStatus, TopologyPayload } from '../shared/types.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { SimpleQueueRestEntry } from './routerQueues.ts';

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDeviceRole(value: unknown): value is ManagedDevice['role'] {
  return value === 'router' || value === 'switch' || value === 'host';
}

function isSnmpVersion(value: unknown): value is ManagedDevice['version'] {
  return value === '3' || value === '2c';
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

function isFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isUpDown(value: unknown): value is 'up' | 'down' {
  return value === 'up' || value === 'down';
}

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

function isOptionalFiniteOrNull(value: unknown): boolean {
  return value === undefined || isFiniteOrNull(value);
}

function parseDeviceMetrics(raw: unknown): ManagedDevice['metrics'] {
  if (!isRecord(raw)) return null;
  const out: NonNullable<ManagedDevice['metrics']> = {};
  if (isFiniteOrNull(raw.uptime_sec)) out.uptime_sec = raw.uptime_sec;
  if (isFiniteOrNull(raw.cpu_pct)) out.cpu_pct = raw.cpu_pct;
  if (isFiniteOrNull(raw.mem_used_pct)) out.mem_used_pct = raw.mem_used_pct;
  if (isFiniteOrNull(raw.temp_c)) out.temp_c = raw.temp_c;
  if (isFiniteOrNull(raw.fan_rpm)) out.fan_rpm = raw.fan_rpm;
  if (isFiniteOrNull(raw.hdd_temp_c)) out.hdd_temp_c = raw.hdd_temp_c;
  if (raw.hdd === null || isRecord(raw.hdd)) out.hdd = raw.hdd;
  if (Array.isArray(raw.storage)) out.storage = raw.storage;
  if (isFiniteOrNull(raw.storage_used_pct)) out.storage_used_pct = raw.storage_used_pct;
  const isPortCountersRecord = (it: unknown): it is Record<string, unknown> =>
    isRecord(it) &&
    typeof it.if_index === 'number' &&
    Number.isFinite(it.if_index) &&
    isUpDown(it.status) &&
    typeof it.speed_mbps === 'number' &&
    Number.isFinite(it.speed_mbps) &&
    isFiniteOrNull(it.in_octets) &&
    isFiniteOrNull(it.out_octets) &&
    isOptionalFiniteOrNull(it.rx_mbps) &&
    isOptionalFiniteOrNull(it.tx_mbps);
  if (Array.isArray(raw.interfaces)) {
    out.interfaces = raw.interfaces.filter(
      (it): it is NonNullable<NonNullable<ManagedDevice['metrics']>['interfaces']>[number] =>
        isPortCountersRecord(it) && typeof it.name === 'string'
    );
  }
  if (Array.isArray(raw.ports)) {
    out.ports = raw.ports.filter(
      (p): p is NonNullable<NonNullable<ManagedDevice['metrics']>['ports']>[number] =>
        isPortCountersRecord(p) &&
        typeof p.port === 'string' &&
        typeof p.label === 'string' &&
        typeof p.display === 'string'
    );
  }
  if (Array.isArray(raw.queues)) {
    out.queues = raw.queues.filter(
      (q): q is NonNullable<NonNullable<ManagedDevice['metrics']>['queues']>[number] =>
        isRecord(q) &&
        typeof q.name === 'string' &&
        isFiniteOrNull(q.rx_mbps) &&
        isFiniteOrNull(q.tx_mbps) &&
        isFiniteOrNull(q.bytes_in) &&
        isFiniteOrNull(q.bytes_out) &&
        isFiniteOrNull(q.packets_in) &&
        isFiniteOrNull(q.packets_out) &&
        isFiniteOrNull(q.queues_in) &&
        isFiniteOrNull(q.queues_out) &&
        (q.parent === undefined || isNullableString(q.parent)) &&
        (q.depth === undefined || (typeof q.depth === 'number' && Number.isFinite(q.depth))) &&
        (q.order === undefined || (typeof q.order === 'number' && Number.isFinite(q.order))) &&
        (q.disabled === undefined || typeof q.disabled === 'boolean') &&
        (q.invalid === undefined || typeof q.invalid === 'boolean') &&
        (q.max_limit === undefined || isNullableString(q.max_limit))
    );
  }
  return out;
}

function parseDeviceTopo(raw: unknown): ManagedDevice['topo'] {
  if (!isRecord(raw)) return null;
  const out: NonNullable<ManagedDevice['topo']> = {};
  if (Array.isArray(raw.router_macs)) {
    out.router_macs = raw.router_macs.filter((m): m is string => typeof m === 'string');
  }
  if (Array.isArray(raw.default_wan_if_indices)) {
    out.default_wan_if_indices = raw.default_wan_if_indices.filter(
      (idx): idx is number => typeof idx === 'number' && Number.isFinite(idx)
    );
  }
  if (isNullableString(raw.bridge_mac)) out.bridge_mac = raw.bridge_mac;
  if (isNullableString(raw.serial_number)) out.serial_number = raw.serial_number;
  if (Array.isArray(raw.arp)) {
    out.arp = raw.arp.filter(
      (row): row is { if_index: number; ip: string; mac: string } =>
        isRecord(row) &&
        typeof row.if_index === 'number' &&
        Number.isFinite(row.if_index) &&
        typeof row.ip === 'string' &&
        typeof row.mac === 'string'
    );
  }
  if (Array.isArray(raw.fdb)) {
    out.fdb = raw.fdb.filter(
      (row): row is { mac: string; bridge_port: number; if_index: number; status: number | null } =>
        isRecord(row) &&
        typeof row.mac === 'string' &&
        typeof row.bridge_port === 'number' &&
        Number.isFinite(row.bridge_port) &&
        typeof row.if_index === 'number' &&
        Number.isFinite(row.if_index) &&
        isFiniteOrNull(row.status)
    );
  }
  return out;
}

function parseDevice(item: unknown): ManagedDevice | null {
  if (!isRecord(item)) return null;
  if (
    typeof item.id !== 'string' ||
    typeof item.ip !== 'string' ||
    typeof item.name !== 'string' ||
    !isDeviceRole(item.role) ||
    !isSnmpVersion(item.version) ||
    typeof item.sys_descr !== 'string'
  ) {
    return null;
  }
  const lastOkTs =
    item.last_ok_ts === null ||
    (typeof item.last_ok_ts === 'number' && Number.isFinite(item.last_ok_ts))
      ? item.last_ok_ts
      : null;
  const missCount =
    typeof item.miss_count === 'number' && Number.isFinite(item.miss_count) ? item.miss_count : 0;
  const macList = Array.isArray(item.macs)
    ? item.macs.filter((m): m is string => typeof m === 'string')
    : [];
  const altIps = Array.isArray(item.alt_ips)
    ? item.alt_ips.filter((ip): ip is string => typeof ip === 'string' && ip.trim().length > 0)
    : [];
  return {
    id: item.id,
    ip: item.ip,
    ...(altIps.length > 0 ? { alt_ips: altIps } : {}),
    ...(isNullableString(item.engine_id) ? { engine_id: item.engine_id } : {}),
    name: item.name,
    role: item.role,
    version: item.version,
    sys_descr: item.sys_descr,
    macs: new Set(macList),
    metrics: parseDeviceMetrics(item.metrics),
    topo: parseDeviceTopo(item.topo),
    last_ok_ts: lastOkTs,
    miss_count: missCount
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

function parseTopology(raw: unknown): TopologyPayload | null {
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

function parseDevicesMap(raw: readonly unknown[]): Map<string, ManagedDevice> {
  const devices = new Map<string, ManagedDevice>();
  for (const item of raw) {
    const dev = parseDevice(item);
    if (dev) devices.set(dev.id, dev);
  }
  return devices;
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
