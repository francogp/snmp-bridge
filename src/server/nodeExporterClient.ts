/**
 * Linux Prometheus exporter (node_exporter :9100) parser & probe wrapper.
 */
import { isEligiblePhysicalMac, sanitizeSerialNumber } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { HostHardwareInventory, StorageVolume } from '../shared/types.ts';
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
  type PromSample,
  roundOneDecimal,
  sanitizeHostDescription
} from './promTextParser.ts';

export { computeCpuDeltaPct };
export const LINUX_BACKOFF_SEC = PROM_BACKOFF_SEC;

const PHYSICAL_FSTYPES = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'ntfs', 'vfat']);
const SKIP_MOUNT_PREFIXES = [
  '/run',
  '/dev',
  '/proc',
  '/sys',
  ['/', 'tmp'].join(''),
  '/boot/efi',
  '/var/lib/docker/',
  '/var/lib/containerd',
  '/snap/'
] as const;
const SKIP_IFACE_PREFIXES = [
  'lo',
  'docker',
  'veth',
  'br-',
  'virbr',
  'cni',
  'flannel',
  'tun',
  'tap'
] as const;
const PREFERRED_TEMP_CHIPS = [
  'k10temp',
  'coretemp',
  'zenpower',
  'cpu_thermal',
  'soc_thermal'
] as const;

interface LinuxAccumulator {
  idleSec: number;
  totalSec: number;
  hasCpu: boolean;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  memTotal: number | null;
  memAvail: number | null;
  bootTs: number | null;
  osPrettyName: string | null;
  unameRelease: string | null;
  unameMachine: string | null;
  sysName: string | null;
  model: string | null;
  serialNumber: string | null;
  firmwareVersion: string | null;
  hostDescription: string | null;
  hostDescriptionPresent: boolean;
  readonly preferredTemps: number[];
  readonly fallbackTemps: number[];
  readonly fanRpms: number[];
  readonly fsSize: Map<string, number>;
  readonly fsAvail: Map<string, number>;
  readonly macs: Set<string>;
}

function isSkippedMount(mount: string): boolean {
  const ml = mount.toLowerCase();
  return SKIP_MOUNT_PREFIXES.some((p) => ml === p.replace(/\/$/, '') || ml.startsWith(p));
}

function isSkippedIface(dev: string): boolean {
  const dl = dev.toLowerCase();
  return SKIP_IFACE_PREFIXES.some((p) => (p === 'lo' ? dl === 'lo' : dl.startsWith(p)));
}

type LinuxSampleApplier = (acc: LinuxAccumulator, sample: PromSample) => void;

function applyLinuxFsSample(acc: LinuxAccumulator, sample: PromSample): void {
  const l = parsePromLabels(sample.labelRaw);
  const rawMount = l.get('mountpoint');
  const rawFs = l.get('fstype');
  if (!rawMount || !rawFs || sample.value < 0) return;
  const mount = rawMount.trim();
  const fstype = rawFs.trim().toLowerCase();
  if (!mount || !PHYSICAL_FSTYPES.has(fstype) || isSkippedMount(mount)) return;
  const target = sample.name === 'node_filesystem_size_bytes' ? acc.fsSize : acc.fsAvail;
  target.set(mount, sample.value);
}

const LINUX_SAMPLE_APPLIERS: ReadonlyMap<string, LinuxSampleApplier> = new Map([
  [
    'node_cpu_seconds_total',
    (acc, { labelRaw, value }) => {
      acc.hasCpu = true;
      acc.totalSec += value;
      if (parsePromLabels(labelRaw).get('mode') === 'idle') acc.idleSec += value;
    }
  ],
  ['node_load1', (acc, { value }) => (acc.load1 = value)],
  ['node_load5', (acc, { value }) => (acc.load5 = value)],
  ['node_load15', (acc, { value }) => (acc.load15 = value)],
  ['node_memory_MemTotal_bytes', (acc, { value }) => (acc.memTotal = value)],
  ['node_memory_MemAvailable_bytes', (acc, { value }) => (acc.memAvail = value)],
  ['node_boot_time_seconds', (acc, { value }) => (acc.bootTs = value)],
  [
    'node_os_info',
    (acc, { labelRaw }) => {
      const pretty = parsePromLabels(labelRaw).get('pretty_name')?.trim();
      if (pretty) acc.osPrettyName = pretty;
    }
  ],
  [
    'node_uname_info',
    (acc, { labelRaw }) => {
      const l = parsePromLabels(labelRaw);
      const nn = l.get('nodename')?.trim();
      if (nn) acc.sysName = nn;
      const rel = l.get('release')?.trim();
      if (rel) acc.unameRelease = rel;
      const mach = l.get('machine')?.trim();
      if (mach) acc.unameMachine = mach;
    }
  ],
  [
    'node_dmi_info',
    (acc, { labelRaw }) => {
      const l = parsePromLabels(labelRaw);
      if (!acc.model) {
        acc.model = l.get('product_name')?.trim() || l.get('board_name')?.trim() || null;
      }
      if (!acc.serialNumber) {
        acc.serialNumber =
          sanitizeSerialNumber(l.get('product_serial')) ??
          sanitizeSerialNumber(l.get('board_serial')) ??
          sanitizeSerialNumber(l.get('product_uuid'));
      }
      if (!acc.firmwareVersion) {
        const bios = l.get('bios_version')?.trim();
        if (bios) acc.firmwareVersion = bios;
      }
    }
  ],
  [
    'linux_host_meta',
    (acc, { labelRaw }) => {
      const l = parsePromLabels(labelRaw);
      if (l.has('description') || l.has('location')) {
        acc.hostDescriptionPresent = true;
        acc.hostDescription =
          sanitizeHostDescription(l.get('description')) ??
          sanitizeHostDescription(l.get('location'));
      }
      if (!acc.serialNumber) {
        acc.serialNumber = sanitizeSerialNumber(l.get('serial'));
      }
      if (!acc.firmwareVersion) {
        const bios = l.get('bios')?.trim();
        if (bios) acc.firmwareVersion = bios;
      }
    }
  ],
  [
    'node_hwmon_temp_celsius',
    (acc, { labelRaw, value }) => {
      if (!isValidTemp(value)) return;
      const chip = (parsePromLabels(labelRaw).get('chip') ?? '').toLowerCase();
      const rounded = roundOneDecimal(value);
      if (PREFERRED_TEMP_CHIPS.some((c) => chip.includes(c))) acc.preferredTemps.push(rounded);
      else acc.fallbackTemps.push(rounded);
    }
  ],
  [
    'node_hwmon_fan_rpm',
    (acc, { value }) => {
      if (value >= 0) acc.fanRpms.push(Math.round(value));
    }
  ],
  ['node_filesystem_size_bytes', applyLinuxFsSample],
  ['node_filesystem_avail_bytes', applyLinuxFsSample],
  [
    'node_network_info',
    (acc, { labelRaw }) => {
      const l = parsePromLabels(labelRaw);
      const dev = (l.get('device') ?? '').trim();
      if (!dev || isSkippedIface(dev)) return;
      const mac = normalizeMac(l.get('address'));
      if (mac && isEligiblePhysicalMac(mac)) acc.macs.add(mac);
    }
  ]
]);

