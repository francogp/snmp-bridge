/**
 * Shared domain types for snmp-bridge server, standalone UI, and IPDiff plugin.
 */

import type { DeviceKind } from './deviceKinds.ts';

export type NodeStatus = 'up' | 'down' | 'stale' | 'arp';
export type NodeZone = 'lan' | 'public';
export type WifiBand = '2.4G' | '5G' | '6G' | 'wired' | 'backhaul' | 'unknown';
const WIFI_BANDS: ReadonlySet<string> = new Set<WifiBand>([
  '2.4G',
  '5G',
  '6G',
  'wired',
  'backhaul',
  'unknown'
]);

export function isWifiBand(value: unknown): value is WifiBand {
  return typeof value === 'string' && WIFI_BANDS.has(value);
}
export type HubKind = 'virtual_host' | 'multi_nic' | 'hub' | 'pending';
export type AlertMode = 'normal' | 'critical' | 'ignored';

export function isAlertMode(value: unknown): value is AlertMode {
  return value === 'normal' || value === 'critical' || value === 'ignored';
}

export function isRetainedState(saved: boolean, alertMode: AlertMode): boolean {
  return saved || alertMode === 'critical';
}

export type VmNicVendor = 'vmware' | 'kvm' | 'proxmox' | 'hyperv' | 'virtualbox' | 'unknown';

export interface BackhaulBandInfo {
  readonly mbps: number | null;
  readonly rssi: number | null;
  readonly level: number | null;
}

export interface BackhaulInfo {
  readonly g24?: BackhaulBandInfo | null;
  readonly g5?: BackhaulBandInfo | null;
}

export interface MeshAp {
  readonly name: string;
  readonly model: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly cpu_pct: number | null;
  readonly mem_used_pct: number | null;
  readonly parent_mac?: string | null;
  readonly location?: string | null;
  readonly role?: string | null;
  readonly firmware_version?: string | null;
  readonly hardware_version?: string | null;
  readonly backhaul?: BackhaulInfo | null;
}

export interface MeshClient {
  readonly mac: string;
  readonly ip: string | null;
  readonly hostname: string | null;
  readonly band: WifiBand;
  readonly rssi: number | null;
  readonly ap_mac?: string | null;
  readonly tx_rate_mbps?: number | null;
  readonly rx_rate_mbps?: number | null;
  readonly is_wired?: boolean;
  readonly linked_macs?: readonly string[];
}

export interface StorageVolume {
  readonly name: string;
  readonly total_gb: number;
  readonly free_gb: number;
  readonly used_pct: number;
  readonly fs?: string;
  readonly status?: string;
}

export interface HddDisk {
  readonly id: string;
  readonly model?: string;
  readonly status?: string;
  readonly temp_c?: number | null;
  readonly smart_status?: string;
  readonly capacity_mb?: number | null;
  readonly free_mb?: number | null;
  readonly power_on_hours?: number | null;
  readonly power_on_days?: number | null;
  readonly reallocated_sectors?: number | null;
}

export interface HddSummary {
  readonly status?: string;
  readonly temp_c?: number | null;
  readonly disks?: readonly HddDisk[];
}

export interface InterfaceDetail {
  readonly name: string;
  readonly status: string;
  readonly rx_mbps?: number | null;
  readonly tx_mbps?: number | null;
  readonly speed_mbps?: number | null;
  readonly is_uplink?: boolean;
}

export interface SwitchPortDetail {
  readonly port: string;
  readonly display?: string;
  readonly status: string;
  readonly speed_mbps?: number | null;
  readonly rx_mbps?: number | null;
  readonly tx_mbps?: number | null;
  readonly is_uplink?: boolean;
}

export interface ApPortDetail {
  readonly port: string;
  readonly status: string;
  readonly speed_mbps?: number | null;
  readonly duplex?: string | null;
}

export interface MloStatus {
  readonly mlo_2g?: boolean;
  readonly mlo_5g?: boolean;
}

export interface CameraDetail {
  readonly id: string;
  readonly label: string;
  readonly name?: string;
  readonly ip?: string | null;
  readonly protocol?: string | null;
  readonly port?: number | null;
  readonly online: boolean;
  readonly ever_online?: boolean;
  readonly dropped?: boolean;
}

export type VendorName = string & { readonly __vendorBrand?: 'VendorName' };
export type HistorySeriesKey = string & { readonly __seriesBrand?: 'HistorySeriesKey' };

