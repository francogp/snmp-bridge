/**
 * Shared leaf Prometheus text-exposition parser, hardware inventory parser,
 * host description sanitizer, and HTTP/HTTPS + Basic Auth probe helper.
 */
import { hasControlChar } from '../shared/normalize.ts';
import type {
  HardwareBoardInfo,
  HardwareCpuInfo,
  HardwareDiskInfo,
  HardwareGpuInfo,
  HardwareRamModule,
  HostHardwareInventory,
  StorageVolume
} from '../shared/types.ts';
import { httpGetText } from './httpClient.ts';
import { createSsrfSafeLookup } from './ssrfGuard.ts';

export const PROM_BACKOFF_SEC = 300;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_HOST_DESCRIPTION_LEN = 256;
const HTTP_OK = 200;
const MIN_VALID_TEMP = 1;
const MAX_VALID_TEMP = 115;
const TENTHS_PER_UNIT = 10;
const HUNDREDTHS_PER_UNIT = 100;
const PERCENT_SCALE = 100;
const BYTES_PER_GIB = 1024 ** 3;
const BYTES_PER_MIB = 1024 ** 2;
export const MS_PER_SECOND = 1000;
const PERCENT_TENTHS_SCALE = 1000;

const LINE_RE =
  /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/;
const LABEL_RE = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;

export interface PromSample {
  readonly name: string;
  readonly labelRaw: string | undefined;
  readonly value: number;
}

export interface ExporterProbeTarget {
  readonly ip: string;
  readonly scheme: 'http' | 'https';
  readonly port: number;
  readonly verifyTls: boolean;
  readonly timeoutMs: number;
  readonly user: string | null;
  readonly pass: string | null;
}

function unescapePromLabelValue(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    i += 1;
    if (next === 'n') out += '\n';
    else if (next === '"') out += '"';
    else if (next === '\\') out += '\\';
    else out += next;
  }
  return out;
}

export function parsePromLabels(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  LABEL_RE.lastIndex = 0;
  for (let m = LABEL_RE.exec(raw); m !== null; m = LABEL_RE.exec(raw)) {
    if (m[1] !== undefined && m[2] !== undefined) {
      out.set(m[1], unescapePromLabelValue(m[2]));
    }
  }
  return out;
}

export function parsePromSamples(text: string): PromSample[] {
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

export function isValidTemp(val: number): boolean {
  return val >= MIN_VALID_TEMP && val <= MAX_VALID_TEMP;
}

export function roundOneDecimal(val: number): number {
  return Math.round(val * TENTHS_PER_UNIT) / TENTHS_PER_UNIT;
}

function roundTwoDecimals(val: number): number {
  return Math.round(val * HUNDREDTHS_PER_UNIT) / HUNDREDTHS_PER_UNIT;
}

export function maxOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.max(...values);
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

export function sanitizeHostDescription(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\r?\n/g, ' ').trim();
  if (!cleaned || hasControlChar(cleaned)) return null;
  return cleaned.length > MAX_HOST_DESCRIPTION_LEN
    ? cleaned.slice(0, MAX_HOST_DESCRIPTION_LEN).trim()
    : cleaned;
}

function optionalInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function optionalFloat(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? roundTwoDecimals(n) : null;
}