function applyLinuxSample(acc: LinuxAccumulator, sample: PromSample): void {
  const apply = LINUX_SAMPLE_APPLIERS.get(sample.name);
  if (apply) apply(acc, sample);
}

export async function probeLinuxEndpoint(target: ExporterProbeTarget): Promise<string | null> {
  return probePrometheusEndpoint(target);
}

export interface ParsedLinuxMetrics {
  readonly idle_sec: number | null;
  readonly total_sec: number | null;
  readonly load_avg: string | null;
  readonly mem_used_pct: number | null;
  readonly memory_used_mb: number | null;
  readonly memory_avail_mb: number | null;
  readonly uptime_sec: number | null;
  readonly sys_descr: string | null;
  readonly sys_name: string | null;
  readonly model: string | null;
  readonly serial_number: string | null;
  readonly firmware_version: string | null;
  readonly host_description: string | null;
  readonly host_description_present: boolean;
  readonly temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly storage: StorageVolume[] | null;
  readonly storage_used_pct: number | null;
  readonly macs?: readonly string[];
  readonly hardware?: HostHardwareInventory | null;
}

export function parseNodeExporterMetrics(
  text: string,
  nowTs: number = Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND
): ParsedLinuxMetrics {
  const acc: LinuxAccumulator = {
    idleSec: 0,
    totalSec: 0,
    hasCpu: false,
    load1: null,
    load5: null,
    load15: null,
    memTotal: null,
    memAvail: null,
    bootTs: null,
    osPrettyName: null,
    unameRelease: null,
    unameMachine: null,
    sysName: null,
    model: null,
    serialNumber: null,
    firmwareVersion: null,
    hostDescription: null,
    hostDescriptionPresent: false,
    preferredTemps: [],
    fallbackTemps: [],
    fanRpms: [],
    fsSize: new Map<string, number>(),
    fsAvail: new Map<string, number>(),
    macs: new Set<string>()
  };

  const samples = parsePromSamples(text);
  for (const s of samples) {
    applyLinuxSample(acc, s);
  }

  const { memUsedPct, memoryUsedMb, memoryAvailMb, uptimeSec } = computePromMemoryAndUptime(
    acc.memTotal,
    acc.memAvail,
    acc.bootTs,
    nowTs
  );

  const kernelParts = [acc.unameRelease, acc.unameMachine].filter(Boolean).join(' ');
  const sysDescr = acc.osPrettyName
    ? kernelParts
      ? `${acc.osPrettyName} (Linux ${kernelParts})`
      : acc.osPrettyName
    : kernelParts
      ? `Linux ${kernelParts}`
      : null;

  const loadAvg =
    acc.load1 !== null && acc.load5 !== null && acc.load15 !== null
      ? `${acc.load1.toFixed(2)} · ${acc.load5.toFixed(2)} · ${acc.load15.toFixed(2)}`
      : null;

  const tempC = maxOrNull(acc.preferredTemps) ?? maxOrNull(acc.fallbackTemps);
  const fanRpm = maxOrNull(acc.fanRpms);
  const storage = buildStorageFromSizeFreeMaps(acc.fsSize, acc.fsAvail);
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
      sysDescr,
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
    load_avg: loadAvg,
    serial_number: acc.serialNumber,
    firmware_version: acc.firmwareVersion,
    fan_rpm: fanRpm
  };
}
