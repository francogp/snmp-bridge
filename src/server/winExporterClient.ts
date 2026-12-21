/**
 * Windows Prometheus exporter (windows_exporter :9182 & optional hardware exporter :9888) parser.
 */
import type { StorageVolume } from '../shared/types.ts';
import { httpGetText } from './httpClient.ts';

export const WIN_TIMEOUT_MS = 3000;
export const WIN_BACKOFF_SEC = 300;
export const MAX_RESPONSE_BYTES = 1_048_576;

const LINE_RE =
  /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/;
const LABEL_RE = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
const BYTES_PER_GIB = 1024 ** 3;
const KELVIN_OFFSET = 273.15;
const MIN_VALID_TEMP = 1;
const MAX_VALID_TEMP = 115;
const MAX_VALID_RPM = 20000;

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

function isValidTemp(val: number): boolean {
  return val >= MIN_VALID_TEMP && val <= MAX_VALID_TEMP;
}

export async function probeWindowsEndpoint(ip: string, port: number): Promise<string | null> {
  const url = `http://${ip}:${String(port)}/metrics`;
  try {
    const { status, text } = await httpGetText(
      url,
      { verifyTls: true, timeoutMs: WIN_TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES },
      { 'accept-encoding': 'gzip' }
    );
    return status === 200 ? text : null;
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
  nowTs: number = Date.now() / 1000
): ParsedWindowsMetrics {
  let idleSec = 0;
  let totalSec = 0;
  let hasCpu = false;
  let memTotal: number | null = null;
  let memAvail: number | null = null;
  let bootTs: number | null = null;
  let sysDescr: string | null = null;
  const tzHpTemps: number[] = [];
  const tzKTemps: number[] = [];
  const diskSize = new Map<string, number>();
  const diskFree = new Map<string, number>();

  for (const raw of text.split(/\r?\n/)) {
    if (!raw || raw.startsWith('#')) continue;
    const m = LINE_RE.exec(raw);
    if (!m?.[1] || !m[3]) continue;
    const name = m[1];
    const labelRaw = m[2];
    const val = Number(m[3]);
    if (!Number.isFinite(val)) continue;

    if (name === 'windows_cpu_time_seconds_total' || name === 'windows_cpu_time_total') {
      const labels = parseLabels(labelRaw);
      hasCpu = true;
      totalSec += val;
      if (labels.get('mode') === 'idle') idleSec += val;
    } else if (name === 'windows_memory_physical_total_bytes') {
      memTotal = val;
    } else if (name === 'windows_memory_available_bytes') {
      memAvail = val;
    } else if (
      name === 'windows_system_boot_time_timestamp' ||
      name === 'windows_system_boot_time_timestamp_seconds'
    ) {
      bootTs = val;
    } else if (name === 'windows_os_info') {
      const labels = parseLabels(labelRaw);
      const prod = labels.get('product');
      const ver = labels.get('version');
      if (prod && ver) sysDescr = `${prod} (${ver})`;
      else if (prod) sysDescr = prod;
    } else if (name === 'windows_thermalzone_high_precision_temperature') {
      const c = val / 10 - KELVIN_OFFSET;
      if (isValidTemp(c)) tzHpTemps.push(Math.round(c * 10) / 10);
    } else if (name === 'windows_thermalzone_temperature_kelvin') {
      const c = val - KELVIN_OFFSET;
      if (isValidTemp(c)) tzKTemps.push(Math.round(c * 10) / 10);
    } else if (
      name === 'windows_logical_disk_size_bytes' ||
      name === 'windows_logical_disk_free_bytes'
    ) {
      const labels = parseLabels(labelRaw);
      const vol = (labels.get('volume') ?? '').trim().toUpperCase();
      if (/^[A-Z]:$/.test(vol) && val >= 0) {
        if (name === 'windows_logical_disk_size_bytes') diskSize.set(vol, val);
        else diskFree.set(vol, val);
      }
    }
  }

  let memUsedPct: number | null = null;
  if (memTotal !== null && memTotal > 0 && memAvail !== null) {
    const used = Math.max(0, memTotal - memAvail);
    memUsedPct = Math.round((used / memTotal) * 1000) / 10;
  }

  let uptimeSec: number | null = null;
  if (bootTs !== null && bootTs > 0 && bootTs <= nowTs) {
    uptimeSec = Math.trunc(nowTs - bootTs);
  }

  let tempC: number | null = null;
  if (tzHpTemps.length > 0) tempC = Math.max(...tzHpTemps);
  else if (tzKTemps.length > 0) tempC = Math.max(...tzKTemps);

  const storage: StorageVolume[] = [];
  for (const vol of [...diskSize.keys()].sort()) {
    const tot = diskSize.get(vol);
    const freeRaw = diskFree.get(vol);
    if (tot === undefined || tot <= 0 || freeRaw === undefined) continue;
    const free = Math.min(tot, Math.max(0, freeRaw));
    const usedPct = Math.round(((tot - free) / tot) * 1000) / 10;
    storage.push({
      name: vol,
      total_gb: Math.round((tot / BYTES_PER_GIB) * 100) / 100,
      free_gb: Math.round((free / BYTES_PER_GIB) * 100) / 100,
      used_pct: usedPct
    });
  }
  const storageUsedPct =
    storage.length > 0 ? Math.max(...storage.map((d) => d.used_pct)) : null;

  return {
    idle_sec: hasCpu ? idleSec : null,
    total_sec: hasCpu ? totalSec : null,
    mem_used_pct: memUsedPct,
    uptime_sec: uptimeSec,
    sys_descr: sysDescr,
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
  const pct = (1 - dIdle / dTotal) * 100;
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

export interface ParsedHardwareMetrics {
  readonly temp_c: number | null;
  readonly hdd_temp_c: number | null;
  readonly fan_rpm: number | null;
}

export function parseHardwareExporterMetrics(text: string): ParsedHardwareMetrics {
  const cpuPkgTemps: number[] = [];
  const cpuCoreTemps: number[] = [];
  const otherTemps: number[] = [];
  const hddTemps: number[] = [];
  const fanRpms: number[] = [];

  for (const raw of text.split(/\r?\n/)) {
    if (!raw || raw.startsWith('#')) continue;
    const m = LINE_RE.exec(raw);
    if (!m?.[1] || !m[3]) continue;
    const nl = m[1].toLowerCase();
    const val = Number(m[3]);
    if (!Number.isFinite(val)) continue;

    if (nl.includes('temp')) {
      if (
        nl.includes('tjmax') ||
        nl.includes('warning_temp') ||
        nl.includes('critical_temp') ||
        nl.includes('temp_time')
      ) {
        continue;
      }
      if (!isValidTemp(val)) continue;
      if (nl.includes('cpu_package')) cpuPkgTemps.push(val);
      else if (nl.includes('core_max') || nl.includes('cpu_core')) cpuCoreTemps.push(val);
      else if (nl.includes('smart_temperature') || nl.includes('storage_temperature_composite')) {
        hddTemps.push(val);
      } else if (nl.includes('gpu_core')) otherTemps.push(val);
    } else if ((nl.includes('fan') && !nl.includes('control')) || nl.endsWith('_rpm')) {
      if (val > 0 && val <= MAX_VALID_RPM) {
        fanRpms.push(Math.round(val));
      }
    }
  }

  let tempC: number | null = null;
  if (cpuPkgTemps.length > 0) tempC = Math.round(Math.max(...cpuPkgTemps) * 10) / 10;
  else if (cpuCoreTemps.length > 0) tempC = Math.round(Math.max(...cpuCoreTemps) * 10) / 10;
  else if (otherTemps.length > 0) tempC = Math.round(Math.max(...otherTemps) * 10) / 10;

  return {
    temp_c: tempC,
    hdd_temp_c: hddTemps.length > 0 ? Math.round(Math.max(...hddTemps) * 10) / 10 : null,
    fan_rpm: fanRpms.length > 0 ? Math.max(...fanRpms) : null
  };
}
