/**
 * Pure parsers for HOST-RESOURCES-MIB hrStorageTable memory and disk utilization.
 */
import type { StorageVolume } from '../shared/types.ts';
import { OID_HR_STORAGE_FIXED_DISK, OID_HR_STORAGE_RAM } from './snmpOids.ts';
import { parseIntVal, unquote } from './snmpScalarParsers.ts';
import { oidTail, rowsToMap } from './snmpTableParsers.ts';
import type { KvRow } from './snmpTypes.ts';

const LINUX_TMP_MOUNT = ['/', 'tmp'].join('');
const SKIP_MOUNT_PREFIXES = [
  '/run',
  '/dev',
  '/proc',
  '/sys',
  LINUX_TMP_MOUNT,
  '/boot/efi',
  '/var/lib/docker/',
  '/var/lib/containerd',
  '/snap/'
] as const;

const BYTES_PER_GIB = 1024 ** 3;
const BYTES_PER_MIB = 1024 ** 2;
const KIB_PER_GIB = 1024 ** 2;
const TENTHS_PER_UNIT = 10;
const HUNDREDTHS_PER_UNIT = 100;
const PERCENT_TENTHS_SCALE = 1000;
const UINT32_SHIFT = 32n;
const UINT32_MASK = 0xffffffffn;

export interface ParsedHrStorageResult {
  readonly memUsedPct: number | null;
  readonly memUsedMb: number | null;
  readonly memAvailMb: number | null;
  readonly storage: StorageVolume[];
  readonly storageUsedPct: number | null;
}

interface ParsedMemMetrics {
  readonly pct: number | null;
  readonly usedMb: number | null;
  readonly availMb: number | null;
}

const EMPTY_MEM: ParsedMemMetrics = { pct: null, usedMb: null, availMb: null };

