/**
 * Canonical device icon kind domain shared across server persistence and UI rendering.
 * Intentionally separate from `node_overrides.node_kind`, which governs port/hub classification.
 */

export const DEVICE_KINDS = [
  'router',
  'switch',
  'server',
  'nas',
  'vm',
  'pc',
  'laptop',
  'phone',
  'voip',
  'tablet',
  'tv',
  'ac',
  'light',
  'plug',
  'speaker',
  'gamepad',
  'iot',
  'ups',
  'printer',
  'camera',
  'nvr',
  'ap',
  'hub',
  'wan',
  'generic'
] as const;

export type DeviceKind = (typeof DEVICE_KINDS)[number];

const DEVICE_KIND_SET: ReadonlySet<string> = new Set<string>(DEVICE_KINDS);

export function isDeviceKind(value: unknown): value is DeviceKind {
  return typeof value === 'string' && DEVICE_KIND_SET.has(value);
}

export const DEVICE_KIND_LABELS_ES: Readonly<Record<DeviceKind, string>> = {
  router: 'Router',
  switch: 'Switch',
  server: 'Servidor',
  nas: 'NAS / Almacenamiento',
  vm: 'Máquina virtual',
  pc: 'PC de escritorio',
  laptop: 'Notebook',
  phone: 'Móvil / Celular',
  voip: 'Teléfono / VoIP',
  tablet: 'Tablet / iPad',
  tv: 'Smart TV / Streaming',
  ac: 'Aire acondicionado / Clima',
  light: 'Luz / Lámpara inteligente',
  plug: 'Enchufe / Relé inteligente',
  speaker: 'Parlante / Asistente',
  gamepad: 'Consola / Gamepad',
  iot: 'Dispositivo IoT / Sensor',
  ups: 'UPS / Batería',
  printer: 'Impresora',
  camera: 'Cámara',
  nvr: 'NVR / Grabador',
  ap: 'Punto de acceso Wi-Fi',
  hub: 'Hub / Multi-MAC',
  wan: 'Enlace WAN / ISP',
  generic: 'Genérico'
};
