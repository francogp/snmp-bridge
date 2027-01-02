/**
 * Host telemetry extraction helpers extracted from `topologyNodeUtils.ts`.
 */
import { numOrNull } from '../shared/format.ts';
import type { TopologyNode } from '../shared/types.ts';
import { asHardwareInventory } from './topologyHardwareMerge.ts';

export interface HostTelemetryFields {
  readonly cpu_pct: number | null;
  readonly mem_used_pct: number | null;
  readonly memory_used_mb: number | null;
  readonly memory_avail_mb: number | null;
  readonly temp_c: number | null;
  readonly hdd_temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly uptime_sec: number | null;
  readonly storage: TopologyNode['storage'];
  readonly storage_used_pct: number | null;
  readonly sys_descr?: string;
  readonly sys_contact?: string;
  readonly host_description?: string | null;
  readonly host_description_present?: boolean;
  readonly load_avg?: TopologyNode['load_avg'];
  readonly model?: string;
  readonly firmware_version?: string;
  readonly serial_number?: string;
  readonly hardware?: TopologyNode['hardware'];
}

function trimmedStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function extractHostIdentityStrings(stats: Record<string, unknown>): Partial<HostTelemetryFields> {
  const sysDescr = trimmedStr(stats.sys_descr);
  const sysContact = trimmedStr(stats.sys_contact);
  const serialNumber = trimmedStr(stats.serial_number);
  const model = trimmedStr(stats.model);
  const firmwareVersion = trimmedStr(stats.firmware_version);
  const loadAvg = trimmedStr(stats.load_avg);
  const present = stats.host_description_present === true;
  const desc =
    typeof stats.host_description === 'string'
      ? stats.host_description.trim()
      : present
        ? ''
        : undefined;
  return {
    ...(sysDescr ? { sys_descr: sysDescr } : {}),
    ...(sysContact ? { sys_contact: sysContact } : {}),
    ...(present ? { host_description_present: true } : {}),
    ...(desc !== undefined ? { host_description: desc } : {}),
    ...(loadAvg ? { load_avg: loadAvg } : {}),
    ...(model ? { model } : {}),
    ...(firmwareVersion ? { firmware_version: firmwareVersion } : {}),
    ...(serialNumber ? { serial_number: serialNumber } : {})
  };
}

export function extractHostTelemetry(stats: Record<string, unknown>): HostTelemetryFields {
  const hasStats = Object.keys(stats).length > 0;
  const rawTemp = numOrNull(stats.temp_c);
  const rawHddTemp = numOrNull(stats.hdd_temp_c);
  const hardware = asHardwareInventory(stats.hardware);
  return {
    cpu_pct: hasStats ? numOrNull(stats.cpu_pct) : null,
    mem_used_pct: hasStats ? numOrNull(stats.mem_used_pct) : null,
    memory_used_mb: hasStats ? numOrNull(stats.memory_used_mb) : null,
    memory_avail_mb: hasStats ? numOrNull(stats.memory_avail_mb) : null,
    temp_c: rawTemp !== null && rawTemp > 0 ? rawTemp : null,
    hdd_temp_c: rawHddTemp !== null && rawHddTemp > 0 ? rawHddTemp : null,
    fan_rpm: hasStats ? numOrNull(stats.fan_rpm) : null,
    uptime_sec: hasStats ? numOrNull(stats.uptime_sec) : null,
    storage: Array.isArray(stats.storage) ? (stats.storage as TopologyNode['storage']) : undefined,
    storage_used_pct: hasStats ? numOrNull(stats.storage_used_pct) : null,
    ...extractHostIdentityStrings(stats),
    ...(hardware ? { hardware } : {})
  };
}
