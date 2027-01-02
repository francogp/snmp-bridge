/**
 * Shared polling types, CIDR host expansion, concurrency limiter, and rate calculation helpers.
 */
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

import { normalizeMac } from '../shared/mac.ts';
import type {
  MeshAp,
  MeshClient,
  PortQualityMetrics,
  RouterQueueMetric,
  TopologyPayload
} from '../shared/types.ts';
import type { DbNodeOverride } from './db.ts';
import type { SnmpInterfaceMetric, SnmpSwitchPortMetric } from './snmpTypes.ts';

const IPV4_FAMILY = 4;
const DEFAULT_NEG_BACKOFF_SEC = 300;
const NEG_BACKOFF_SCHEDULE = [300, 1800, 7200] as const;
const MIN_CIDR_PREFIX = 23;
const MAX_CIDR_PREFIX = 32;
const OCTET_MASK = 255;
const SHIFT_FIRST_OCTET = 24;
const SHIFT_SECOND_OCTET = 16;
const SHIFT_THIRD_OCTET = 8;

export const MS_PER_SECOND = 1000;

export interface TplinkClientLike {
  poll(): Promise<{
    aps: MeshAp[];
    clients: MeshClient[];
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  }>;
  shutdown(): Promise<void> | void;
}

export interface ManagedDevice {
  id: string;
  ip: string;
  alt_ips?: string[];
  engine_id?: string | null;
  name: string;
  role: 'router' | 'switch' | 'host';
  version: '3' | '2c';
  sys_descr: string;
  macs: Set<string>;
  metrics: {
    uptime_sec?: number | null;
    cpu_pct?: number | null;
    mem_used_pct?: number | null;
    memory_used_mb?: number | null;
    memory_avail_mb?: number | null;
    temp_c?: number | null;
    fan_rpm?: number | null;
    hdd_temp_c?: number | null;
    hdd?: Record<string, unknown> | null;
    storage?: unknown[];
    storage_used_pct?: number | null;
    sys_contact?: string | null;
    host_description?: string | null;
    host_description_present?: boolean;
    model?: string | null;
    firmware_version?: string | null;
    load_avg?: string | null;
    hardware?: Record<string, unknown> | null;
    interfaces?: Array<
      SnmpInterfaceMetric & {
        rx_mbps?: number | null;
        tx_mbps?: number | null;
        quality?: PortQualityMetrics;
      }
    >;
    ports?: Array<
      SnmpSwitchPortMetric & {
        rx_mbps?: number | null;
        tx_mbps?: number | null;
        quality?: PortQualityMetrics;
      }
    >;
    queues?: readonly RouterQueueMetric[];
  } | null;
  topo: {
    router_macs?: string[];
    arp?: Array<{ if_index: number; ip: string; mac: string }>;
    default_wan_if_indices?: number[];
    bridge_mac?: string | null;
    serial_number?: string | null;
    fdb?: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
  } | null;
  last_ok_ts: number | null;
  miss_count: number;
}

export function expandIpv4CidrHosts(cidr: string, maxHosts: number): string[] {
  const slashIdx = cidr.indexOf('/');
  if (slashIdx <= 0) return [];
  const ipStr = cidr.slice(0, slashIdx).trim();
  const prefix = Number.parseInt(cidr.slice(slashIdx + 1), 10);
  if (
    isIP(ipStr) !== IPV4_FAMILY ||
    Number.isNaN(prefix) ||
    prefix < MIN_CIDR_PREFIX ||
    prefix > MAX_CIDR_PREFIX
  ) {
    return [];
  }
  const octs = ipStr.split('.').map((p) => Number.parseInt(p, 10));
  const base =
    (((octs[0] ?? 0) << SHIFT_FIRST_OCTET) |
      ((octs[1] ?? 0) << SHIFT_SECOND_OCTET) |
      ((octs[2] ?? 0) << SHIFT_THIRD_OCTET) |
      (octs[3] ?? 0)) >>>
    0;
  const total = 2 ** (MAX_CIDR_PREFIX - prefix);
  const net =
    prefix === MAX_CIDR_PREFIX
      ? base
      : (base & ((0xffffffff << (MAX_CIDR_PREFIX - prefix)) >>> 0)) >>> 0;
  const start = prefix >= MAX_CIDR_PREFIX - 1 ? net : net + 1;
  const end = prefix >= MAX_CIDR_PREFIX - 1 ? net + total - 1 : net + total - 2;
  const out: string[] = [];
  for (let addr = start; addr <= end && out.length < maxHosts; addr++) {
    out.push(
      `${String((addr >>> SHIFT_FIRST_OCTET) & OCTET_MASK)}.${String((addr >>> SHIFT_SECOND_OCTET) & OCTET_MASK)}.${String((addr >>> SHIFT_THIRD_OCTET) & OCTET_MASK)}.${String(addr & OCTET_MASK)}`
    );
  }
  return out;
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, concurrency);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      if (cur !== undefined) await fn(cur);
    }
  });
  await Promise.all(workers);
}

export function negBackoffSec(failCount: number): number {
  const idx = Math.min(Math.max(0, failCount - 1), NEG_BACKOFF_SCHEDULE.length - 1);
  return NEG_BACKOFF_SCHEDULE[idx] ?? DEFAULT_NEG_BACKOFF_SEC;
}