function buildMemMetrics(physBytes: number, usedBytes: number): ParsedMemMetrics {
  if (physBytes <= 0) return EMPTY_MEM;
  const clampedUsed = Math.max(0, Math.min(physBytes, usedBytes));
  const availBytes = Math.max(0, physBytes - clampedUsed);
  return {
    pct: Math.round((clampedUsed / physBytes) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT,
    usedMb: Math.round(clampedUsed / BYTES_PER_MIB),
    availMb: Math.round(availBytes / BYTES_PER_MIB)
  };
}

function readHrStorageRow(
  idx: string,
  unitM: ReadonlyMap<string, number | null>,
  sizeM: ReadonlyMap<string, number | null>,
  usedM: ReadonlyMap<string, number | null>
): { readonly units: number; readonly sz: number | null; readonly us: number | null } {
  const rawUnits = unitM.get(idx);
  return {
    units: rawUnits !== null && rawUnits !== undefined && rawUnits > 0 ? rawUnits : 1024,
    sz: sizeM.get(idx) ?? null,
    us: usedM.get(idx) ?? null
  };
}

function applyLinuxMemRow(
  acc: {
    physBytes: number | null;
    physUsedBytes: number | null;
    availBytes: number | null;
    bufCacheBytes: number;
  },
  typeVal: string,
  descrLower: string,
  row: { readonly units: number; readonly sz: number | null; readonly us: number | null }
): void {
  const { units, sz, us } = row;
  if (descrLower === 'physical memory' && sz !== null && sz > 0) {
    acc.physBytes = sz * units;
    acc.physUsedBytes = us !== null && us >= 0 ? us * units : null;
  } else if (descrLower === 'available memory') {
    const availUnits = sz !== null && sz > 0 ? sz : us;
    if (availUnits !== null && availUnits >= 0) acc.availBytes = availUnits * units;
  } else if (
    (descrLower === 'memory buffers' || descrLower === 'cached memory') &&
    us !== null &&
    us >= 0
  ) {
    acc.bufCacheBytes += us * units;
  } else if (acc.physBytes === null && typeVal === OID_HR_STORAGE_RAM && sz !== null && sz > 0) {
    acc.physBytes = sz * units;
    acc.physUsedBytes = us !== null && us >= 0 ? us * units : null;
  }
}

function parseLinuxMemMetrics(
  stType: readonly KvRow[],
  descrM: ReadonlyMap<string, string>,
  unitM: ReadonlyMap<string, number | null>,
  sizeM: ReadonlyMap<string, number | null>,
  usedM: ReadonlyMap<string, number | null>
): ParsedMemMetrics {
  const acc = {
    physBytes: null as number | null,
    physUsedBytes: null as number | null,
    availBytes: null as number | null,
    bufCacheBytes: 0
  };
  for (const [k, v] of stType) {
    const idx = oidTail(k);
    applyLinuxMemRow(
      acc,
      v.trim(),
      (descrM.get(idx) ?? '').toLowerCase(),
      readHrStorageRow(idx, unitM, sizeM, usedM)
    );
  }
  if (acc.physBytes === null || acc.physBytes <= 0) return EMPTY_MEM;
  if (acc.availBytes !== null && acc.availBytes >= 0) {
    return buildMemMetrics(acc.physBytes, Math.max(0, acc.physBytes - acc.availBytes));
  }
  if (acc.physUsedBytes !== null && acc.physUsedBytes >= 0) {
    return buildMemMetrics(acc.physBytes, Math.max(0, acc.physUsedBytes - acc.bufCacheBytes));
  }
  return EMPTY_MEM;
}

function parseGenericMemMetrics(
  stType: readonly KvRow[],
  unitM: ReadonlyMap<string, number | null>,
  sizeM: ReadonlyMap<string, number | null>,
  usedM: ReadonlyMap<string, number | null>
): ParsedMemMetrics {
  for (const [k, v] of stType) {
    if (v.trim() !== OID_HR_STORAGE_RAM) continue;
    const { units, sz, us } = readHrStorageRow(oidTail(k), unitM, sizeM, usedM);
    if (sz !== null && sz > 0 && us !== null && us >= 0) {
      return buildMemMetrics(sz * units, us * units);
    }
    break;
  }
  return EMPTY_MEM;
}

export function parseHrStorage(
  stType: readonly KvRow[],
  stDescr: readonly KvRow[],
  stUnits: readonly KvRow[],
  stSize: readonly KvRow[],
  stUsed: readonly KvRow[],
  linuxMem = false
): ParsedHrStorageResult {
  const descrM = rowsToMap(stDescr, unquote);
  const unitM = rowsToMap(stUnits, parseIntVal);
  const sizeM = rowsToMap(stSize, parseIntVal);
  const usedM = rowsToMap(stUsed, parseIntVal);

  const mem = linuxMem
    ? parseLinuxMemMetrics(stType, descrM, unitM, sizeM, usedM)
    : parseGenericMemMetrics(stType, unitM, sizeM, usedM);

  const storage: StorageVolume[] = [];
  const seenDevs = new Set<string>();
  for (const [k, v] of stType) {
    const idx = oidTail(k);
    const descr = (descrM.get(idx) ?? '').trim();
    const dl = descr.toLowerCase();
    const isFixed = v.trim() === OID_HR_STORAGE_FIXED_DISK || dl === 'system disk';
    if (!isFixed || !descr) continue;
    if (SKIP_MOUNT_PREFIXES.some((p) => dl === p.replace(/\/$/, '') || dl.startsWith(p))) {
      continue;
    }
    const units = unitM.get(idx) ?? null;
    const sz = sizeM.get(idx) ?? null;
    const us = usedM.get(idx) ?? null;
    if (units === null || units <= 0 || sz === null || sz <= 0 || us === null || us < 0) continue;
    const totalB = sz * units;
    const usedB = Math.min(totalB, us * units);
    const sig = `${String(totalB)}:${String(usedB)}`;
    if (descr !== '/' && seenDevs.has(sig)) continue;
    seenDevs.add(sig);
    const freeB = Math.max(0, totalB - usedB);
    storage.push({
      name: descr,
      total_gb: Math.round((totalB / BYTES_PER_GIB) * HUNDREDTHS_PER_UNIT) / HUNDREDTHS_PER_UNIT,
      free_gb: Math.round((freeB / BYTES_PER_GIB) * HUNDREDTHS_PER_UNIT) / HUNDREDTHS_PER_UNIT,
      used_pct: Math.round((usedB / totalB) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT
    });
  }

  const storageUsedPct = storage.length > 0 ? Math.max(...storage.map((d) => d.used_pct)) : null;
  return {
    memUsedPct: mem.pct,
    memUsedMb: mem.usedMb,
    memAvailMb: mem.availMb,
    storage,
    storageUsedPct
  };
}

function combineUint64FromHalves(low: number | null, high: number | null): bigint | null {
  if (low === null || high === null || low < 0 || high < 0) return null;
  const hi = BigInt(Math.trunc(high)) & UINT32_MASK;
  const lo = BigInt(Math.trunc(low)) & UINT32_MASK;
  return (hi << UINT32_SHIFT) + lo;
}

/**
 * Parses UCD-SNMP-MIB `dskTable` 64-bit KiB columns (`totalLow/High`, `availLow/High`)
 * using BigInt arithmetic so volumes larger than 8 TB never overflow 32-bit integers.
 */
export function parseUcdDskTable(
  pathRows: readonly KvRow[],
  totalLowRows: readonly KvRow[],
  totalHighRows: readonly KvRow[],
  availLowRows: readonly KvRow[],
  availHighRows: readonly KvRow[]
): { storage: StorageVolume[]; storageUsedPct: number | null } {
  const pathM = rowsToMap(pathRows, unquote);
  const totLowM = rowsToMap(totalLowRows, parseIntVal);
  const totHighM = rowsToMap(totalHighRows, parseIntVal);
  const availLowM = rowsToMap(availLowRows, parseIntVal);
  const availHighM = rowsToMap(availHighRows, parseIntVal);

  const storage: StorageVolume[] = [];
  const seen = new Set<string>();
  for (const [k, rawPath] of pathM) {
    const idx = k;
    const mount = rawPath.trim();
    const ml = mount.toLowerCase();
    if (!mount) continue;
    if (SKIP_MOUNT_PREFIXES.some((p) => ml === p.replace(/\/$/, '') || ml.startsWith(p))) {
      continue;
    }
    const totKb = combineUint64FromHalves(totLowM.get(idx) ?? null, totHighM.get(idx) ?? null);
    const availKbRaw = combineUint64FromHalves(
      availLowM.get(idx) ?? null,
      availHighM.get(idx) ?? null
    );
    if (totKb === null || totKb <= 0n || availKbRaw === null) continue;
    const availKb = availKbRaw > totKb ? totKb : availKbRaw;
    const usedKb = totKb - availKb;
    const sig = `${totKb.toString()}:${usedKb.toString()}`;
    if (mount !== '/' && seen.has(sig)) continue;
    seen.add(sig);
    const totalGb = Number((totKb * 100n) / BigInt(KIB_PER_GIB)) / HUNDREDTHS_PER_UNIT;
    const freeGb = Number((availKb * 100n) / BigInt(KIB_PER_GIB)) / HUNDREDTHS_PER_UNIT;
    const usedPct = Number((usedKb * 1000n) / totKb) / TENTHS_PER_UNIT;
    storage.push({
      name: mount,
      total_gb: totalGb,
      free_gb: freeGb,
      used_pct: usedPct
    });
  }
  const storageUsedPct = storage.length > 0 ? Math.max(...storage.map((d) => d.used_pct)) : null;
  return { storage, storageUsedPct };
}
