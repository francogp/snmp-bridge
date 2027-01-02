/**
 * Windows Prometheus exporter (windows_exporter :9182) parser & probe wrapper.
 */
import { isEligiblePhysicalMac, sanitizeSerialNumber } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import {
  buildCommonPromHostMetrics,
  buildStorageFromSizeFreeMaps,
  computeCpuDeltaPct,
  computePromMemoryAndUptime,
  type ExporterProbeTarget,
  isValidTemp,
  maxOrNull,
  MS_PER_SECOND,
  parseHostHardwareSamples,
  parsePromLabels,
  parsePromSamples,
  probePrometheusEndpoint,
  PROM_BACKOFF_SEC,
  type PromHostBaseMetrics,
  type PromSample,
  roundOneDecimal,
  sanitizeHostDescription
} from './promTextParser.ts';

export { computeCpuDeltaPct };
export const WIN_BACKOFF_SEC = PROM_BACKOFF_SEC;

const VOLUME_RE = /^[A-Z]:$/;
const KELVIN_OFFSET = 273.15;
const TENTHS_PER_UNIT = 10;

interface WindowsAccumulator {
  idleSec: number;
  totalSec: number;
  hasCpu: boolean;
  memTotal: number | null;
  memAvail: number | null;
  bootTs: number | null;
  sysDescr: string | null;
  sysName: string | null;
  model: string | null;
  hostDescription: string | null;
  hostDescriptionPresent: boolean;
  readonly tzHpTemps: number[];
  readonly tzKTemps: number[];
  readonly diskSize: Map<string, number>;
  readonly diskFree: Map<string, number>;
  readonly macs: Set<string>;
  serialNumber: string | null;
}

type SampleApplier = (acc: WindowsAccumulator, sample: PromSample) => void;

const applyCpuSample: SampleApplier = (acc, { labelRaw, value }) => {
  acc.hasCpu = true;
  acc.totalSec += value;
  if (parsePromLabels(labelRaw).get('mode') === 'idle') acc.idleSec += value;
};

const applyBootTimeSample: SampleApplier = (acc, { value }) => {
  acc.bootTs = value;
};

const applyDiskSample: SampleApplier = (acc, { name, labelRaw, value }) => {
  const vol = (parsePromLabels(labelRaw).get('volume') ?? '').trim().toUpperCase();
  if (!VOLUME_RE.test(vol) || value < 0) return;
  const target = name === 'windows_logical_disk_size_bytes' ? acc.diskSize : acc.diskFree;
  target.set(vol, value);
};

const applyHostMetaSample: SampleApplier = (acc, { labelRaw }) => {
  const labels = parsePromLabels(labelRaw);
  const hostname = labels.get('hostname')?.trim();
  if (hostname) acc.sysName = hostname;
  if (labels.has('description')) {
    acc.hostDescriptionPresent = true;
    acc.hostDescription = sanitizeHostDescription(labels.get('description'));
  }
};