const SECONDS_PER_MINUTE = 60;
const BITS_PER_BYTE = 8;
const BITS_PER_MEGABIT = 1_000_000;
const RATE_ROUND_FACTOR = 100;

function computeCounterDeltaPair(
  prev: readonly [number, number | null, number | null, number | null] | null,
  monoNow: number,
  uptimeSec: number | null,
  currA: number | null,
  currB: number | null
): readonly [number, number, number] | null {
  if (!prev || currA === null || currB === null) return null;
  const [prevMono, prevUp, prevA, prevB] = prev;
  const dt = monoNow - prevMono;
  if (dt <= 0 || prevA === null || prevB === null) return null;
  if (uptimeSec !== null && prevUp !== null && uptimeSec < prevUp) return null;
  const dA = currA - prevA;
  const dB = currB - prevB;
  if (dA < 0 || dB < 0) return null;
  return [dA, dB, dt];
}

function computeCounterRate(
  prev: readonly [number, number | null, number | null, number | null] | null,
  monoNow: number,
  uptimeSec: number | null,
  currA: number | null,
  currB: number | null,
  scaleFactor: number
): readonly [number | null, number | null] {
  const pair = computeCounterDeltaPair(prev, monoNow, uptimeSec, currA, currB);
  if (!pair) return [null, null];
  const [dA, dB, dt] = pair;
  const a = Math.round(((dA * scaleFactor) / dt) * RATE_ROUND_FACTOR) / RATE_ROUND_FACTOR;
  const b = Math.round(((dB * scaleFactor) / dt) * RATE_ROUND_FACTOR) / RATE_ROUND_FACTOR;
  return [a, b];
}

export function computeRate(
  prev: readonly [number, number | null, number | null, number | null] | null,
  monoNow: number,
  uptimeSec: number | null,
  inOctets: number | null,
  outOctets: number | null
): readonly [number | null, number | null] {
  return computeCounterRate(
    prev,
    monoNow,
    uptimeSec,
    inOctets,
    outOctets,
    BITS_PER_BYTE / BITS_PER_MEGABIT
  );
}

export function computeErrorRatePerMin(
  prev: readonly [number, number | null, number | null, number | null] | null,
  monoNow: number,
  uptimeSec: number | null,
  inErrors: number | null,
  outErrors: number | null
): readonly [number | null, number | null] {
  return computeCounterRate(prev, monoNow, uptimeSec, inErrors, outErrors, SECONDS_PER_MINUTE);
}

export function ageSec(
  ts: number | null,
  nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
): number | null {
  if (ts === null) return null;
  return Math.max(0, nowSec - ts);
}

export function readLocalArpTable(): Array<{ ip: string; mac: string }> {
  try {
    const raw = readFileSync('/proc/net/arp', 'utf8');
    const out: Array<{ ip: string; mac: string }> = [];
    for (const line of raw.split(/\r?\n/).slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const ipStr = parts[0] ?? '';
      const mac = normalizeMac(parts[3]);
      if (ipStr && mac && mac !== '00:00:00:00:00:00') {
        out.push({ ip: ipStr, mac });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function formatDevicePayload(dev: ManagedDevice): Record<string, unknown> {
  return {
    id: dev.id,
    name: dev.name,
    ip: dev.ip,
    age_sec: ageSec(dev.last_ok_ts),
    ...dev.metrics
  };
}

export function resolveDeviceDisplayName(
  devId: string,
  nodeOverrides: ReadonlyMap<string, DbNodeOverride>,
  topologyPayload: TopologyPayload,
  devices: ReadonlyMap<string, ManagedDevice>
): string {
  const ov = nodeOverrides.get(devId)?.display_name?.trim();
  if (ov) return ov;
  const byNodeId = topologyPayload.nodes.find((n) => n.id === devId);
  if (byNodeId && byNodeId.name.trim()) return byNodeId.name.trim();
  const byIp = topologyPayload.nodes.find((n) => n.ip === devId);
  if (byIp && byIp.name.trim()) return byIp.name.trim();
  const dev = devices.get(devId);
  if (dev && dev.name.trim()) return dev.name.trim();
  return devId;
}

export function collectAllSwitchPortLabels(
  devices: ReadonlyMap<string, ManagedDevice>
): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const dev of devices.values()) {
    if (dev.role !== 'switch') continue;
    const labels = new Map<string, string>();
    for (const p of dev.metrics?.ports ?? []) {
      if (p.port && p.display) labels.set(p.port, p.display);
    }
    out.set(dev.id, labels);
  }
  return out;
}

const MS_PER_HOUR = 3_600_000;
const HOURS_PER_DAY = 24;

export function msUntilNextCleanupHour(nowMs: number, hour: number): number {
  const safeHour = Math.max(0, Math.min(HOURS_PER_DAY - 1, Math.trunc(hour)));
  const tz = Temporal.Now.timeZoneId();
  const zdt = Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(tz);
  let target = zdt.with({
    hour: safeHour,
    minute: 0,
    second: 0,
    millisecond: 0,
    microsecond: 0,
    nanosecond: 0
  });
  if (target.epochMilliseconds <= nowMs) {
    target = target.add({ days: 1 });
  }
  const diff = target.epochMilliseconds - nowMs;
  return diff > 0 ? diff : MS_PER_HOUR * HOURS_PER_DAY;
}
