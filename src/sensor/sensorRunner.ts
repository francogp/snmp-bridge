/**
 * Multi-interface passive sensor daemon runner: spawns one `tcpdump` process
 * per interface, decodes classic pcap binary frames, deduplicates in bounded
 * LRU RAM, posts signed batches with single-flight exponential backoff and
 * retry re-enqueue, and updates the container heartbeat file.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SENSOR_ID_RE,
  type SensorBatchPayload,
  type SensorEvent,
  type SensorIfaceInfo
} from '../shared/sensor.ts';
import { decodeEthernetFrame } from './packetDecoders.ts';
import { PcapStreamReader } from './pcapReader.ts';
import {
  buildBpfExpression,
  getInterfaceDirectIpv4Cidrs,
  isBenignTcpdumpStderr,
  listTcpdumpInterfaces,
  SENSOR_PROTOCOLS,
  verifyNetworkInterfaceExists,
  type SensorProtocol
} from './sensorInterfaces.ts';

const MAX_PENDING_EVENTS = 500;
const HEARTBEAT_UPLOAD_INTERVAL_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
const RATE_WARN_INTERVAL_MS = 60_000;
const MS_PER_SEC = 1000;
const MIN_TOKEN_LEN = 16;
const DEFAULT_MAX_EVENTS_PER_SEC = 100;
const MAX_EVENTS_PER_SEC_CAP = 5000;
const DEFAULT_FLUSH_MS = 1500;
const MIN_FLUSH_MS = 200;
const MAX_FLUSH_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_FILENAME = 'sensor.heartbeat';

export interface SensorDaemonConfig {
  readonly sensorId: string;
  readonly token: string;
  readonly centralUrl: string;
  readonly interfaces: readonly string[];
  readonly promisc: boolean;
  readonly protocols: readonly SensorProtocol[];
  readonly excludeCidrs: readonly string[];
  readonly extraBpf: string;
  readonly maxEventsPerSec: number;
  readonly flushMs: number;
  readonly heartbeatPath: string;
}

const VALID_PROTO_SET = new Set<string>(SENSOR_PROTOCOLS);

function readSensorEpochMs(): number {
  return Temporal.Now.instant().epochMilliseconds;
}

function nowSec(): number {
  return Math.floor(readSensorEpochMs() / MS_PER_SEC);
}

function parseBoundedIntEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${key} must be an integer between ${String(min)} and ${String(max)}`);
  }
  return parsed;
}

export function parseSensorDaemonConfig(env: NodeJS.ProcessEnv): SensorDaemonConfig {
  const rawSensorId = env.SENSOR_ID;
  if (typeof rawSensorId !== 'string' || !SENSOR_ID_RE.test(rawSensorId.trim())) {
    throw new Error(`Invalid or missing SENSOR_ID: "${String(rawSensorId ?? '')}"`);
  }
  const sensorId = rawSensorId.trim();
  const token = env.SENSOR_TOKEN?.trim() ?? '';
  if (token.length < MIN_TOKEN_LEN) {
    throw new Error(`SENSOR_TOKEN must be at least ${String(MIN_TOKEN_LEN)} characters`);
  }
  const centralUrl = (env.SENSOR_CENTRAL_URL?.trim() ?? '').replace(/\/+$/, '');
  if (!centralUrl.startsWith('http://') && !centralUrl.startsWith('https://')) {
    throw new Error('SENSOR_CENTRAL_URL must start with http:// or https://');
  }
  const interfaces = (env.SENSOR_INTERFACES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (interfaces.length === 0) {
    throw new Error('SENSOR_INTERFACES must specify at least one interface');
  }
  const rawProtos = env.SENSOR_PROTOCOLS?.trim() ?? SENSOR_PROTOCOLS.join(',');
  const protocols: SensorProtocol[] = [];
  for (const p of rawProtos.split(',')) {
    const t = p.trim().toLowerCase();
    if (!VALID_PROTO_SET.has(t)) {
      throw new Error(`Unknown protocol in SENSOR_PROTOCOLS: "${t}"`);
    }
    protocols.push(t as SensorProtocol);
  }
  const excludeCidrs = (env.SENSOR_EXCLUDE_CIDRS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const defaultHeartbeat = join(tmpdir(), DEFAULT_HEARTBEAT_FILENAME);
  return {
    sensorId,
    token,
    centralUrl,
    interfaces,
    promisc: env.SENSOR_PROMISC?.trim().toLowerCase() === 'true',
    protocols,
    excludeCidrs,
    extraBpf: env.SENSOR_BPF_EXTRA?.trim() ?? '',
    maxEventsPerSec: parseBoundedIntEnv(
      env,
      'SENSOR_MAX_EVENTS_PER_SEC',
      DEFAULT_MAX_EVENTS_PER_SEC,
      1,
      MAX_EVENTS_PER_SEC_CAP
    ),
    flushMs: parseBoundedIntEnv(
      env,
      'SENSOR_FLUSH_MS',
      DEFAULT_FLUSH_MS,
      MIN_FLUSH_MS,
      MAX_FLUSH_MS
    ),
    heartbeatPath: env.SENSOR_HEARTBEAT_PATH?.trim() || defaultHeartbeat
  };
}

function eventDedupKey(ev: SensorEvent): string {
  // Aggregates repeated identical events (incl. GARPs) to 1 per flush window
  if (ev.kind === 'arp_seen') return `arp:${ev.iface}:${ev.ip}:${ev.mac}:${ev.is_garp ? '1' : '0'}`;
  if (ev.kind === 'dhcp_fingerprint') return `dhcp:${ev.iface}:${ev.mac}:${ev.option60 ?? ''}`;
  if (ev.kind === 'rogue_dhcp') return `rogue:${ev.iface}:${ev.server_ip}:${ev.server_mac}`;
  return `disc:${ev.iface}:${ev.mac}:${ev.proto}:${ev.name}`;
}

function enqueuePendingEvent(pending: Map<string, SensorEvent>, ev: SensorEvent): void {
  const key = eventDedupKey(ev);
  if (pending.has(key)) pending.delete(key);
  while (pending.size >= MAX_PENDING_EVENTS) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
  pending.set(key, ev);
}

export async function runSensorDaemon(cfg: SensorDaemonConfig): Promise<void> {
  const available = await listTcpdumpInterfaces();
  const bpf = buildBpfExpression(cfg.protocols, cfg.excludeCidrs, cfg.extraBpf);
  const ifaceInfos: SensorIfaceInfo[] = [];
  const children = new Map<string, ChildProcess>();
  const restarting = new Set<string>();
  const pending = new Map<string, SensorEvent>();
  let flushInFlight = false;
  let flushTimer: NodeJS.Timeout | null = null;
  let lastUploadMs = 0;
  let backoffMs = cfg.flushMs;
  let stopped = false;

  const touchHeartbeat = (): void => {
    if (children.size === 0) return;
    writeFileSync(cfg.heartbeatPath, String(readSensorEpochMs()), 'utf8');
  };

  const spawnIface = (
    iface: string,
    directCidrs: readonly string[],
    subnet: string | null
  ): void => {
    const args = ['-w', '-', '-U', '-s', '512'];
    if (!cfg.promisc) args.push('-p');
    args.push('-i', iface, bpf);
    const child = spawn('tcpdump', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const reader = new PcapStreamReader();
    let secBucket = nowSec();
    let secCount = 0;
    let lastRateWarn = 0;

    const recordEvent = (ev: SensorEvent): void => {
      const curSec = nowSec();
      if (curSec !== secBucket) {
        secBucket = curSec;
        secCount = 0;
      }
      if (secCount >= cfg.maxEventsPerSec) {
        const ms = readSensorEpochMs();
        if (ms - lastRateWarn >= RATE_WARN_INTERVAL_MS) {
          lastRateWarn = ms;
          console.warn(
            `[sensor:${iface}] rate cap reached (${String(cfg.maxEventsPerSec)}/s); dropping excess events`
          );
        }
        return;
      }
      secCount += 1;
      enqueuePendingEvent(pending, ev);
    };

    children.set(iface, child);
    child.on('error', (err) => {
      children.delete(iface);
      console.error(`[sensor:${iface}] tcpdump spawn error:`, err);
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      try {
        for (const pkt of reader.push(chunk)) {
          const events = decodeEthernetFrame(pkt.data, {
            iface,
            subnet,
            directCidrs,
            tsSec: pkt.tsSec
          });
          for (const ev of events) {
            recordEvent(ev);
          }
        }
      } catch (err) {
        console.error(`[sensor:${iface}] pcap decode error; restarting stream:`, err);
        children.delete(iface);
        child.kill('SIGTERM');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text && !isBenignTcpdumpStderr(text)) {
        console.error(`[sensor:${iface}] tcpdump stderr: ${text}`);
      }
    });

    child.on('exit', (code, signal) => {
      children.delete(iface);
      if (!stopped && !restarting.has(iface)) {
        console.warn(
          `[sensor:${iface}] tcpdump exited (code=${String(code)}, signal=${String(signal)})`
        );
      }
    });
  };

  for (const rawIface of cfg.interfaces) {
    const iface = verifyNetworkInterfaceExists(rawIface, available);
    const directCidrs = getInterfaceDirectIpv4Cidrs(iface);
    const subnet = directCidrs[0] ?? null;
    ifaceInfos.push({ iface, subnet });
    spawnIface(iface, directCidrs, subnet);
  }
  touchHeartbeat();

  const scheduleNextFlush = (delayMs: number): void => {
    if (stopped) return;
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      void flush();
    }, delayMs);
  };

  const flush = async (): Promise<void> => {
    if (stopped || flushInFlight) return;
    touchHeartbeat();
    const shouldSendHeartbeat = readSensorEpochMs() - lastUploadMs >= HEARTBEAT_UPLOAD_INTERVAL_MS;
    if (pending.size === 0 && !shouldSendHeartbeat) {
      scheduleNextFlush(cfg.flushMs);
      return;
    }
    const events = Array.from(pending.values());
    pending.clear();
    const payload: SensorBatchPayload = {
      sensor_id: cfg.sensorId,
      sent_at: nowSec(),
      ifaces: ifaceInfos,
      events
    };
    flushInFlight = true;
    try {
      const res = await fetch(`${cfg.centralUrl}/api/sensor/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sensor-token': cfg.token
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
      });
      if (!res.ok) {
        throw new Error(`HTTP ${String(res.status)}`);
      }
      lastUploadMs = readSensorEpochMs();
      backoffMs = cfg.flushMs;
    } catch (err) {
      // Preserve newer in-flight events: only re-enqueue failed keys not already in pending
      for (const ev of events) {
        const key = eventDedupKey(ev);
        if (!pending.has(key) && pending.size < MAX_PENDING_EVENTS) {
          pending.set(key, ev);
        }
      }
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      console.warn(`[sensor] upload failed (retry in ${String(backoffMs)}ms):`, err);
    } finally {
      flushInFlight = false;
      scheduleNextFlush(backoffMs);
    }
  };

  scheduleNextFlush(cfg.flushMs);

  const watchdogTimer = setInterval(() => {
    if (stopped) return;
    for (const info of ifaceInfos) {
      if (children.has(info.iface) || restarting.has(info.iface)) continue;
      restarting.add(info.iface);
      try {
        const directCidrs = getInterfaceDirectIpv4Cidrs(info.iface);
        spawnIface(info.iface, directCidrs, directCidrs[0] ?? info.subnet);
      } finally {
        restarting.delete(info.iface);
      }
    }
    touchHeartbeat();
  }, WATCHDOG_INTERVAL_MS);

  const shutdown = (): void => {
    stopped = true;
    if (flushTimer !== null) clearTimeout(flushTimer);
    clearInterval(watchdogTimer);
    for (const child of children.values()) {
      child.kill('SIGTERM');
    }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
