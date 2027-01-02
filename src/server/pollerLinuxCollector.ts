/**
 * Linux Exporter (node_exporter) host polling coordinator with per-host backoff,
 * vault override support, opt-out handling, and auto-binding discovery hook.
 */
import type { Settings } from './config.ts';
import {
  computeCpuDeltaPct,
  LINUX_BACKOFF_SEC,
  parseNodeExporterMetrics,
  probeLinuxEndpoint
} from './nodeExporterClient.ts';
import {
  buildCommonExporterPayload,
  type ExporterCollectorCallbacks,
  type ExporterDiscoverySource,
  pollExporterHosts
} from './pollerExporterHelpers.ts';

export interface LinuxHostCollectorState
  extends ExporterDiscoverySource, ExporterCollectorCallbacks {
  readonly settings: Settings;
  readonly linuxHostData: Map<string, Record<string, unknown>>;
  readonly linuxBackoffUntil: Map<string, number>;
  readonly linuxPrevCpu: Map<string, readonly [number, number]>;
}

export async function collectAllLinuxHosts(state: LinuxHostCollectorState): Promise<void> {
  await pollExporterHosts({
    source: state,
    cfg: state.settings.nodeExporter,
    concurrency: state.settings.snmpDiscoveryConcurrency,
    backoffSec: LINUX_BACKOFF_SEC,
    hostData: state.linuxHostData,
    backoffUntil: state.linuxBackoffUntil,
    prevCpu: state.linuxPrevCpu,
    probe: probeLinuxEndpoint,
    parse: parseNodeExporterMetrics,
    computeCpuDelta: computeCpuDeltaPct,
    toPayload: (parsed, cpuPct) => ({
      ...buildCommonExporterPayload(parsed, cpuPct),
      load_avg: parsed.load_avg,
      serial_number: parsed.serial_number,
      firmware_version: parsed.firmware_version,
      fan_rpm: parsed.fan_rpm
    }),
    onProtocolDiscovered: state.onProtocolDiscovered,
    onSample: state.onSample
  });
}
