/**
 * Dynamic Single Source of Truth alarm registry driving UI filters, Telegram toggles,
 * bulk subscriptions, and server notification validation with zero hardcoded lists.
 */
import { type AlertIconKey, resolveDeviceKind } from './deviceKindResolver.ts';
import type { DeviceKind } from './deviceKinds.ts';
import { isLabelDriftEligibleType } from './labelDrift.ts';
import { METRIC_APPLICABILITY_BY_KIND } from './thresholds.ts';
import type { TopologyNode } from './types.ts';

export type AlertLevel = 'crit' | 'warn';
export type TelegramScope = 'node' | 'connectivity' | 'global';

export interface AlertCategoryDescriptor {
  readonly id:
    | 'intruder'
    | 'ip_conflict'
    | 'offline'
    | 'temp'
    | 'hdd_temp'
    | 'disk'
    | 'hdd_health'
    | 'cpu'
    | 'mem'
    | 'fan'
    | 'camera'
    | 'wifi'
    | 'printer_supply'
    | 'printer_fault'
    | 'link_quality'
    | 'label_drift'
    | 'protocol_missing';
  readonly icon: AlertIconKey;
  readonly label: string;
  readonly telegramLabel: string;
  readonly telegramScope: TelegramScope;
  readonly telegramMinLevel: AlertLevel;
  readonly defaultMode?: TelegramAlertSettingMode;
  readonly appliesToNode: (node: TopologyNode, kind: DeviceKind) => boolean;
}

export function hasValidRssi(rssi: number | null | undefined): rssi is number {
  return rssi !== null && rssi !== undefined && rssi !== 0;
}

function hasMetric(
  kind: DeviceKind,
  key: 'cpu' | 'mem' | 'temp' | 'hdd_temp' | 'disk' | 'fan' | 'wifi_rssi'
): boolean {
  return METRIC_APPLICABILITY_BY_KIND[kind].includes(key);
}

export const ALERT_CATEGORY_REGISTRY = [
  {
    id: 'intruder',
    icon: 'intruder',
    label: 'Intruso',
    telegramLabel: 'Nuevo intruso',
    telegramScope: 'global',
    telegramMinLevel: 'crit',
    appliesToNode: () => false
  },
  {
    id: 'ip_conflict',
    icon: 'ipConflict',
    label: 'Conflicto IP',
    telegramLabel: 'Conflicto de IP',
    telegramScope: 'global',
    telegramMinLevel: 'crit',
    appliesToNode: () => false
  },
  {
    id: 'offline',
    icon: 'offline',
    label: 'Desconectado',
    telegramLabel: 'Conexión',
    telegramScope: 'connectivity',
    telegramMinLevel: 'crit',
    appliesToNode: (node) => node.type !== 'hub'
  },
  {
    id: 'temp',
    icon: 'temp',
    label: 'Calor',
    telegramLabel: 'Temp. CPU / sistema',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (_node, kind) => hasMetric(kind, 'temp')
  },
  {
    id: 'hdd_temp',
    icon: 'hddTemp',
    label: 'Temp. HDD',
    telegramLabel: 'Temp. HDD',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (_node, kind) => hasMetric(kind, 'hdd_temp')
  },
  {
    id: 'disk',
    icon: 'disk',
    label: 'Disco',
    telegramLabel: 'Espacio en disco',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (node, kind) =>
      hasMetric(kind, 'disk') ||
      (node.storage_used_pct !== null && node.storage_used_pct !== undefined) ||
      (node.storage?.length ?? 0) > 0
  },
  {
    id: 'hdd_health',
    icon: 'hddHealth',
    label: 'Salud HDD',
    telegramLabel: 'Salud HDD / SMART',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (node, kind) => hasMetric(kind, 'hdd_temp') || node.type === 'nvr'
  },
  {
    id: 'cpu',
    icon: 'cpu',
    label: 'CPU',
    telegramLabel: 'CPU crítica',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (_node, kind) => hasMetric(kind, 'cpu')
  },
  {
    id: 'mem',
    icon: 'mem',
    label: 'RAM',
    telegramLabel: 'RAM crítica',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (_node, kind) => hasMetric(kind, 'mem')
  },
  {
    id: 'fan',
    icon: 'fan',
    label: 'Ventilador',
    telegramLabel: 'Ventilador crítico',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (_node, kind) => hasMetric(kind, 'fan')
  },
  {
    id: 'camera',
    icon: 'camera',
    label: 'Cámaras',
    telegramLabel: 'Cámara caída (NVR)',
    telegramScope: 'node',
    telegramMinLevel: 'warn',
    appliesToNode: (node) => node.type === 'nvr'
  },
  {
    id: 'wifi',
    icon: 'wifi',
    label: 'Wi-Fi',
    telegramLabel: 'Señal Wi-Fi crítica',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    appliesToNode: (node, kind) =>
      node.type === 'wifi_client' ||
      (node.type === 'ap' && hasValidRssi(node.rssi)) ||
      (node.type === 'host' &&
        ((node.rssi !== null && node.rssi !== undefined) || hasMetric(kind, 'wifi_rssi')))
  },
  {
    id: 'printer_supply',
    icon: 'printerSupply',
    label: 'Consumibles',
    telegramLabel: 'Consumibles impresora',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    defaultMode: 'alert',
    appliesToNode: (node, kind) =>
      kind === 'printer' || ('printer' in node && Boolean(node.printer))
  },
  {
    id: 'printer_fault',
    icon: 'printerFault',
    label: 'Atasco / error',
    telegramLabel: 'Atasco / error impresora',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    defaultMode: 'alert',
    appliesToNode: (node, kind) =>
      kind === 'printer' || ('printer' in node && Boolean(node.printer))
  },
  {
    id: 'link_quality',
    icon: 'linkQuality',
    label: 'Calidad de enlace',
    telegramLabel: 'Calidad de enlace',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    defaultMode: 'alert_and_recovery',
    appliesToNode: (_node, kind) => kind === 'router' || kind === 'switch' || kind === 'firewall'
  },
  {
    id: 'label_drift',
    icon: 'labelDrift',
    label: 'Desincronizado',
    telegramLabel: 'Etiqueta puerto',
    telegramScope: 'node',
    telegramMinLevel: 'warn',
    defaultMode: 'off',
    appliesToNode: (node) => isLabelDriftEligibleType(node.type)
  },
  {
    id: 'protocol_missing',
    icon: 'warn',
    label: 'Protocolo',
    telegramLabel: 'Protocolo sin respuesta',
    telegramScope: 'node',
    telegramMinLevel: 'crit',
    defaultMode: 'off',
    appliesToNode: (node) => Boolean(node.device_profile_id)
  }
] as const satisfies readonly AlertCategoryDescriptor[];

