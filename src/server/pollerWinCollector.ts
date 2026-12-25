/**
 * Windows Exporter host polling coordinator with per-host backoff.
 */
import type { Settings } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { type ManagedDevice, MS_PER_SECOND, runWithConcurrency } from './pollerUtils.ts';
import {
  computeCpuDeltaPct,
  parseWindowsExporterMetrics,
  probeWindowsEndpoint,
  WIN_BACKOFF_SEC
} from './winExporterClient.ts';

export interface WinHostCollectorState {
  readonly settings: Settings;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly wifiClients?: ReadonlyArray<{ readonly ip?: string | null }>;
  readonly winHostData: Map<string, Record<string, unknown>>;
  readonly winBackoffUntil: Map<string, number>;
  readonly winPrevCpu: Map<string, readonly [number, number]>;
  readonly isInLanCidrs: (ipStr: string) => boolean;
  readonly onSample?: (
    nowTs: number,
    ip: string,
    cpuPct: number | null,
    memUsedPct: number | null,
    uptimeSec: number | null,
    tempC: number | null
  ) => void;
}

function collectWinCandidateIps(state: WinHostCollectorState): Set<string> {
  const candidateIps = new Set<string>();
  for (const d of state.devices.values()) {
    for (const a of d.topo?.arp ?? []) {
      if (state.isInLanCidrs(a.ip)) candidateIps.add(a.ip);
    }
  }
  for (const lease of state.dhcpLeases.values()) {
    if (lease.ip && state.isInLanCidrs(lease.ip)) candidateIps.add(lease.ip);
  }
  for (const client of state.wifiClients ?? []) {
    if (client.ip && state.isInLanCidrs(client.ip)) candidateIps.add(client.ip);
  }
  return candidateIps;
}

async function probeWithBackoff(
  ip: string,
  port: number,
  backoffMap: Map<string, number>,
  nowTs: number
): Promise<string | null> {
  const text = await probeWindowsEndpoint(ip, port);
  if (text === null) backoffMap.set(ip, nowTs + WIN_BACKOFF_SEC);
  else backoffMap.delete(ip);
  return text;
}

async function collectSingleWinHost(
  state: WinHostCollectorState,
  ip: string,
  nowTs: number
): Promise<void> {
  const wasWinBo = (state.winBackoffUntil.get(ip) ?? 0) > nowTs;
  const winText = wasWinBo
    ? null
    : await probeWithBackoff(ip, state.settings.winExporterPort, state.winBackoffUntil, nowTs);
  if (winText === null) {
    if (!wasWinBo) {
      state.winHostData.delete(ip);
      state.winPrevCpu.delete(ip);
    }
    return;
  }
  const parsed = parseWindowsExporterMetrics(winText, nowTs);
  const cpuPct = computeCpuDeltaPct(
    state.winPrevCpu.get(ip) ?? null,
    parsed.idle_sec,
    parsed.total_sec
  );
  if (parsed.idle_sec !== null && parsed.total_sec !== null) {
    state.winPrevCpu.set(ip, [parsed.idle_sec, parsed.total_sec]);
  }
  state.winHostData.set(ip, {
    cpu_pct: cpuPct,
    mem_used_pct: parsed.mem_used_pct,
    uptime_sec: parsed.uptime_sec,
    sys_descr: parsed.sys_descr,
    temp_c: parsed.temp_c,
    storage: parsed.storage,
    storage_used_pct: parsed.storage_used_pct,
    ...(parsed.macs ? { macs: parsed.macs } : {}),
    ...(parsed.serial_number ? { serial_number: parsed.serial_number } : {})
  });
  state.onSample?.(
    Math.floor(nowTs),
    ip,
    cpuPct,
    parsed.mem_used_pct,
    parsed.uptime_sec,
    parsed.temp_c
  );
}

export async function collectAllWinHosts(state: WinHostCollectorState): Promise<void> {
  if (!state.settings.winExporterEnabled) return;
  const nowTs = Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND;
  const ips = [...collectWinCandidateIps(state)];
  await runWithConcurrency(ips, state.settings.snmpDiscoveryConcurrency, async (ip) => {
    await collectSingleWinHost(state, ip, nowTs);
  });
}
