/**
 * Runtime settings and thresholds resolution helpers extracted from BridgeState.
 */
import {
  DEFAULT_NODE_NAME_ORDER,
  NODE_NAME_ORDER_META_KEY,
  type NodeNameSource
} from '../shared/nodeDisplayName.ts';
import {
  applyThresholdsPatch,
  DEFAULT_THRESHOLDS,
  type RuntimeSettingKey,
  type RuntimeSettingsOverrides,
  type RuntimeSettingsValues,
  type SettingSource,
  type SettingsApiPayload,
  type SettingsUpdatePatch,
  type ThresholdsConfig
} from '../shared/thresholds.ts';
import type { Settings } from './config.ts';

export interface EffectiveRuntimeSettings {
  readonly siteName: string;
  readonly topologyUiRefresh: number;
  readonly offlineRetentionHours: number;
  readonly retentionDays: number;
  readonly dbCleanupHour: number;
}

export function resolveEffectiveRuntimeSettings(
  s: Settings,
  overrides: RuntimeSettingsOverrides
): EffectiveRuntimeSettings {
  return {
    siteName: overrides.site_name ?? s.siteName,
    topologyUiRefresh: overrides.topology_ui_refresh_seconds ?? s.topologyUiRefresh,
    offlineRetentionHours: overrides.offline_retention_hours ?? s.offlineRetentionHours,
    retentionDays: overrides.retention_days ?? s.retentionDays,
    dbCleanupHour: overrides.db_cleanup_hour ?? s.dbCleanupHour
  };
}

export function buildSettingsApiPayload(
  s: Settings,
  thresholdsConfig: ThresholdsConfig,
  overrides: RuntimeSettingsOverrides,
  nameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER
): SettingsApiPayload {
  const eff = resolveEffectiveRuntimeSettings(s, overrides);
  const defaultsRuntime: RuntimeSettingsValues = {
    site_name: s.siteName,
    topology_ui_refresh_seconds: s.topologyUiRefresh,
    offline_retention_hours: s.offlineRetentionHours,
    retention_days: s.retentionDays,
    db_cleanup_hour: s.dbCleanupHour
  };
  const runtime: RuntimeSettingsValues = {
    site_name: eff.siteName,
    topology_ui_refresh_seconds: eff.topologyUiRefresh,
    offline_retention_hours: eff.offlineRetentionHours,
    retention_days: eff.retentionDays,
    db_cleanup_hour: eff.dbCleanupHour
  };
  const runtimeSources: Record<RuntimeSettingKey, SettingSource> = {
    site_name: overrides.site_name !== undefined ? 'db' : s.runtimeSources.site_name,
    topology_ui_refresh_seconds:
      overrides.topology_ui_refresh_seconds !== undefined
        ? 'db'
        : s.runtimeSources.topology_ui_refresh_seconds,
    offline_retention_hours:
      overrides.offline_retention_hours !== undefined
        ? 'db'
        : s.runtimeSources.offline_retention_hours,
    retention_days: overrides.retention_days !== undefined ? 'db' : s.runtimeSources.retention_days,
    db_cleanup_hour:
      overrides.db_cleanup_hour !== undefined ? 'db' : s.runtimeSources.db_cleanup_hour
  };
  return {
    thresholds: thresholdsConfig,
    name_order: nameOrder,
    defaults: {
      thresholds: DEFAULT_THRESHOLDS,
      runtime: defaultsRuntime,
      name_order: DEFAULT_NODE_NAME_ORDER
    },
    runtime,
    runtime_sources: runtimeSources
  };
}

export function computeNextSettingsState(
  thresholdsConfig: ThresholdsConfig,
  overrides: RuntimeSettingsOverrides,
  patch: SettingsUpdatePatch,
  thresholdsMetaKey: string,
  runtimeMetaKey: string,
  currentNameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER
): {
  nextThresholds: ThresholdsConfig;
  nextRuntime: RuntimeSettingsOverrides;
  nextNameOrder: readonly NodeNameSource[];
  entries: Array<readonly [string, string | null]>;
} {
  const nextThresholds = patch.thresholds
    ? applyThresholdsPatch(thresholdsConfig, patch.thresholds)
    : thresholdsConfig;
  const nextRuntimeMutable: Partial<Record<RuntimeSettingKey, string | number>> = {
    ...overrides
  };
  if (patch.runtime) {
    for (const key of Object.keys(patch.runtime) as RuntimeSettingKey[]) {
      const val = patch.runtime[key];
      if (val === null) delete nextRuntimeMutable[key];
      else if (val !== undefined) nextRuntimeMutable[key] = val;
    }
  }
  const nextRuntime: RuntimeSettingsOverrides = nextRuntimeMutable as RuntimeSettingsOverrides;
  const entries: Array<readonly [string, string | null]> = [];
  if (patch.thresholds) {
    entries.push([thresholdsMetaKey, JSON.stringify(nextThresholds)]);
  }
  if (patch.runtime) {
    entries.push([
      runtimeMetaKey,
      Object.keys(nextRuntime).length > 0 ? JSON.stringify(nextRuntime) : null
    ]);
  }
  const nextNameOrder = patch.name_order ? [...patch.name_order] : currentNameOrder;
  if (patch.name_order) {
    entries.push([NODE_NAME_ORDER_META_KEY, JSON.stringify(nextNameOrder)]);
  }
  return { nextThresholds, nextRuntime, nextNameOrder, entries };
}
