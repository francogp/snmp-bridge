/**
 * Pure runtime-snapshot device metrics/topology parsing helpers extracted from
 * `topologySnapshot.ts`.
 */
import { isNullableString } from '../shared/normalize.ts';
import type { ManagedDevice } from './pollerUtils.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isUpDown(value: unknown): value is 'up' | 'down' {
  return value === 'up' || value === 'down';
}

function isOptionalFiniteOrNull(value: unknown): boolean {
  return value === undefined || isFiniteOrNull(value);
}

function isDeviceRole(value: unknown): value is ManagedDevice['role'] {
  return value === 'router' || value === 'switch' || value === 'host';
}

function isSnmpVersion(value: unknown): value is ManagedDevice['version'] {
  return value === '3' || value === '2c';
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

export function parseDevicesMap(raw: readonly unknown[]): Map<string, ManagedDevice> {
  const devices = new Map<string, ManagedDevice>();
  for (const item of raw) {
    const dev = parseDevice(item);
    if (dev) devices.set(dev.id, dev);
  }
  return devices;
}
