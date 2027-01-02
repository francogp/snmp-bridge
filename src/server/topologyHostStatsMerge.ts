/**
 * Host telemetry record merging helpers extracted from `topologyNodes.ts`.
 */
import { normalizeMac } from '../shared/mac.ts';
import { asHardwareInventory, mergeHardwareInventory } from './topologyHardwareMerge.ts';

function isMissingStatValue(key: string, val: unknown): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string' && val.trim().length === 0) return true;
  if (Array.isArray(val) && val.length === 0) return true;
  if ((key === 'temp_c' || key === 'hdd_temp_c') && typeof val === 'number' && val <= 0) {
    return true;
  }
  return false;
}

function mergeNormalizedMacs(primary: unknown, secondary: unknown): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [primary, secondary]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const norm = normalizeMac(raw);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(norm);
    }
  }
  return out.length > 0 ? out : undefined;
}

function applyHostDescriptionMerge(
  merged: Record<string, unknown>,
  primary: Record<string, unknown>,
  secondary: Record<string, unknown>
): void {
  if (primary.host_description_present === true) {
    merged.host_description_present = true;
    if ('host_description' in primary) merged.host_description = primary.host_description;
  } else if (secondary.host_description_present === true) {
    merged.host_description_present = true;
    merged.host_description = secondary.host_description;
  } else if (
    isMissingStatValue('host_description', primary.host_description) &&
    !isMissingStatValue('host_description', secondary.host_description)
  ) {
    merged.host_description = secondary.host_description;
  }
}

export function mergeHostStatsRecords(
  primary: Record<string, unknown>,
  secondary: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...primary };
  const primaryHasStorage = Array.isArray(primary.storage) && primary.storage.length > 0;
  const primaryHasStoragePct = typeof primary.storage_used_pct === 'number';

  for (const [key, secVal] of Object.entries(secondary)) {
    if (key === 'host_description_present' || key === 'host_description') continue;
    if (key === 'storage' && primaryHasStoragePct) continue;
    if (key === 'storage_used_pct' && primaryHasStorage) continue;
    if (key === 'hardware') {
      const combinedHw = mergeHardwareInventory(
        asHardwareInventory(primary.hardware),
        asHardwareInventory(secVal)
      );
      if (combinedHw) merged.hardware = combinedHw;
    } else if (key === 'macs') {
      const combinedMacs = mergeNormalizedMacs(primary.macs, secVal);
      if (combinedMacs) merged.macs = combinedMacs;
    } else if (isMissingStatValue(key, merged[key]) && !isMissingStatValue(key, secVal)) {
      merged[key] = secVal;
    }
  }
  applyHostDescriptionMerge(merged, primary, secondary);
  return merged;
}