export type AlertCategory = (typeof ALERT_CATEGORY_REGISTRY)[number]['id'];

export interface AlertCategoryMeta {
  readonly icon: AlertIconKey;
  readonly label: string;
}

export const ALERT_CATEGORY_META: ReadonlyMap<AlertCategory, AlertCategoryMeta> = new Map<
  AlertCategory,
  AlertCategoryMeta
>(ALERT_CATEGORY_REGISTRY.map((entry) => [entry.id, { icon: entry.icon, label: entry.label }]));

const TELEGRAM_CONNECTIVITY_EVENTS = [
  {
    key: 'disconnect',
    label: 'Conexión',
    icon: 'offline' as AlertIconKey,
    appliesToNode: (node: TopologyNode) => node.type !== 'hub'
  }
] as const;

export type TelegramAlertMode = 'alert' | 'alert_and_recovery' | 'recovery_only';
export type TelegramAlertSettingMode = 'off' | TelegramAlertMode;

export function isTelegramAlertMode(raw: unknown): raw is TelegramAlertMode {
  return raw === 'alert' || raw === 'alert_and_recovery' || raw === 'recovery_only';
}

export function isTelegramAlertSettingMode(raw: unknown): raw is TelegramAlertSettingMode {
  return raw === 'off' || isTelegramAlertMode(raw);
}

export function isRecoveryOnlyAllowed(key: TelegramNodeAlertKey): boolean {
  return key === 'disconnect';
}

export function getAllowedTelegramModes(
  key: TelegramNodeAlertKey
): readonly TelegramAlertSettingMode[] {
  return isRecoveryOnlyAllowed(key)
    ? ['off', 'alert', 'alert_and_recovery', 'recovery_only']
    : ['off', 'alert', 'alert_and_recovery'];
}

export function formatTelegramAlertModeLabel(
  key: TelegramNodeAlertKey,
  mode: TelegramAlertSettingMode
): string {
  if (key === 'disconnect') {
    if (mode === 'off') return 'Apagado';
    if (mode === 'alert') return 'Al desconectarse';
    if (mode === 'alert_and_recovery') return 'Al desconectarse y reconectarse';
    return 'Solo al conectarse';
  }
  if (mode === 'off') return 'Apagado';
  if (mode === 'alert') return 'Solo alerta';
  return 'Alerta y recuperación';
}

export interface TelegramNodeAlertDescriptor {
  readonly key: TelegramNodeAlertKey;
  readonly label: string;
  readonly icon: AlertIconKey;
  readonly isConnectivity: boolean;
  readonly minLevel: AlertLevel;
  readonly defaultMode: TelegramAlertSettingMode;
  readonly appliesToNode: (node: TopologyNode, kind: DeviceKind) => boolean;
}

type NodeScopedAlertCategory = Extract<
  (typeof ALERT_CATEGORY_REGISTRY)[number],
  { readonly telegramScope: 'node' }
>['id'];

export type TelegramNodeAlertKey =
  | (typeof TELEGRAM_CONNECTIVITY_EVENTS)[number]['key']
  | NodeScopedAlertCategory;