function nonEmptyOrNull(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

export function buildHardwareInventoryOrNull(
  cpus: readonly HardwareCpuInfo[],
  board: HardwareBoardInfo | null,
  ramModules: readonly HardwareRamModule[],
  gpus: readonly HardwareGpuInfo[],
  disks: readonly HardwareDiskInfo[]
): HostHardwareInventory | null {
  if (
    cpus.length === 0 &&
    board === null &&
    ramModules.length === 0 &&
    gpus.length === 0 &&
    disks.length === 0
  ) {
    return null;
  }
  return {
    ...(cpus.length > 0 ? { cpu: [...cpus] } : {}),
    ...(board !== null ? { board } : {}),
    ...(ramModules.length > 0 ? { ram_modules: [...ramModules] } : {}),
    ...(gpus.length > 0 ? { gpus: [...gpus] } : {}),
    ...(disks.length > 0 ? { disks: [...disks] } : {})
  };
}

export function computePromMemoryAndUptime(
  memTotal: number | null,
  memAvail: number | null,
  bootTs: number | null,
  nowTs: number
): {
  readonly memUsedPct: number | null;
  readonly memoryUsedMb: number | null;
  readonly memoryAvailMb: number | null;
  readonly uptimeSec: number | null;
} {
  let memUsedPct: number | null = null;
  let memoryUsedMb: number | null = null;
  let memoryAvailMb: number | null = null;
  if (memTotal !== null && memTotal > 0 && memAvail !== null) {
    const used = Math.max(0, memTotal - memAvail);
    memUsedPct = Math.round((used / memTotal) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT;
    memoryUsedMb = Math.round(used / BYTES_PER_MIB);
    memoryAvailMb = Math.round(Math.max(0, memAvail) / BYTES_PER_MIB);
  }
  const uptimeSec =
    bootTs !== null && bootTs > 0 && bootTs <= nowTs ? Math.trunc(nowTs - bootTs) : null;
  return { memUsedPct, memoryUsedMb, memoryAvailMb, uptimeSec };
}

export function buildStorageFromSizeFreeMaps(
  sizeMap: ReadonlyMap<string, number>,
  freeMap: ReadonlyMap<string, number>
): StorageVolume[] {
  const storage: StorageVolume[] = [];
  for (const name of [...sizeMap.keys()].sort()) {
    const tot = sizeMap.get(name);
    const freeRaw = freeMap.get(name);
    if (tot === undefined || tot <= 0 || freeRaw === undefined) continue;
    const free = Math.min(tot, Math.max(0, freeRaw));
    const usedPct = Math.round(((tot - free) / tot) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT;
    storage.push({
      name,
      total_gb: roundTwoDecimals(tot / BYTES_PER_GIB),
      free_gb: roundTwoDecimals(free / BYTES_PER_GIB),
      used_pct: usedPct
    });
  }
  return storage;
}

interface HwAccumulator {
  readonly cpus: HardwareCpuInfo[];
  board: HardwareBoardInfo | null;
  readonly ramModules: HardwareRamModule[];
  readonly gpus: HardwareGpuInfo[];
  readonly disks: HardwareDiskInfo[];
}

const HW_SAMPLE_APPLIERS: ReadonlyMap<string, (acc: HwAccumulator, sample: PromSample) => void> =
  new Map([
    [
      'host_hw_cpu',
      (acc, s) => {
        const l = parsePromLabels(s.labelRaw);
        const model = nonEmptyOrNull(l.get('model'));
        if (!model) return;
        acc.cpus.push({
          model,
          cores: optionalInt(l.get('cores')),
          threads: optionalInt(l.get('threads')),
          max_mhz: optionalInt(l.get('max_mhz'))
        });
      }
    ],
    [
      'host_hw_board',
      (acc, s) => {
        const l = parsePromLabels(s.labelRaw);
        acc.board = {
          manufacturer: nonEmptyOrNull(l.get('manufacturer')),
          product: nonEmptyOrNull(l.get('product')),
          serial: nonEmptyOrNull(l.get('serial')),
          bios_vendor: nonEmptyOrNull(l.get('bios_vendor')),
          bios_version: nonEmptyOrNull(l.get('bios_version')),
          bios_date: nonEmptyOrNull(l.get('bios_date'))
        };
      }
    ],
    [
      'host_hw_ram_module',
      (acc, s) => {
        const l = parsePromLabels(s.labelRaw);
        const slot = nonEmptyOrNull(l.get('slot')) ?? `DIMM${String(acc.ramModules.length + 1)}`;
        const sizeGb =
          optionalFloat(l.get('size_gb')) ?? (s.value > 0 ? roundTwoDecimals(s.value) : null);
        if (sizeGb === null) return;
        acc.ramModules.push({
          slot,
          size_gb: sizeGb,
          speed_mhz: optionalInt(l.get('speed_mhz')),
          type: nonEmptyOrNull(l.get('type')),
          manufacturer: nonEmptyOrNull(l.get('manufacturer')),
          part_number: nonEmptyOrNull(l.get('part_number'))
        });
      }
    ],
    [
      'host_hw_gpu',
      (acc, s) => {
        const l = parsePromLabels(s.labelRaw);
        const name = nonEmptyOrNull(l.get('name'));
        if (!name) return;
        acc.gpus.push({
          name,
          vram_gb: optionalFloat(l.get('vram_gb')),
          driver_version: nonEmptyOrNull(l.get('driver_version'))
        });
      }
    ],
    [
      'host_hw_disk',
      (acc, s) => {
        const l = parsePromLabels(s.labelRaw);
        const model = nonEmptyOrNull(l.get('model'));
        const sizeGb =
          optionalFloat(l.get('size_gb')) ?? (s.value > 0 ? roundTwoDecimals(s.value) : null);
        if (!model || sizeGb === null) return;
        acc.disks.push({
          model,
          size_gb: sizeGb,
          bus: nonEmptyOrNull(l.get('bus')),
          media_type: nonEmptyOrNull(l.get('media_type')),
          health: nonEmptyOrNull(l.get('health')),
          serial: nonEmptyOrNull(l.get('serial'))
        });
      }
    ]
  ]);

/**
 * Parses unified static hardware inventory metrics emitted by Windows (`sync-host-hw.ps1`)
 * and Linux (`snmp-bridge-hw-inventory.service`) textfile collectors.
 */
export function parseHostHardwareSamples(
  samples: readonly PromSample[]
): HostHardwareInventory | null {
  const acc: HwAccumulator = { cpus: [], board: null, ramModules: [], gpus: [], disks: [] };
  for (const s of samples) {
    const apply = HW_SAMPLE_APPLIERS.get(s.name);
    if (apply) apply(acc, s);
  }
  return buildHardwareInventoryOrNull(acc.cpus, acc.board, acc.ramModules, acc.gpus, acc.disks);
}

export interface PromHostBaseInput {
  readonly hasCpu: boolean;
  readonly idleSec: number;
  readonly totalSec: number;
  readonly memUsedPct: number | null;
  readonly memoryUsedMb: number | null;
  readonly memoryAvailMb: number | null;
  readonly uptimeSec: number | null;
  readonly sysDescr: string | null;
  readonly sysName: string | null;
  readonly model: string | null;
  readonly serialNumber: string | null;
  readonly firmwareVersion?: string | null;
  readonly hostDescription: string | null;
  readonly hostDescriptionPresent: boolean;
  readonly tempC: number | null;
  readonly storage: readonly StorageVolume[];
  readonly macs: ReadonlySet<string>;
  readonly hardware: HostHardwareInventory | null;
}

export interface PromHostBaseMetrics {
  readonly idle_sec: number | null;
  readonly total_sec: number | null;
  readonly mem_used_pct: number | null;
  readonly memory_used_mb: number | null;
  readonly memory_avail_mb: number | null;
  readonly uptime_sec: number | null;
  readonly sys_descr: string | null;
  readonly sys_name: string | null;
  readonly model: string | null;
  readonly serial_number?: string | null;
  readonly host_description: string | null;
  readonly host_description_present: boolean;
  readonly temp_c: number | null;
  readonly storage: StorageVolume[] | null;
  readonly storage_used_pct: number | null;
  readonly macs?: readonly string[];
  readonly hardware?: HostHardwareInventory | null;
}

export function buildCommonPromHostMetrics(input: PromHostBaseInput): PromHostBaseMetrics {
  const storageUsedPct =
    input.storage.length > 0 ? Math.max(...input.storage.map((d) => d.used_pct)) : null;
  return {
    idle_sec: input.hasCpu ? input.idleSec : null,
    total_sec: input.hasCpu ? input.totalSec : null,
    mem_used_pct: input.memUsedPct,
    memory_used_mb: input.memoryUsedMb,
    memory_avail_mb: input.memoryAvailMb,
    uptime_sec: input.uptimeSec,
    sys_descr: input.sysDescr,
    sys_name: input.sysName,
    model: input.model,
    host_description: input.hostDescription,
    host_description_present: input.hostDescriptionPresent,
    temp_c: input.tempC,
    storage: input.storage.length > 0 ? [...input.storage] : null,
    storage_used_pct: storageUsedPct,
    ...(input.macs.size > 0 ? { macs: [...input.macs].sort() } : {}),
    ...(input.hardware ? { hardware: input.hardware } : {})
  };
}

export async function probePrometheusEndpoint(target: ExporterProbeTarget): Promise<string | null> {
  const url = `${target.scheme}://${target.ip}:${String(target.port)}/metrics`;
  const headers = new Headers({ 'accept-encoding': 'gzip' });
  if (target.user && target.pass) {
    headers.set(
      'authorization',
      `Basic ${Buffer.from(`${target.user}:${target.pass}`).toString('base64')}`
    );
  }
  try {
    const { status, text } = await httpGetText(
      url,
      {
        verifyTls: target.verifyTls,
        timeoutMs: target.timeoutMs,
        maxBytes: MAX_RESPONSE_BYTES,
        lookup: createSsrfSafeLookup(new URL(url).hostname)
      },
      headers
    );
    return status === HTTP_OK ? text : null;
  } catch {
    return null;
  }
}
