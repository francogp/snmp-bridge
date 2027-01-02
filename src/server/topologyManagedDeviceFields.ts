/**
 * Shared common metric/identity projection for router and switch topology nodes.
 */
import type { TopologyNode } from '../shared/types.ts';

export function extractManagedDeviceCommonFields(m: Record<string, unknown> | null | undefined): {
  readonly model?: string;
  readonly firmware_version?: string;
  readonly sys_contact?: string;
  readonly host_description_present?: boolean;
  readonly host_description?: string | null;
  readonly cpu_pct: number | null;
  readonly mem_used_pct: number | null;
  readonly memory_used_mb: number | null;
  readonly memory_avail_mb: number | null;
  readonly temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly uptime_sec: number | null;
  readonly storage_used_pct: number | null;
  readonly storage: TopologyNode['storage'];
} {
  return {
    ...(typeof m?.model === 'string' && m.model ? { model: m.model } : {}),
    ...(typeof m?.firmware_version === 'string' && m.firmware_version
      ? { firmware_version: m.firmware_version }
      : {}),
    ...(typeof m?.sys_contact === 'string' && m.sys_contact ? { sys_contact: m.sys_contact } : {}),
    ...(m?.host_description_present ? { host_description_present: true } : {}),
    ...(m?.host_description !== undefined
      ? { host_description: m.host_description as string | null }
      : {}),
    cpu_pct: (m?.cpu_pct as number | null | undefined) ?? null,
    mem_used_pct: (m?.mem_used_pct as number | null | undefined) ?? null,
    memory_used_mb: (m?.memory_used_mb as number | null | undefined) ?? null,
    memory_avail_mb: (m?.memory_avail_mb as number | null | undefined) ?? null,
    temp_c: (m?.temp_c as number | null | undefined) ?? null,
    fan_rpm: (m?.fan_rpm as number | null | undefined) ?? null,
    uptime_sec: (m?.uptime_sec as number | null | undefined) ?? null,
    storage_used_pct: (m?.storage_used_pct as number | null | undefined) ?? null,
    storage: m?.storage as TopologyNode['storage']
  };
}