export const TELEGRAM_NODE_ALERT_REGISTRY: readonly TelegramNodeAlertDescriptor[] = [
  ...TELEGRAM_CONNECTIVITY_EVENTS.map((ev) => ({
    key: ev.key as TelegramNodeAlertKey,
    label: ev.label,
    icon: ev.icon,
    isConnectivity: true,
    minLevel: 'crit' as AlertLevel,
    defaultMode: 'off' as TelegramAlertSettingMode,
    appliesToNode: (node: TopologyNode) => ev.appliesToNode(node)
  })),
  ...ALERT_CATEGORY_REGISTRY.filter((c) => c.telegramScope === 'node').map((c) => ({
    key: c.id as TelegramNodeAlertKey,
    label: c.telegramLabel,
    icon: c.icon,
    isConnectivity: false,
    minLevel: c.telegramMinLevel,
    defaultMode: ('defaultMode' in c && c.defaultMode
      ? c.defaultMode
      : 'off') as TelegramAlertSettingMode,
    appliesToNode: c.appliesToNode
  }))
];

export const DEFAULT_ON_TELEGRAM_ALERT_KEYS: readonly TelegramNodeAlertKey[] =
  TELEGRAM_NODE_ALERT_REGISTRY.filter((d) => d.defaultMode !== 'off').map((d) => d.key);

export function resolveEffectiveAlertMode(
  stored: TelegramAlertSettingMode | undefined,
  desc: Pick<TelegramNodeAlertDescriptor, 'defaultMode'>
): TelegramAlertSettingMode {
  return stored ?? desc.defaultMode;
}

export function resolveEffectiveNodeAlertModes(
  node: TopologyNode,
  stored: Readonly<Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>>> | undefined
): Map<TelegramNodeAlertKey, TelegramAlertMode> {
  const out = new Map<TelegramNodeAlertKey, TelegramAlertMode>();
  if (node.type === 'hub') return out;
  const kind = resolveDeviceKind(node);
  for (const desc of TELEGRAM_NODE_ALERT_REGISTRY) {
    const storedMode = stored?.[desc.key];
    if (storedMode === undefined && !desc.appliesToNode(node, kind)) continue;
    const effective = resolveEffectiveAlertMode(storedMode, desc);
    if (effective !== 'off') out.set(desc.key, effective);
  }
  return out;
}

const TELEGRAM_NODE_ALERT_KEY_SET: ReadonlySet<string> = new Set<string>(
  TELEGRAM_NODE_ALERT_REGISTRY.map((d) => d.key)
);

export const TELEGRAM_NODE_ALERT_BY_KEY: ReadonlyMap<
  TelegramNodeAlertKey,
  TelegramNodeAlertDescriptor
> = new Map(TELEGRAM_NODE_ALERT_REGISTRY.map((d) => [d.key, d]));

export function isTelegramNodeAlertKey(raw: unknown): raw is TelegramNodeAlertKey {
  return typeof raw === 'string' && TELEGRAM_NODE_ALERT_KEY_SET.has(raw);
}

export const TELEGRAM_GLOBAL_EVENT_REGISTRY = [
  {
    key: 'new_intruder',
    label: 'Nuevo intruso detectado',
    description: 'Avisa cuando aparece un equipo no guardado bajo un router con detección activa.',
    icon: 'intruder' as AlertIconKey
  },
  {
    key: 'ip_conflict',
    label: 'Conflicto de IP',
    description: 'Avisa cuando dos dispositivos usan la misma dirección IP en la red.',
    icon: 'ipConflict' as AlertIconKey
  },
  {
    key: 'topology_move',
    label: 'Cambio de puerto físico',
    description:
      'Avisa cuando un equipo cableado cambia de puerto en un switch o router. Ignora cambios automáticos de AP Wi-Fi.',
    icon: 'pin' as AlertIconKey
  },
  {
    key: 'security_anomaly',
    label: 'Anomalía de seguridad',
    description:
      'Avisa ante suplantación de identidad en equipos gestionados (MAC / engineID) o MAC spoofing en puertos de acceso.',
    icon: 'shield' as AlertIconKey
  }
] as const;

export type TelegramGlobalEventKey = (typeof TELEGRAM_GLOBAL_EVENT_REGISTRY)[number]['key'];

const TELEGRAM_GLOBAL_EVENT_KEY_SET: ReadonlySet<string> = new Set<string>(
  TELEGRAM_GLOBAL_EVENT_REGISTRY.map((d) => d.key)
);

export function isTelegramGlobalEventKey(raw: unknown): raw is TelegramGlobalEventKey {
  return typeof raw === 'string' && TELEGRAM_GLOBAL_EVENT_KEY_SET.has(raw);
}

export function getApplicableTelegramAlerts(
  node: TopologyNode,
  existingKeys?: ReadonlyArray<TelegramNodeAlertKey>
): TelegramNodeAlertDescriptor[] {
  if (node.type === 'hub') return [];
  const kind = resolveDeviceKind(node);
  const existingSet = existingKeys ? new Set<TelegramNodeAlertKey>(existingKeys) : null;
  return TELEGRAM_NODE_ALERT_REGISTRY.filter(
    (d) => d.appliesToNode(node, kind) || (existingSet !== null && existingSet.has(d.key))
  );
}