const SAMPLE_APPLIERS = new Map<string, SampleApplier>([
  ['windows_cpu_time_seconds_total', applyCpuSample],
  ['windows_cpu_time_total', applyCpuSample],
  [
    'windows_memory_physical_total_bytes',
    (acc, { value }) => {
      acc.memTotal = value;
    }
  ],
  [
    'windows_memory_available_bytes',
    (acc, { value }) => {
      acc.memAvail = value;
    }
  ],
  ['windows_system_boot_time_timestamp', applyBootTimeSample],
  ['windows_system_boot_time_timestamp_seconds', applyBootTimeSample],
  [
    'windows_os_info',
    (acc, { labelRaw }) => {
      const labels = parsePromLabels(labelRaw);
      const prod = labels.get('product');
      const ver = labels.get('version');
      acc.sysDescr = prod && ver ? `${prod} (${ver})` : (prod ?? acc.sysDescr);
    }
  ],
  [
    'windows_cs_hostname',
    (acc, { labelRaw }) => {
      if (acc.sysName) return;
      const hn = parsePromLabels(labelRaw).get('hostname')?.trim();
      if (hn) acc.sysName = hn;
    }
  ],
  ['windows_host_meta', applyHostMetaSample],
  ['windows_server_info', applyHostMetaSample],
  [
    'windows_thermalzone_high_precision_temperature',
    (acc, { value }) => {
      const celsius = value / TENTHS_PER_UNIT - KELVIN_OFFSET;
      if (isValidTemp(celsius)) acc.tzHpTemps.push(roundOneDecimal(celsius));
    }
  ],
  [
    'windows_thermalzone_temperature_kelvin',
    (acc, { value }) => {
      const celsius = value - KELVIN_OFFSET;
      if (isValidTemp(celsius)) acc.tzKTemps.push(roundOneDecimal(celsius));
    }
  ],
  ['windows_logical_disk_size_bytes', applyDiskSample],
  ['windows_logical_disk_free_bytes', applyDiskSample],
  [
    'windows_net_nic_info',
    (acc, { labelRaw }) => {
      const mac = normalizeMac(parsePromLabels(labelRaw).get('mac'));
      if (mac && isEligiblePhysicalMac(mac)) acc.macs.add(mac);
    }
  ],
  [
    'windows_dmi_info',
    (acc, { labelRaw }) => {
      const labels = parsePromLabels(labelRaw);
      if (!acc.serialNumber) {
        acc.serialNumber =
          sanitizeSerialNumber(labels.get('product_serial')) ??
          sanitizeSerialNumber(labels.get('board_serial')) ??
          sanitizeSerialNumber(labels.get('product_uuid'));
      }
      if (!acc.model) {
        const productName = labels.get('product_name')?.trim();
        const boardName = labels.get('board_name')?.trim();
        acc.model = productName || boardName || null;
      }
    }
  ]
]);

export async function probeWindowsEndpoint(target: ExporterProbeTarget): Promise<string | null> {
  return probePrometheusEndpoint(target);
}

export type ParsedWindowsMetrics = PromHostBaseMetrics;

export function parseWindowsExporterMetrics(
  text: string,
  nowTs: number = Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND
): ParsedWindowsMetrics {
  const acc: WindowsAccumulator = {
    idleSec: 0,
    totalSec: 0,
    hasCpu: false,
    memTotal: null,
    memAvail: null,
    bootTs: null,
    sysDescr: null,
    sysName: null,
    model: null,
    hostDescription: null,
    hostDescriptionPresent: false,
    tzHpTemps: [],
    tzKTemps: [],
    diskSize: new Map<string, number>(),
    diskFree: new Map<string, number>(),
    macs: new Set<string>(),
    serialNumber: null
  };

  const samples = parsePromSamples(text);
  for (const sample of samples) {
    const apply = SAMPLE_APPLIERS.get(sample.name);
    if (apply) apply(acc, sample);
  }

  const { memUsedPct, memoryUsedMb, memoryAvailMb, uptimeSec } = computePromMemoryAndUptime(
    acc.memTotal,
    acc.memAvail,
    acc.bootTs,
    nowTs
  );

  const tempC = maxOrNull(acc.tzHpTemps) ?? maxOrNull(acc.tzKTemps);
  const storage = buildStorageFromSizeFreeMaps(acc.diskSize, acc.diskFree);
  const hardware = parseHostHardwareSamples(samples);

  return {
    ...buildCommonPromHostMetrics({
      hasCpu: acc.hasCpu,
      idleSec: acc.idleSec,
      totalSec: acc.totalSec,
      memUsedPct,
      memoryUsedMb,
      memoryAvailMb,
      uptimeSec,
      sysDescr: acc.sysDescr,
      sysName: acc.sysName,
      model: acc.model,
      serialNumber: acc.serialNumber,
      hostDescription: acc.hostDescription,
      hostDescriptionPresent: acc.hostDescriptionPresent,
      tempC,
      storage,
      macs: acc.macs,
      hardware
    }),
    ...(acc.serialNumber ? { serial_number: acc.serialNumber } : {})
  };
}