export interface HubClassification {
  readonly kind?: HubKind;
  readonly laa_count?: number;
  readonly cluster_count?: number;
  readonly vendors?: Readonly<Record<VendorName, number>>;
  readonly evidence?: readonly string[];
  readonly notes?: string;
}

export type IpConflictReason = 'active_arp_clash' | 'arp_flip_flop' | 'dhcp_conflict';

export interface IpConflictInfo {
  readonly ip: string;
  readonly peer_id: string | null;
  readonly peer_name: string | null;
  readonly peer_mac: string | null;
  readonly reason: IpConflictReason;
}

export interface IpMacPair {
  readonly ip: string;
  readonly mac: string;
}

export type WolUiState = 'idle' | 'sending' | 'waking' | 'online' | 'timeout' | 'error';

export interface AnchoredPortInfo {
  readonly switch_id: string;
  readonly if_index: number;
  readonly port_label: string;
  readonly last_fdb_ts: number;
  readonly last_speed_mbps: number | null;
  readonly port_status: 'up' | 'down' | 'unknown';
  readonly port_speed_mbps: number | null;
}

export interface WolResult {
  readonly ok: boolean;
  readonly node_id: string;
  readonly mac: string;
  readonly broadcast_addr: string;
  readonly cooldown_sec: number;
}

export interface BaseTopologyNode {
  readonly id: string;
  readonly name: string;
  readonly ip?: string | null;
  readonly all_ips?: readonly string[];
  readonly ip_mac_pairs?: readonly IpMacPair[];
  readonly mac?: string | null;
  readonly linked_macs?: readonly string[];
  readonly manual_linked_macs?: readonly string[];
  readonly serial_number?: string | null;
  readonly ip_conflicts?: readonly IpConflictInfo[];
  readonly vendor?: string | null;
  readonly icon_kind?: DeviceKind | null;
  readonly status?: NodeStatus;
  readonly source?: string;
  readonly arp_disabled?: boolean;
  readonly is_hypervisor?: boolean;
  readonly uplink_port?: string | null;
  readonly uplink_ports?: readonly string[];
  readonly hypervisor_id?: string | null;
  readonly hypervisor_name?: string | null;
  readonly vm_nic_vendor?: VmNicVendor;
  readonly vm_notes?: string | null;
  readonly zone?: NodeZone;
  readonly real_name?: string | null;
  readonly custom_name?: string | null;
  readonly alias?: string | null;
  readonly parent_tag?: string | null;
  readonly model?: string | null;
  readonly firmware_version?: string | null;
  readonly sys_descr?: string | null;
  readonly uptime_sec?: number | null;
  readonly cpu_pct?: number | null;
  readonly mem_used_pct?: number | null;
  readonly memory_used_mb?: number | null;
  readonly memory_avail_mb?: number | null;
  readonly temp_c?: number | null;
  readonly fan_rpm?: number | null;
  readonly hdd_temp_c?: number | null;
  readonly hdd?: HddSummary;
  readonly storage?: readonly StorageVolume[];
  readonly storage_used_pct?: number | null;
  readonly saved?: boolean;
  readonly alert_mode?: AlertMode;
  readonly is_intruder?: boolean;
  readonly last_seen_ts?: number | null;
  readonly delete_at_ts?: number | null;
  readonly anchored_port?: AnchoredPortInfo | null;
  readonly wol_enabled?: boolean;
  readonly wol_standby?: boolean;
}

export interface WanNode extends BaseTopologyNode {
  readonly type: 'wan';
}

export interface RouterQueueMetric {
  readonly name: string;
  readonly rx_mbps: number | null;
  readonly tx_mbps: number | null;
  readonly bytes_in: number | null;
  readonly bytes_out: number | null;
  readonly packets_in: number | null;
  readonly packets_out: number | null;
  readonly queues_in: number | null;
  readonly queues_out: number | null;
  readonly parent?: string | null;
  readonly depth?: number;
  readonly order?: number;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly max_limit?: string | null;
}

export interface RouterNode extends BaseTopologyNode {
  readonly type: 'router';
  readonly detect_intruders?: boolean;
  readonly queues?: readonly RouterQueueMetric[];
  readonly details?: {
    readonly interfaces?: readonly InterfaceDetail[];
  };
}

export interface SwitchNode extends BaseTopologyNode {
  readonly type: 'switch';
  readonly ports_up?: number | null;
  readonly ports_total?: number | null;
  readonly details?: {
    readonly ports?: readonly SwitchPortDetail[];
  };
}

