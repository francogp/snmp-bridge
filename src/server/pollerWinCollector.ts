/**
 * Windows Exporter and Hardware Exporter host polling coordinator with per-host backoff.
 */
import type { Settings } from './config.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import { type ManagedDevice, MS_PER_SECOND, runWithConcurrency } from './pollerUtils.ts';
import {
  computeCpuDeltaPct,
  parseHardwareExporterMetrics,
  parseWindowsExporterMetrics,
  probeWindowsEndpoint,
  WIN_BACKOFF_SEC
} from './winExporterClient.ts';

export interface WinHostCollectorState {
  readonly settings: Settings;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly winHostData: Map<string, Record<string, unknown>>;
  readonly winBackoffUntil: Map<string, number>;
  readonly hwBackoffUntil: Map<string, number>;
  readonly winPrevCpu: Map<string, readonly [number, number]>;
  readonly isInLanCidrs: (ipStr: string) => boolean;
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
  const wasHwBo = (state.hwBackoffUntil.get(ip) ?? 0) > nowTs;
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
  const hwText = wasHwBo
    ? null
    : await probeWithBackoff(ip, state.settings.hwExporterPort, state.hwBackoffUntil, nowTs);
  const parsed = parseWindowsExporterMetrics(winText, nowTs);
  const cpuPct = computeCpuDeltaPct(
    state.winPrevCpu.get(ip) ?? null,
    parsed.idle_sec,
    parsed.total_sec
  );
  if (parsed.idle_sec !== null && parsed.total_sec !== null) {
    state.winPrevCpu.set(ip, [parsed.idle_sec, parsed.total_sec]);
  }
  const hw = hwText ? parseHardwareExporterMetrics(hwText) : null;
  state.winHostData.set(ip, {
    cpu_pct: cpuPct,
    mem_used_pct: parsed.mem_used_pct,
    uptime_sec: parsed.uptime_sec,
    sys_descr: parsed.sys_descr,
    temp_c: hw?.temp_c ?? parsed.temp_c,
    hdd_temp_c: hw?.hdd_temp_c ?? null,
    fan_rpm: hw?.fan_rpm ?? null,
    storage: parsed.storage,
    storage_used_pct: parsed.storage_used_pct
  });
}

export async function collectAllWinHosts(state: WinHostCollectorState): Promise<void> {
  if (!state.settings.winExporterEnabled) return;
  const nowTs = Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND;
  const ips = [...collectWinCandidateIps(state)];
  await runWithConcurrency(ips, state.settings.snmpDiscoveryConcurrency, async (ip) => {
    await collectSingleWinHost(state, ip, nowTs);
  });
}
