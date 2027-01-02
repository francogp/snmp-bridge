/**
 * Hardware inventory merge and coercion helpers extracted from `topologyNodeUtils.ts`.
 */
import type { HostHardwareInventory } from '../shared/types.ts';

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function hasBoardData(
  board: HostHardwareInventory['board'] | undefined
): board is NonNullable<HostHardwareInventory['board']> {
  if (!board || typeof board !== 'object') return false;
  return Object.values(board).some((v) => isNonEmptyString(v));
}

function mergeBoardInfo(
  primary: HostHardwareInventory['board'] | undefined,
  secondary: HostHardwareInventory['board'] | undefined
): HostHardwareInventory['board'] | undefined {
  const hasPrimary = hasBoardData(primary);
  const hasSecondary = hasBoardData(secondary);
  if (!hasPrimary && !hasSecondary) return undefined;
  if (hasPrimary && !hasSecondary) return primary;
  if (!hasPrimary && hasSecondary) return secondary;
  return {
    manufacturer: isNonEmptyString(primary?.manufacturer)
      ? primary.manufacturer
      : (secondary?.manufacturer ?? null),
    product: isNonEmptyString(primary?.product) ? primary.product : (secondary?.product ?? null),
    serial: isNonEmptyString(primary?.serial) ? primary.serial : (secondary?.serial ?? null),
    bios_vendor: isNonEmptyString(primary?.bios_vendor)
      ? primary.bios_vendor
      : (secondary?.bios_vendor ?? null),
    bios_version: isNonEmptyString(primary?.bios_version)
      ? primary.bios_version
      : (secondary?.bios_version ?? null),
    bios_date: isNonEmptyString(primary?.bios_date)
      ? primary.bios_date
      : (secondary?.bios_date ?? null)
  };
}

function pickNonEmptyArray<T>(
  primary: readonly T[] | undefined,
  secondary: readonly T[] | undefined
): readonly T[] | undefined {
  if (Array.isArray(primary) && primary.length > 0) return primary;
  if (Array.isArray(secondary) && secondary.length > 0) return secondary;
  return undefined;
}

export function mergeHardwareInventory(
  primary: HostHardwareInventory | null | undefined,
  secondary: HostHardwareInventory | null | undefined
): HostHardwareInventory | undefined {
  if (!primary && !secondary) return undefined;
  const cpu = pickNonEmptyArray(primary?.cpu, secondary?.cpu);
  const board = mergeBoardInfo(primary?.board, secondary?.board);
  const ramModules = pickNonEmptyArray(primary?.ram_modules, secondary?.ram_modules);
  const gpus = pickNonEmptyArray(primary?.gpus, secondary?.gpus);
  const disks = pickNonEmptyArray(primary?.disks, secondary?.disks);
  if (!cpu && !board && !ramModules && !gpus && !disks) return undefined;
  return {
    ...(cpu ? { cpu } : {}),
    ...(board ? { board } : {}),
    ...(ramModules ? { ram_modules: ramModules } : {}),
    ...(gpus ? { gpus } : {}),
    ...(disks ? { disks } : {})
  };
}

export function asHardwareInventory(raw: unknown): HostHardwareInventory | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj: object = raw;
  return 'cpu' in obj || 'board' in obj || 'ram_modules' in obj || 'gpus' in obj || 'disks' in obj
    ? (obj as HostHardwareInventory)
    : undefined;
}
