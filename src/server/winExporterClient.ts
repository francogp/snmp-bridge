/**
 * Windows Prometheus exporter (windows_exporter :9182) parser.
 */
import { isEligiblePhysicalMac, sanitizeSerialNumber } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { StorageVolume } from '../shared/types.ts';
import { httpGetText } from './httpClient.ts';

const WIN_TIMEOUT_MS = 3000;
export const WIN_BACKOFF_SEC = 300;
const MAX_RESPONSE_BYTES = 1_048_576;

const LINE_RE =
  /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/;
const LABEL_RE = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
const VOLUME_RE = /^[A-Z]:$/;
const BYTES_PER_GIB = 1024 ** 3;
const KELVIN_OFFSET = 273.15;
const MIN_VALID_TEMP = 1;
const MAX_VALID_TEMP = 115;
const HTTP_OK = 200;
const TENTHS_PER_UNIT = 10;
const HUNDREDTHS_PER_UNIT = 100;
const PERCENT_SCALE = 100;
const PERCENT_TENTHS_SCALE = 1000;
const MS_PER_SECOND = 1000;

interface PromSample {
  readonly name: string;
  readonly labelRaw: string | undefined;
  readonly value: number;
}

interface WindowsAccumulator {
  idleSec: number;
  totalSec: number;
  hasCpu: boolean;
  memTotal: number | null;
  memAvail: number | null;
  bootTs: number | null;
  sysDescr: string | null;
  readonly tzHpTemps: number[];
  readonly tzKTemps: number[];
  readonly diskSize: Map<string, number>;
  readonly diskFree: Map<string, number>;
  readonly macs: Set<string>;
  serialNumber: string | null;
}

function parseLabels(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  LABEL_RE.lastIndex = 0;
  for (let m = LABEL_RE.exec(raw); m !== null; m = LABEL_RE.exec(raw)) {
    if (m[1] !== undefined && m[2] !== undefined) {
      out.set(m[1], m[2]);
    }
  }
  return out;
}

function parsePromSamples(text: string): PromSample[] {
  const samples: PromSample[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw || raw.startsWith('#')) continue;
    const m = LINE_RE.exec(raw);
    if (!m?.[1] || !m[3]) continue;
    const value = Number(m[3]);
    if (!Number.isFinite(value)) continue;
    samples.push({ name: m[1], labelRaw: m[2], value });
  }
  return samples;
}

function isValidTemp(val: number): boolean {
  return val >= MIN_VALID_TEMP && val <= MAX_VALID_TEMP;
}

function roundOneDecimal(val: number): number {
  return Math.round(val * TENTHS_PER_UNIT) / TENTHS_PER_UNIT;
}

function roundTwoDecimals(val: number): number {
  return Math.round(val * HUNDREDTHS_PER_UNIT) / HUNDREDTHS_PER_UNIT;
}

function maxOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.max(...values);
}

type SampleApplier = (acc: WindowsAccumulator, sample: PromSample) => void;

const applyCpuSample: SampleApplier = (acc, { labelRaw, value }) => {
  acc.hasCpu = true;
  acc.totalSec += value;
  if (parseLabels(labelRaw).get('mode') === 'idle') acc.idleSec += value;
};

const applyBootTimeSample: SampleApplier = (acc, { value }) => {
  acc.bootTs = value;
};

const applyDiskSample: SampleApplier = (acc, { name, labelRaw, value }) => {
  const vol = (parseLabels(labelRaw).get('volume') ?? '').trim().toUpperCase();
  if (!VOLUME_RE.test(vol) || value < 0) return;
  const target = name === 'windows_logical_disk_size_bytes' ? acc.diskSize : acc.diskFree;
  target.set(vol, value);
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
      const labels = parseLabels(labelRaw);
      const prod = labels.get('product');
      const ver = labels.get('version');
      acc.sysDescr = prod && ver ? `${prod} (${ver})` : (prod ?? acc.sysDescr);
    }
  ],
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
      const mac = normalizeMac(parseLabels(labelRaw).get('mac'));
      if (mac && isEligiblePhysicalMac(mac)) acc.macs.add(mac);
    }
  ],
  [
    'windows_dmi_info',
    (acc, { labelRaw }) => {
      if (acc.serialNumber) return;
      const labels = parseLabels(labelRaw);
      acc.serialNumber =
        sanitizeSerialNumber(labels.get('product_serial')) ??
        sanitizeSerialNumber(labels.get('board_serial')) ??
        sanitizeSerialNumber(labels.get('product_uuid'));
    }
  ]
]);