export interface HubNode extends BaseTopologyNode {
  readonly type: 'hub';
  readonly hub_kind?: HubKind;
  readonly mac_count?: number;
  readonly classification?: HubClassification;
}

export interface NvrNode extends BaseTopologyNode {
  readonly type: 'nvr';
  readonly cameras_online?: number | null;
  readonly cameras_total?: number | null;
  readonly cameras_dropped_count?: number | null;
  readonly details?: {
    readonly drives?: readonly HddDisk[];
    readonly cameras?: readonly CameraDetail[];
  };
}

export interface CameraNode extends BaseTopologyNode {
  readonly type: 'camera';
  readonly dropped?: boolean;
  readonly ever_online?: boolean;
}

export interface ApNode extends BaseTopologyNode {
  readonly type: 'ap';
  readonly location?: string | null;
  readonly role?: string | null;
  readonly hardware_version?: string | null;
  readonly details?: {
    readonly ports?: readonly ApPortDetail[];
    readonly mlo?: MloStatus;
  };
}

export interface WifiClientNode extends BaseTopologyNode {
  readonly type: 'wifi_client';
  readonly band?: WifiBand;
  readonly rssi?: number | null;
  readonly tx_rate_mbps?: number | null;
  readonly rx_rate_mbps?: number | null;
  readonly is_wired?: boolean;
}

export interface HostNode extends BaseTopologyNode {
  readonly type: 'host';
  readonly band?: WifiBand;
  readonly rssi?: number | null;
  readonly tx_rate_mbps?: number | null;
  readonly rx_rate_mbps?: number | null;
}

export type TopologyNode =
  | WanNode
  | RouterNode
  | SwitchNode
  | HubNode
  | NvrNode
  | CameraNode
  | ApNode
  | WifiClientNode
  | HostNode;

export interface TopologyLink {
  readonly source: string;
  readonly target: string;
  readonly status?: string;
  readonly label?: string | null;
  readonly band?: WifiBand;
  readonly rssi?: number | null;
  readonly rx_mbps?: number | null;
  readonly tx_mbps?: number | null;
  readonly backhaul?: BackhaulInfo | null;
  readonly synthetic?: boolean;
  readonly anchored?: boolean;
}

export interface CollectorStatus {
  readonly online: boolean;
  readonly stale?: boolean;
  readonly status?: string;
  readonly online_count?: number;
  readonly total_count?: number;
  readonly collected_at?: number | null;
  readonly age_seconds?: number | null;
  readonly topo_age_seconds?: number | null;
  readonly error?: string | null;
}

export interface DiscoveryProgress {
  readonly active: boolean;
  readonly done: number;
  readonly total: number;
}

export interface CollectorsMap {
  readonly router?: CollectorStatus;
  readonly switch?: CollectorStatus;
  readonly wifi?: CollectorStatus;
  readonly nvr?: CollectorStatus;
  readonly discovery?: DiscoveryProgress;
}

export interface TopologyPayload {
  readonly nodes: readonly TopologyNode[];
  readonly links: readonly TopologyLink[];
  readonly collectors?: CollectorsMap;
  readonly generated_at?: number;
}

export interface TopologyPrefs {
  readonly expand_all_hosts: boolean;
  readonly show_status_ear?: boolean;
}

export interface HistoryPoint {
  readonly ts: number;
  readonly cpu_pct_avg?: number | null;
  readonly cpu_pct_max?: number | null;
  readonly mem_used_pct_avg?: number | null;
  readonly temp_c_avg?: number | null;
  readonly temp_c_max?: number | null;
  readonly rx_mbps_avg?: number | null;
  readonly tx_mbps_avg?: number | null;
}

export interface HistoryPayload {
  readonly router?: readonly HistoryPoint[];
  readonly devices?: Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>;
  readonly wans?: Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>;
  readonly switch_ports?: Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>;
  readonly switch_ports_by_device?: Readonly<
    Record<HistorySeriesKey, Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>>
  >;
  readonly switch_name?: string;
}

export interface NodeOverride {
  readonly id: string;
  readonly custom_name?: string | null;
  readonly notes?: string | null;
  readonly updated_at?: number;
}

export interface HealthPayload {
  readonly status: 'ok' | 'degraded';
  readonly db_ok: boolean;
  readonly collectors: CollectorsMap;
}
