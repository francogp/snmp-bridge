/**
 * Shared Prometheus exporter host discovery, override target resolution,
 * backoff tracking, and concurrent polling helpers for Windows and Linux collectors.
 */
import type { PrometheusExporterConfig } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { type ManagedDevice, MS_PER_SECOND, runWithConcurrency } from './pollerUtils.ts';
import type { ExporterProbeTarget, PromHostBaseMetrics } from './promTextParser.ts';

export interface ExporterDiscoverySource {
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly wifiClients?: ReadonlyArray<{ readonly ip?: string | null }>;
  readonly isInLanCidrs: (ipStr: string) => boolean;
}

export interface ExporterCollectorCallbacks {
  readonly onProtocolDiscovered?: (mac: string | null, ip: string) => void;
  readonly onSample?: (
    nowTs: number,
    ip: string,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null
  ) => void;
}

export type ParsedExporterHost = PromHostBaseMetrics;

export function buildCommonExporterPayload(
  parsed: ParsedExporterHost,
  cpuPct: number | null
): Record<string, unknown> {
  return {
    cpu_pct: cpuPct,
    mem_used_pct: parsed.mem_used_pct,
    memory_used_mb: parsed.memory_used_mb,
    memory_avail_mb: parsed.memory_avail_mb,
    uptime_sec: parsed.uptime_sec,
    sys_descr: parsed.sys_descr,
    sys_name: parsed.sys_name,
    model: parsed.model,
    host_description: parsed.host_description,
    host_description_present: parsed.host_description_present,
    temp_c: parsed.temp_c,
    storage: parsed.storage,
    storage_used_pct: parsed.storage_used_pct,
    ...(parsed.macs ? { macs: parsed.macs } : {}),
    ...(parsed.hardware ? { hardware: parsed.hardware } : {})
  };
}

export interface ExporterPollBatchConfig<TParsed extends ParsedExporterHost> {
  readonly source: ExporterDiscoverySource;
  readonly cfg: PrometheusExporterConfig;
  readonly concurrency: number;
  readonly backoffSec: number;
  readonly hostData: Map<string, Record<string, unknown>>;
  readonly backoffUntil: Map<string, number>;
  readonly prevCpu: Map<string, readonly [number, number]>;
  readonly probe: (target: ExporterProbeTarget) => Promise<string | null>;
  readonly parse: (text: string, nowTs: number) => TParsed;
  readonly computeCpuDelta: (
    prev: readonly [number, number] | null,
    idleSec: number | null,
    totalSec: number | null
  ) => number | null;
  readonly toPayload: (parsed: TParsed, cpuPct: number | null) => Record<string, unknown>;
  readonly onProtocolDiscovered?: (mac: string | null, ip: string) => void;
  readonly onSample?: (
    nowTs: number,
    ip: string,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null
  ) => void;
}

function collectExporterCandidateIps(
  source: ExporterDiscoverySource,
  cfg: PrometheusExporterConfig
): Set<string> {
  const candidateIps = new Set<string>();
  for (const d of source.devices.values()) {
    for (const a of d.topo?.arp ?? []) {
      if (source.isInLanCidrs(a.ip)) candidateIps.add(a.ip);
    }
  }
  for (const lease of source.dhcpLeases.values()) {
    if (lease.ip && source.isInLanCidrs(lease.ip)) candidateIps.add(lease.ip);
  }
  for (const client of source.wifiClients ?? []) {
    if (client.ip && source.isInLanCidrs(client.ip)) candidateIps.add(client.ip);
  }
  for (const ip of cfg.explicitNodeIps) {
    if (ip) candidateIps.add(ip);
  }
  return candidateIps;
}

function resolveExporterProbeTarget(
  ip: string,
  cfg: PrometheusExporterConfig
): ExporterProbeTarget {
  const ov = cfg.nodeOverrides.get(ip);
  if (ov) {
    return {
      ip,
      scheme: ov.scheme,
      port: ov.port,
      verifyTls: ov.verifyTls,
      timeoutMs: ov.timeoutMs,
      user: ov.user,
      pass: ov.pass
    };
  }
  return {
    ip,
    scheme: cfg.scheme,
    port: cfg.port,
    verifyTls: cfg.verifyTls,
    timeoutMs: cfg.timeoutMs,
    user: cfg.user,
    pass: cfg.pass
  };
}

export async function pollExporterHosts<TParsed extends ParsedExporterHost>(
  opts: ExporterPollBatchConfig<TParsed>
): Promise<void> {
  if (!opts.cfg.enabled) return;
  const nowTs = Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND;
  const ips = [...collectExporterCandidateIps(opts.source, opts.cfg)];
  await runWithConcurrency(ips, opts.concurrency, async (ip) => {
    if (opts.cfg.disabledNodeKeys.has(ip) || opts.cfg.disabledNodeKeys.has(`ip:${ip}`)) {
      opts.hostData.delete(ip);
      opts.prevCpu.delete(ip);
      return;
    }
    const wasBackedOff = (opts.backoffUntil.get(ip) ?? 0) > nowTs;
    const target = resolveExporterProbeTarget(ip, opts.cfg);
    let text: string | null = null;
    if (!wasBackedOff) {
      text = await opts.probe(target);
      if (text === null) opts.backoffUntil.set(ip, nowTs + opts.backoffSec);
      else opts.backoffUntil.delete(ip);
    }
    if (text === null) {
      if (!wasBackedOff) {
        opts.hostData.delete(ip);
        opts.prevCpu.delete(ip);
      }
      return;
    }
    const parsed = opts.parse(text, nowTs);
    const cpuPct = opts.computeCpuDelta(
      opts.prevCpu.get(ip) ?? null,
      parsed.idle_sec,
      parsed.total_sec
    );
    if (parsed.idle_sec !== null && parsed.total_sec !== null) {
      opts.prevCpu.set(ip, [parsed.idle_sec, parsed.total_sec]);
    }
    const primaryMac = parsed.macs?.[0] ?? null;
    opts.onProtocolDiscovered?.(primaryMac, ip);
    opts.hostData.set(ip, opts.toPayload(parsed, cpuPct));
    opts.onSample?.(
      Math.floor(nowTs),
      ip,
      cpuPct,
      parsed.mem_used_pct,
      parsed.uptime_sec,
      parsed.temp_c
    );
  });
}