function applyWindowsSample(acc: WindowsAccumulator, sample: PromSample): void {
  const apply = SAMPLE_APPLIERS.get(sample.name);
  if (apply) apply(acc, sample);
}

function buildWindowsStorage(
  diskSize: ReadonlyMap<string, number>,
  diskFree: ReadonlyMap<string, number>
): StorageVolume[] {
  const storage: StorageVolume[] = [];
  for (const vol of [...diskSize.keys()].sort()) {
    const tot = diskSize.get(vol);
    const freeRaw = diskFree.get(vol);
    if (tot === undefined || tot <= 0 || freeRaw === undefined) continue;
    const free = Math.min(tot, Math.max(0, freeRaw));
    const usedPct = Math.round(((tot - free) / tot) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT;
    storage.push({
      name: vol,
      total_gb: roundTwoDecimals(tot / BYTES_PER_GIB),
      free_gb: roundTwoDecimals(free / BYTES_PER_GIB),
      used_pct: usedPct
    });
  }
  return storage;
}

export async function probeWindowsEndpoint(ip: string, port: number): Promise<string | null> {
  const url = `http://${ip}:${String(port)}/metrics`;
  try {
    const { status, text } = await httpGetText(
      url,
      { verifyTls: true, timeoutMs: WIN_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES },
      { 'accept-encoding': 'gzip' }
    );
    return status === HTTP_OK ? text : null;
  } catch {
    return null;
  }
}

export interface ParsedWindowsMetrics {
  readonly idle_sec: number | null;
  readonly total_sec: number | null;
  readonly mem_used_pct: number | null;
  readonly uptime_sec: number | null;
  readonly sys_descr: string | null;
  readonly temp_c: number | null;
  readonly storage: StorageVolume[] | null;
  readonly storage_used_pct: number | null;
  readonly macs?: readonly string[];
  readonly serial_number?: string | null;
}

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
    tzHpTemps: [],
    tzKTemps: [],
    diskSize: new Map<string, number>(),
    diskFree: new Map<string, number>(),
    macs: new Set<string>(),
    serialNumber: null
  };

  for (const sample of parsePromSamples(text)) {
    applyWindowsSample(acc, sample);
  }

  let memUsedPct: number | null = null;
  if (acc.memTotal !== null && acc.memTotal > 0 && acc.memAvail !== null) {
    const used = Math.max(0, acc.memTotal - acc.memAvail);
    memUsedPct = Math.round((used / acc.memTotal) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT;
  }

  const uptimeSec =
    acc.bootTs !== null && acc.bootTs > 0 && acc.bootTs <= nowTs
      ? Math.trunc(nowTs - acc.bootTs)
      : null;

  const tempC = maxOrNull(acc.tzHpTemps) ?? maxOrNull(acc.tzKTemps);
  const storage = buildWindowsStorage(acc.diskSize, acc.diskFree);
  const storageUsedPct = storage.length > 0 ? Math.max(...storage.map((d) => d.used_pct)) : null;

  return {
    idle_sec: acc.hasCpu ? acc.idleSec : null,
    total_sec: acc.hasCpu ? acc.totalSec : null,
    mem_used_pct: memUsedPct,
    uptime_sec: uptimeSec,
    sys_descr: acc.sysDescr,
    temp_c: tempC,
    storage: storage.length > 0 ? storage : null,
    storage_used_pct: storageUsedPct,
    ...(acc.macs.size > 0 ? { macs: [...acc.macs].sort() } : {}),
    ...(acc.serialNumber ? { serial_number: acc.serialNumber } : {})
  };
}

export function computeCpuDeltaPct(
  prev: readonly [number, number] | null,
  idleSec: number | null,
  totalSec: number | null
): number | null {
  if (!prev || idleSec === null || totalSec === null) return null;
  const dIdle = idleSec - prev[0];
  const dTotal = totalSec - prev[1];
  if (dTotal <= 0 || dIdle < 0) return null;
  const pct = (1 - dIdle / dTotal) * PERCENT_SCALE;
  return roundOneDecimal(Math.max(0, Math.min(PERCENT_SCALE, pct)));
}
