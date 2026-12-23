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
const TENTHS_PER_UNIT = 10;
const HUNDREDTHS_PER_UNIT = 100;
const PERCENT_TENTHS_SCALE = 1000;

function parseLinuxMemPct(
  stType: readonly KvRow[],
  descrM: ReadonlyMap<string, string>,
  sizeM: ReadonlyMap<string, number | null>,
  usedM: ReadonlyMap<string, number | null>
): number | null {
  let physSize: number | null = null;
  let physUsed: number | null = null;
  let availVal: number | null = null;
  let bufCache = 0;
  for (const [k, v] of stType) {
    const idx = oidTail(k);
    const dl = (descrM.get(idx) ?? '').toLowerCase();
    const sz = sizeM.get(idx) ?? null;
    const us = usedM.get(idx) ?? null;
    if (dl === 'physical memory' && sz !== null && sz > 0) {
      physSize = sz;
      physUsed = us;
    } else if (dl === 'available memory') {
      availVal = sz !== null && sz > 0 ? sz : us;
    } else if ((dl === 'memory buffers' || dl === 'cached memory') && us !== null && us >= 0) {
      bufCache += us;
    } else if (physSize === null && v.trim() === OID_HR_STORAGE_RAM && sz !== null && sz > 0) {
      physSize = sz;
      physUsed = us;
    }
  }
  if (physSize === null || physSize <= 0) return null;
  if (availVal !== null && availVal >= 0) {
    return (
      Math.round((Math.max(0, physSize - availVal) / physSize) * PERCENT_TENTHS_SCALE) /
      TENTHS_PER_UNIT
    );
  }
  if (physUsed !== null && physUsed >= 0) {
    return (
      Math.round((Math.max(0, physUsed - bufCache) / physSize) * PERCENT_TENTHS_SCALE) /
      TENTHS_PER_UNIT
    );
  }
  return null;
}

function parseGenericMemPct(
  stType: readonly KvRow[],
  sizeM: ReadonlyMap<string, number | null>,
  usedM: ReadonlyMap<string, number | null>
): number | null {
  for (const [k, v] of stType) {
    if (v.trim() !== OID_HR_STORAGE_RAM) continue;
    const idx = oidTail(k);
    const sz = sizeM.get(idx) ?? null;
    const us = usedM.get(idx) ?? null;
    if (sz !== null && sz > 0 && us !== null && us >= 0) {
      return Math.round((us / sz) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT;
    }
    break;
  }
  return null;
}

export function parseHrStorage(
  stType: readonly KvRow[],
  stDescr: readonly KvRow[],
  stUnits: readonly KvRow[],
  stSize: readonly KvRow[],
  stUsed: readonly KvRow[],
  linuxMem = false
): { memUsedPct: number | null; storage: StorageVolume[]; storageUsedPct: number | null } {
  const descrM = rowsToMap(stDescr, unquote);
  const unitM = rowsToMap(stUnits, parseIntVal);
  const sizeM = rowsToMap(stSize, parseIntVal);
  const usedM = rowsToMap(stUsed, parseIntVal);

  const memUsedPct = linuxMem
    ? parseLinuxMemPct(stType, descrM, sizeM, usedM)
    : parseGenericMemPct(stType, sizeM, usedM);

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
  return { memUsedPct, storage, storageUsedPct };
}
