/**
 * Windows Exporter host polling coordinator with per-host backoff,
 * vault override support, opt-out handling, and auto-binding discovery hook.
 */
import type { Settings } from './config.ts';
import {
  buildCommonExporterPayload,
  type ExporterCollectorCallbacks,
  type ExporterDiscoverySource,
  pollExporterHosts
} from './pollerExporterHelpers.ts';
import {
  computeCpuDeltaPct,
  parseWindowsExporterMetrics,
  probeWindowsEndpoint,
  WIN_BACKOFF_SEC
} from './winExporterClient.ts';

export interface WinHostCollectorState extends ExporterDiscoverySource, ExporterCollectorCallbacks {
  readonly settings: Settings;
  readonly winHostData: Map<string, Record<string, unknown>>;
  readonly winBackoffUntil: Map<string, number>;
  readonly winPrevCpu: Map<string, readonly [number, number]>;
}

export async function collectAllWinHosts(state: WinHostCollectorState): Promise<void> {
  await pollExporterHosts({
    source: state,
    cfg: state.settings.winExporter,
    concurrency: state.settings.snmpDiscoveryConcurrency,
    backoffSec: WIN_BACKOFF_SEC,
    hostData: state.winHostData,
    backoffUntil: state.winBackoffUntil,
    prevCpu: state.winPrevCpu,
    probe: probeWindowsEndpoint,
    parse: parseWindowsExporterMetrics,
    computeCpuDelta: computeCpuDeltaPct,
    toPayload: (parsed, cpuPct) => ({
      ...buildCommonExporterPayload(parsed, cpuPct),
      ...(parsed.serial_number ? { serial_number: parsed.serial_number } : {})
    }),
    onProtocolDiscovered: state.onProtocolDiscovered,
    onSample: state.onSample
  });
}
