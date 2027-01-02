/**
 * Shared domain types, validation helpers, and default seed catalog for
 * Device Profile Templates (`device_profiles`, Layer 2 of the 3-layer NMS model).
 *
 * Layer 1: Protocol templates (`credential_vault`, `binding_level = 'template'`)
 * Layer 2: Device profiles (`device_profiles`, 100% non-secret)
 * Layer 3: Per-node overrides (`credential_vault`, `binding_level = 'node'`)
 */
import { type DeviceKind, isDeviceKind } from './deviceKinds.ts';
import { type NodeDeviceProtocol, isNodeDeviceProtocol } from './vault.ts';

export const DEVICE_PROFILE_NAME_MAX_LEN = 80;

export interface DeviceProfile {
  readonly id: string;
  readonly name: string;
  readonly icon_kind: DeviceKind | null;
  readonly protocols: readonly NodeDeviceProtocol[];
  readonly updated_at: number;
  readonly updated_by: string;
}

export interface DeviceProfileSummary extends DeviceProfile {
  readonly node_count: number;
}

export interface CreateDeviceProfileInput {
  readonly name: string;
  readonly icon_kind: DeviceKind | null;
  readonly protocols: readonly NodeDeviceProtocol[];
}

export interface UpdateDeviceProfileInput {
  readonly name?: string;
  readonly icon_kind?: DeviceKind | null;
  readonly protocols?: readonly NodeDeviceProtocol[];
}

export interface DeviceProfilesListResponse {
  readonly profiles: readonly DeviceProfileSummary[];
}

export interface DeviceProfileMutationResponse {
  readonly ok: boolean;
  readonly profile: DeviceProfileSummary;
}

export interface DeviceProfileDeleteResponse {
  readonly ok: boolean;
  readonly unassigned_nodes: number;
}

export interface AssignNodeProfileResponse {
  readonly ok: boolean;
  readonly node_id: string;
  readonly device_profile_id: string | null;
  readonly device_profile_icon_kind: DeviceKind | null;
  readonly device_profile_protocols: readonly NodeDeviceProtocol[];
}

export interface DeviceProfileSeed extends CreateDeviceProfileInput {
  readonly id: string;
}

