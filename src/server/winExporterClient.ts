/**
 * Windows Prometheus exporter (windows_exporter :9182 & optional hardware exporter :9888) parser.
 */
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
const MAX_VALID_RPM = 20_000;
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
}

interface HardwareAccumulator {
  readonly cpuPkgTemps: number[];
  readonly cpuCoreTemps: number[];
  readonly otherTemps: number[];
  readonly hddTemps: number[];
  readonly fanRpms: number[];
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

function maxOrNull(values: readonly number[], roundOne = false): number | null {
  if (values.length === 0) return null;
  const maxVal = Math.max(...values);
  return roundOne ? roundOneDecimal(maxVal) : maxVal;
}

function applyWindowsSample(acc: WindowsAccumulator, sample: PromSample): void {
  const { name, labelRaw, value } = sample;
  if (name === 'windows_cpu_time_seconds_total' || name === 'windows_cpu_time_total') {
    const labels = parseLabels(labelRaw);
    acc.hasCpu = true;
    acc.totalSec += value;
    if (labels.get('mode') === 'idle') acc.idleSec += value;
    return;
  }
  if (name === 'windows_memory_physical_total_bytes') {
    acc.memTotal = value;
    return;
  }
  if (name === 'windows_memory_available_bytes') {
    acc.memAvail = value;
    return;
  }
  if (
    name === 'windows_system_boot_time_timestamp' ||
    name === 'windows_system_boot_time_timestamp_seconds'
  ) {
    acc.bootTs = value;
    return;
  }
  if (name === 'windows_os_info') {
    const labels = parseLabels(labelRaw);
    const prod = labels.get('product');
    const ver = labels.get('version');
    acc.sysDescr = prod && ver ? `${prod} (${ver})` : (prod ?? acc.sysDescr);
    return;
  }
  if (name === 'windows_thermalzone_high_precision_temperature') {
    const celsius = value / TENTHS_PER_UNIT - KELVIN_OFFSET;
    if (isValidTemp(celsius)) acc.tzHpTemps.push(roundOneDecimal(celsius));
    return;
  }
  if (name === 'windows_thermalzone_temperature_kelvin') {
    const celsius = value - KELVIN_OFFSET;
    if (isValidTemp(celsius)) acc.tzKTemps.push(roundOneDecimal(celsius));
    return;
  }
  if (name === 'windows_logical_disk_size_bytes' || name === 'windows_logical_disk_free_bytes') {
    const vol = (parseLabels(labelRaw).get('volume') ?? '').trim().toUpperCase();
    if (!VOLUME_RE.test(vol) || value < 0) return;
    if (name === 'windows_logical_disk_size_bytes') acc.diskSize.set(vol, value);
    else acc.diskFree.set(vol, value);
  }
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

function isIgnoredTempName(nl: string): boolean {
  return (
    nl.includes('tjmax') ||
    nl.includes('warning_temp') ||
    nl.includes('critical_temp') ||
    nl.includes('temp_time')
  );
}

function applyHardwareSample(acc: HardwareAccumulator, sample: PromSample): void {
  const nl = sample.name.toLowerCase();
  const val = sample.value;
  if (nl.includes('temp')) {
    if (isIgnoredTempName(nl) || !isValidTemp(val)) return;
    if (nl.includes('cpu_package')) acc.cpuPkgTemps.push(val);
    else if (nl.includes('core_max') || nl.includes('cpu_core')) acc.cpuCoreTemps.push(val);
    else if (nl.includes('smart_temperature') || nl.includes('storage_temperature_composite')) {
      acc.hddTemps.push(val);
    } else if (nl.includes('gpu_core')) {
      acc.otherTemps.push(val);
    }
    return;
  }
  const isFan = (nl.includes('fan') && !nl.includes('control')) || nl.endsWith('_rpm');
  if (isFan && val > 0 && val <= MAX_VALID_RPM) {
    acc.fanRpms.push(Math.round(val));
  }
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
    diskFree: new Map<string, number>()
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
    storage_used_pct: storageUsedPct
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

export interface ParsedHardwareMetrics {
  readonly temp_c: number | null;
  readonly hdd_temp_c: number | null;
  readonly fan_rpm: number | null;
}

export function parseHardwareExporterMetrics(text: string): ParsedHardwareMetrics {
  const acc: HardwareAccumulator = {
    cpuPkgTemps: [],
    cpuCoreTemps: [],
    otherTemps: [],
    hddTemps: [],
    fanRpms: []
  };

  for (const sample of parsePromSamples(text)) {
    applyHardwareSample(acc, sample);
  }

  const tempC =
    maxOrNull(acc.cpuPkgTemps, true) ??
    maxOrNull(acc.cpuCoreTemps, true) ??
    maxOrNull(acc.otherTemps, true);

  return {
    temp_c: tempC,
    hdd_temp_c: maxOrNull(acc.hddTemps, true),
    fan_rpm: maxOrNull(acc.fanRpms)
  };
}