export const DEFAULT_DEVICE_PROFILES_SEED: readonly DeviceProfileSeed[] = [
  // Active templates (with protocols)
  {
    id: 'mikrotik_router',
    name: 'Router MikroTik (RouterOS — SNMPv3 + REST)',
    icon_kind: 'router',
    protocols: ['snmp_v3', 'router_rest']
  },
  {
    id: 'mikrotik_router_v3',
    name: 'Router MikroTik (SNMPv3 sin REST)',
    icon_kind: 'router',
    protocols: ['snmp_v3']
  },
  {
    id: 'mikrotik_swos',
    name: 'Switch MikroTik (SwOS — SNMPv2c + HTTP)',
    icon_kind: 'switch',
    protocols: ['snmp_v2c', 'swos_http']
  },
  {
    id: 'managed_switch_v3',
    name: 'Switch gestionable (SNMPv3)',
    icon_kind: 'switch',
    protocols: ['snmp_v3']
  },
  {
    id: 'managed_switch_v2c',
    name: 'Switch gestionable (SNMPv2c)',
    icon_kind: 'switch',
    protocols: ['snmp_v2c']
  },
  {
    id: 'tplink_easymesh_controller',
    name: 'AP Wi-Fi TP-Link EasyMesh (Controlador)',
    icon_kind: 'ap',
    protocols: ['tplink']
  },
  {
    id: 'hikvision_nvr',
    name: 'NVR Hikvision (ISAPI)',
    icon_kind: 'nvr',
    protocols: ['nvr_isapi']
  },
  {
    id: 'ups_snmp_v2c',
    name: 'UPS / Batería (SNMPv2c)',
    icon_kind: 'ups',
    protocols: ['snmp_v2c']
  },
  {
    id: 'nas_snmp_v3_linux',
    name: 'NAS (SNMPv3 + Linux Exporter)',
    icon_kind: 'nas',
    protocols: ['snmp_v3', 'node_exporter']
  },
  {
    id: 'nas_snmp_v3',
    name: 'NAS (SNMPv3)',
    icon_kind: 'nas',
    protocols: ['snmp_v3']
  },
  {
    id: 'nas_snmp_v2c',
    name: 'NAS (SNMPv2c)',
    icon_kind: 'nas',
    protocols: ['snmp_v2c']
  },
  {
    id: 'server_linux_exporter',
    name: 'Servidor Linux (SNMPv3 + Linux Exporter)',
    icon_kind: 'server',
    protocols: ['snmp_v3', 'node_exporter']
  },
  {
    id: 'server_linux_v3',
    name: 'Servidor Linux (SNMPv3)',
    icon_kind: 'server',
    protocols: ['snmp_v3']
  },
  {
    id: 'server_windows_exporter',
    name: 'Servidor Windows (Windows Exporter)',
    icon_kind: 'server',
    protocols: ['windows_exporter']
  },
  {
    id: 'server_hypervisor_v3',
    name: 'Hipervisor / ESXi (SNMPv3)',
    icon_kind: 'hypervisor',
    protocols: ['snmp_v3']
  },
  {
    id: 'server_hypervisor_v2c',
    name: 'Hipervisor / ESXi (SNMPv2c)',
    icon_kind: 'hypervisor',
    protocols: ['snmp_v2c']
  },
  {
    id: 'firewall_snmp_v3',
    name: 'Firewall / Gateway UTM (SNMPv3)',
    icon_kind: 'firewall',
    protocols: ['snmp_v3']
  },
  {
    id: 'pbx_snmp_v3',
    name: 'Central telefónica / PBX (SNMPv3)',
    icon_kind: 'pbx',
    protocols: ['snmp_v3']
  },
  {
    id: 'radio_snmp_v2c',
    name: 'Radioenlace / Antena PtP (SNMPv2c)',
    icon_kind: 'radio',
    protocols: ['snmp_v2c']
  },
  {
    id: 'bmc_snmp_v3',
    name: 'Gestión remota iLO / iDRAC / KVM (SNMPv3)',
    icon_kind: 'bmc',
    protocols: ['snmp_v3']
  },
  {
    id: 'bmc_snmp_v2c',
    name: 'Gestión remota iLO / iDRAC / KVM (SNMPv2c)',
    icon_kind: 'bmc',
    protocols: ['snmp_v2c']
  },
  {
    id: 'pc_windows_exporter',
    name: 'PC / Workstation Windows (Windows Exporter)',
    icon_kind: 'pc',
    protocols: ['windows_exporter']
  },
  {
    id: 'pc_linux_exporter',
    name: 'PC / Workstation Linux (SNMPv3 + Linux Exporter)',
    icon_kind: 'pc',
    protocols: ['snmp_v3', 'node_exporter']
  },
  {
    id: 'laptop_windows_exporter',
    name: 'Notebook Windows (Windows Exporter)',
    icon_kind: 'laptop',
    protocols: ['windows_exporter']
  },
  {
    id: 'laptop_linux_exporter',
    name: 'Notebook Linux (SNMPv3 + Linux Exporter)',
    icon_kind: 'laptop',
    protocols: ['snmp_v3', 'node_exporter']
  },
  {
    id: 'printer_snmp_v3',
    name: 'Impresora (SNMPv3)',
    icon_kind: 'printer',
    protocols: ['snmp_v3']
  },
  {
    id: 'printer_snmp_v2c',
    name: 'Impresora (SNMPv2c)',
    icon_kind: 'printer',
    protocols: ['snmp_v2c']
  },
  {
    id: 'printer_snmp_v1',
    name: 'Impresora (SNMPv1)',
    icon_kind: 'printer',
    protocols: ['snmp_v1']
  },
  // Passive / icon-only device types (no monitoring protocols)
  {
    id: 'tplink_easymesh_satellite',
    name: 'AP Wi-Fi TP-Link EasyMesh (Satélite)',
    icon_kind: 'ap',
    protocols: []
  },
  {
    id: 'ip_camera',
    name: 'Cámara IP (sin monitoreo)',
    icon_kind: 'camera',
    protocols: []
  },
  {
    id: 'vm_passive',
    name: 'Máquina virtual (sin monitoreo)',
    icon_kind: 'vm',
    protocols: []
  },
  {
    id: 'pc_workstation',
    name: 'PC / Workstation (sin monitoreo)',
    icon_kind: 'pc',
    protocols: []
  },
  {
    id: 'laptop_passive',
    name: 'Notebook (sin monitoreo)',
    icon_kind: 'laptop',
    protocols: []
  },
  {
    id: 'mobile_phone',
    name: 'Móvil / Celular',
    icon_kind: 'phone',
    protocols: []
  },
  {
    id: 'tablet_device',
    name: 'Tablet / iPad',
    icon_kind: 'tablet',
    protocols: []
  },
  {
    id: 'voip_phone',
    name: 'Teléfono / VoIP',
    icon_kind: 'voip',
    protocols: []
  },
  {
    id: 'smart_tv',
    name: 'Smart TV / Streaming',
    icon_kind: 'tv',
    protocols: []
  },
  {
    id: 'smart_ac',
    name: 'Aire acondicionado / Clima',
    icon_kind: 'ac',
    protocols: []
  },
  {
    id: 'smart_light',
    name: 'Luz / Lámpara inteligente',
    icon_kind: 'light',
    protocols: []
  },
  {
    id: 'smart_plug',
    name: 'Enchufe / Relé inteligente',
    icon_kind: 'plug',
    protocols: []
  },
  {
    id: 'smart_speaker',
    name: 'Parlante / Asistente',
    icon_kind: 'speaker',
    protocols: []
  },
  {
    id: 'game_console',
    name: 'Consola / Gamepad',
    icon_kind: 'gamepad',
    protocols: []
  },
  {
    id: 'generic_iot',
    name: 'IoT genérico (sin monitoreo)',
    icon_kind: 'iot',
    protocols: []
  },
  {
    id: 'ereader_device',
    name: 'E-Reader / Kindle',
    icon_kind: 'ereader',
    protocols: []
  },
  {
    id: 'container_passive',
    name: 'Contenedor / Docker (sin monitoreo)',
    icon_kind: 'container',
    protocols: []
  },
  {
    id: 'access_control',
    name: 'Control de acceso / Reloj fichador',
    icon_kind: 'access',
    protocols: []
  },
  {
    id: 'pos_terminal',
    name: 'Caja / Terminal POS',
    icon_kind: 'pos',
    protocols: []
  },
  {
    id: 'barcode_scanner',
    name: 'Escáner / Lector de códigos',
    icon_kind: 'scanner',
    protocols: []
  },
  {
    id: 'solar_inverter',
    name: 'Inversor solar / Energía',
    icon_kind: 'solar',
    protocols: []
  },
  {
    id: 'telemetry_meter',
    name: 'Medidor / Telemetría / PLC',
    icon_kind: 'meter',
    protocols: []
  },
  {
    id: 'ip_intercom',
    name: 'Portero IP / Timbre',
    icon_kind: 'intercom',
    protocols: []
  },
  {
    id: 'alarm_panel',
    name: 'Panel de alarma / Sirena',
    icon_kind: 'alarm',
    protocols: []
  },
  {
    id: 'smart_lock',
    name: 'Cerradura inteligente',
    icon_kind: 'lock',
    protocols: []
  },
  {
    id: 'satellite_link',
    name: 'Enlace satelital (Starlink)',
    icon_kind: 'satellite',
    protocols: []
  },
  {
    id: 'media_player',
    name: 'TV Box / Chromecast / Deco',
    icon_kind: 'media',
    protocols: []
  },
  {
    id: 'smart_robot',
    name: 'Aspiradora / Robot domótico',
    icon_kind: 'robot',
    protocols: []
  },
  {
    id: 'smart_thermostat',
    name: 'Termostato / Ventilación',
    icon_kind: 'thermostat',
    protocols: []
  },
  {
    id: 'smart_irrigation',
    name: 'Riego / Agua inteligente',
    icon_kind: 'irrigation',
    protocols: []
  },
  {
    id: 'ev_charger',
    name: 'Auto / Cargador EV',
    icon_kind: 'ev',
    protocols: []
  },
  {
    id: 'printer_3d',
    name: 'Impresora 3D',
    icon_kind: 'printer3d',
    protocols: []
  }
];

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeDeviceProfileProtocols(raw: unknown): NodeDeviceProtocol[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<NodeDeviceProtocol>();
  const out: NodeDeviceProtocol[] = [];
  for (const item of raw) {
    if (!isNodeDeviceProtocol(item)) return null;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function isDeviceProfileSummary(value: unknown): value is DeviceProfileSummary {
  if (!isObjectRecord(value)) return false;
  if (typeof value.id !== 'string' || !value.id.trim()) return false;
  if (typeof value.name !== 'string' || !value.name.trim()) return false;
  if (value.icon_kind !== null && !isDeviceKind(value.icon_kind)) return false;
  if (!Array.isArray(value.protocols) || !value.protocols.every(isNodeDeviceProtocol)) return false;
  if (typeof value.updated_at !== 'number') return false;
  if (typeof value.updated_by !== 'string') return false;
  return typeof value.node_count === 'number';
}

export function isDeviceProfilesListResponse(value: unknown): value is DeviceProfilesListResponse {
  if (!isObjectRecord(value) || !Array.isArray(value.profiles)) return false;
  return value.profiles.every(isDeviceProfileSummary);
}

export function isDeviceProfileMutationResponse(
  value: unknown
): value is DeviceProfileMutationResponse {
  if (!isObjectRecord(value) || typeof value.ok !== 'boolean') return false;
  return isDeviceProfileSummary(value.profile);
}

export function isDeviceProfileDeleteResponse(
  value: unknown
): value is DeviceProfileDeleteResponse {
  if (!isObjectRecord(value) || typeof value.ok !== 'boolean') return false;
  return typeof value.unassigned_nodes === 'number';
}

export function isAssignNodeProfileResponse(value: unknown): value is AssignNodeProfileResponse {
  if (!isObjectRecord(value) || typeof value.ok !== 'boolean') return false;
  if (typeof value.node_id !== 'string') return false;
  if (value.device_profile_id !== null && typeof value.device_profile_id !== 'string') {
    return false;
  }
  if (value.device_profile_icon_kind !== null && !isDeviceKind(value.device_profile_icon_kind)) {
    return false;
  }
  return (
    Array.isArray(value.device_profile_protocols) &&
    value.device_profile_protocols.every(isNodeDeviceProtocol)
  );
}
