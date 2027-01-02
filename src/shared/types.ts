/**
 * Shared domain types for snmp-bridge server, standalone UI, and IPDiff plugin.
 */

import type { DeviceKind } from './deviceKinds.ts';
import type { NodeNamePreference, NodeNameSource } from './nodeDisplayName.ts';
import type { NodeDeviceProtocol } from './vault.ts';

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

export function isRetainedOfflineSource(source: string | undefined): boolean {
  return source === 'offline_retained' || source === 'critical_retained';
}

/**
 * True only for nodes backed by live telemetry/L2/radio confirmation
 * (`status === 'up'`) and not synthesized from retained offline snapshots.
 */
export function isConfirmedOnlineNode(node: Pick<TopologyNode, 'source' | 'status'>): boolean {
  return !isRetainedOfflineSource(node.source) && node.status === 'up';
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
  readonly controller_ip?: string | null;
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

export type LinkQualityLevel = 'ok' | 'warn' | 'crit';
export type LinkDuplexMode = 'full' | 'half' | 'unknown';
export type LinkMedium = 'fiber' | 'copper' | 'wireless' | 'unknown';
export type LinkQualityReasonCode =
  | 'rx_loss'
  | 'tx_fault'
  | 'optical_rx_crit'
  | 'sfp_temp_crit'
  | 'err_rate_crit'
  | 'flaps_crit'
  | 'optical_rx_warn'
  | 'sfp_temp_warn'
  | 'err_rate_warn'
  | 'half_duplex'
  | 'speed_degraded'
  | 'flaps_warn';

export interface OpticalDdmMetrics {
  readonly rx_dbm: number | null;
  readonly tx_dbm: number | null;
  readonly temp_c: number | null;
  readonly rx_loss?: boolean;
  readonly tx_fault?: boolean;
}

export interface PortQualityMetrics {
  readonly medium: LinkMedium;
  readonly duplex: LinkDuplexMode;
  readonly in_err_per_min: number | null;
  readonly out_err_per_min: number | null;
  readonly flaps_1h?: number;
  readonly optical?: OpticalDdmMetrics | null;
  readonly quality: LinkQualityLevel;
  readonly quality_reasons?: readonly LinkQualityReasonCode[];
}

export interface InterfaceDetail {
  readonly if_index?: number;
  readonly name: string;
  readonly alias?: string | null;
  readonly status: string;
  readonly rx_mbps?: number | null;
  readonly tx_mbps?: number | null;
  readonly speed_mbps?: number | null;
  readonly is_uplink?: boolean;
  readonly quality?: PortQualityMetrics;
}

export interface SwitchPortDetail {
  readonly if_index?: number;
  readonly port: string;
  readonly display?: string;
  readonly status: string;
  readonly speed_mbps?: number | null;
  readonly rx_mbps?: number | null;
  readonly tx_mbps?: number | null;
  readonly is_uplink?: boolean;
  readonly quality?: PortQualityMetrics;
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

export type PrinterSnmpVersion = '3' | '2c' | '1';
export type PrinterHrStatus = 'other' | 'unknown' | 'idle' | 'printing' | 'warmup';
const PRINTER_HR_STATUSES: ReadonlySet<string> = new Set<PrinterHrStatus>([
  'other',
  'unknown',
  'idle',
  'printing',
  'warmup'
]);

export function isPrinterHrStatus(value: unknown): value is PrinterHrStatus {
  return typeof value === 'string' && PRINTER_HR_STATUSES.has(value);
}
export type PrinterErrorFlag =
  | 'lowPaper'
  | 'noPaper'
  | 'lowToner'
  | 'noToner'
  | 'doorOpen'
  | 'jammed'
  | 'offline'
  | 'serviceRequested'
  | 'inputTrayMissing'
  | 'outputTrayMissing'
  | 'markerSupplyMissing'
  | 'outputNearFull'
  | 'outputFull'
  | 'inputTrayEmpty'
  | 'overduePreventiveMaint';
export type PrinterSupplyClass = 'other' | 'consumed' | 'receptacle';
export type PrinterSupplyKind =
  | 'toner'
  | 'ink'
  | 'drum'
  | 'fuser'
  | 'waste'
  | 'maintenance'
  | 'other';
export type PrinterSupplyState = 'ok' | 'empty' | 'unknown' | 'some_remaining';
export type PrinterInkColor = 'black' | 'cyan' | 'magenta' | 'yellow' | 'other';
export type PrinterPrimaryInkColor = Exclude<PrinterInkColor, 'other'>;
export const PRINTER_PRIMARY_INK_COLORS: readonly PrinterPrimaryInkColor[] = [
  'black',
  'cyan',
  'magenta',
  'yellow'
];
export type PrinterCoverStatus =
  | 'other'
  | 'unknown'
  | 'open'
  | 'closed'
  | 'interlockOpen'
  | 'interlockClosed';
export type PrinterAlertSeverity = 'other' | 'critical' | 'warning' | 'warningBinaryChangeEvent';

export interface PrinterSupply {
  readonly index: number;
  readonly key: string;
  readonly name: string;
  readonly supply_class: PrinterSupplyClass;
  readonly kind: PrinterSupplyKind;
  readonly color: PrinterInkColor;
  readonly raw_level: number;
  readonly max_capacity: number;
  readonly level_pct: number | null;
  readonly unit: string | null;
  readonly state: PrinterSupplyState;
}

export interface PrinterTray {
  readonly index: number;
  readonly name: string;
  readonly media_name: string | null;
  readonly max_capacity: number | null;
  readonly current_or_remaining: number | null;
  readonly status_code: number | null;
}

export interface PrinterCover {
  readonly index: number;
  readonly descr: string;
  readonly status: PrinterCoverStatus;
}

export interface PrinterAlertEntry {
  readonly index: number;
  readonly severity: PrinterAlertSeverity;
  readonly group: number | null;
  readonly code: number | null;
  readonly description: string;
}

export interface PrinterErrorLogEntry {
  readonly index: number;
  readonly message: string;
  readonly page: number | null;
}

export interface LastKnownPrinterInks {
  readonly supplies: readonly PrinterSupply[];
  readonly ink_ok_by_color?: Readonly<Partial<Record<PrinterPrimaryInkColor, boolean>>>;
  readonly polled_at: number;
}

export function isReceptacleFull(supply: PrinterSupply): boolean {
  return (
    supply.supply_class === 'receptacle' &&
    supply.max_capacity > 0 &&
    supply.raw_level >= supply.max_capacity
  );
}

export function resolvePrinterTotalPages(p: {
  readonly total_pages: number | null;
  readonly brother: {
    readonly page_counter: number | null;
    readonly pages_breakdown: { readonly total: number | null } | null;
  } | null;
}): number | null {
  return p.total_pages ?? p.brother?.page_counter ?? p.brother?.pages_breakdown?.total ?? null;
}

export interface BrotherPrinterMetrics {
  readonly status_code: number | null;
  readonly ink_ok_by_color: Readonly<Partial<Record<PrinterPrimaryInkColor, boolean>>>;
  readonly page_counter: number | null;
  readonly pages_breakdown: {
    readonly total: number | null;
    readonly color: number | null;
    readonly bw: number | null;
    readonly a4_letter: number | null;
    readonly photo_10x15: number | null;
  } | null;
  readonly job_breakdown: {
    readonly print_total: number | null;
    readonly print_color: number | null;
    readonly print_bw: number | null;
    readonly copy_total: number | null;
    readonly copy_color: number | null;
    readonly copy_bw: number | null;
  } | null;
  readonly media_breakdown: {
    readonly plain: number | null;
    readonly glossy: number | null;
    readonly inkjet: number | null;
  } | null;
  readonly scan_counts: {
    readonly flatbed: number | null;
    readonly adf_or_page_count: number | null;
  } | null;
  readonly refill_counts: {
    readonly cyan: number | null;
    readonly magenta: number | null;
    readonly yellow: number | null;
    readonly black: number | null;
  } | null;
  readonly recent_errors: readonly PrinterErrorLogEntry[];
}

export interface PrinterTelemetry {
  readonly snmp_version: PrinterSnmpVersion;
  readonly ip: string;
  readonly sys_descr: string | null;
  readonly sys_object_id: string | null;
  readonly sys_name: string | null;
  readonly location: string | null;
  readonly uptime_sec: number | null;
  readonly model: string | null;
  readonly serial_number: string | null;
  readonly printer_name: string | null;
  readonly hr_status: PrinterHrStatus;
  readonly error_flags: readonly PrinterErrorFlag[];
  readonly display_text: string | null;
  readonly total_pages: number | null;
  readonly power_on_pages: number | null;
  readonly supplies: readonly PrinterSupply[];
  readonly input_trays: readonly PrinterTray[];
  readonly output_trays: readonly PrinterTray[];
  readonly covers: readonly PrinterCover[];
  readonly alerts: readonly PrinterAlertEntry[];
  readonly languages: readonly string[];
  readonly net_rx_bytes: number | null;
  readonly net_tx_bytes: number | null;
  readonly polled_at: number;
  readonly brother: BrotherPrinterMetrics | null;
}

export interface PrinterHistoryPoint {
  readonly ts: number;
  readonly hr_status: PrinterHrStatus | null;
  readonly total_pages: number | null;
  readonly color_pages: number | null;
  readonly bw_pages: number | null;
  readonly scan_count: number | null;
  readonly supplies_pct: Readonly<Record<HistorySeriesKey, number>>;
  readonly alert_count: number;
}

export const SENSOR_ARP_SOURCE = 'sensor_arp' as const;

export interface PassiveDhcpFingerprint {
  readonly option55: readonly number[];
  readonly option60: string | null;
}

export interface LabelDriftInfo {
  readonly parent_tag: string | null;
  readonly host_name: string;
}

export interface HardwareCpuInfo {
  readonly model: string;
  readonly cores?: number | null;
  readonly threads?: number | null;
  readonly max_mhz?: number | null;
}

export interface HardwareBoardInfo {
  readonly manufacturer?: string | null;
  readonly product?: string | null;
  readonly serial?: string | null;
  readonly bios_vendor?: string | null;
  readonly bios_version?: string | null;
  readonly bios_date?: string | null;
}

export interface HardwareRamModule {
  readonly slot: string;
  readonly size_gb: number;
  readonly speed_mhz?: number | null;
  readonly type?: string | null;
  readonly manufacturer?: string | null;
  readonly part_number?: string | null;
}

export interface HardwareGpuInfo {
  readonly name: string;
  readonly vram_gb?: number | null;
  readonly driver_version?: string | null;
}

export interface HardwareDiskInfo {
  readonly model: string;
  readonly size_gb: number;
  readonly bus?: string | null;
  readonly media_type?: string | null;
  readonly health?: string | null;
  readonly serial?: string | null;
}

export interface HostHardwareInventory {
  readonly cpu?: readonly HardwareCpuInfo[];
  readonly board?: HardwareBoardInfo | null;
  readonly ram_modules?: readonly HardwareRamModule[];
  readonly gpus?: readonly HardwareGpuInfo[];
  readonly disks?: readonly HardwareDiskInfo[];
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
  readonly device_profile_id?: string | null;
  readonly device_profile_icon_kind?: DeviceKind | null;
  readonly missing_protocols?: readonly NodeDeviceProtocol[];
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
  readonly host_name?: string | null;
  readonly custom_name?: string | null;
  readonly router_comment?: string | null;
  readonly name_source?: NodeNamePreference;
  readonly parent_tag?: string | null;
  readonly label_drift?: LabelDriftInfo | null;
  readonly passive_names?: readonly string[];
  readonly dhcp_fingerprint?: PassiveDhcpFingerprint | null;
  readonly last_sensor_seen_ts?: number | null;
  readonly ignore_label_drift?: boolean;
  readonly location_id?: number | null;
  readonly location_name?: string | null;
  readonly location_parent_name?: string | null;
  readonly location_path?: string | null;
  readonly model?: string | null;
  readonly firmware_version?: string | null;
  readonly sys_descr?: string | null;
  readonly sys_contact?: string | null;
  readonly host_description?: string | null;
  readonly host_description_present?: boolean;
  readonly approved_host_description?: string | null;
  readonly host_description_changed?: boolean;
  readonly load_avg?: string | null;
  readonly hardware?: HostHardwareInventory | null;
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
  readonly printer?: PrinterTelemetry;
  readonly printer_last_inks?: LastKnownPrinterInks;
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
  readonly backhaul?: BackhaulInfo | null;
  readonly rssi?: number | null;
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

const VALID_NODE_TYPES: ReadonlySet<string> = new Set<TopologyNode['type']>([
  'wan',
  'router',
  'switch',
  'hub',
  'nvr',
  'ap',
  'camera',
  'wifi_client',
  'host'
]);

export function isTopologyNodeType(value: string): value is TopologyNode['type'] {
  return VALID_NODE_TYPES.has(value);
}

export interface TopologyLink {
  readonly source: string;
  readonly target: string;
  readonly status?: string;
  readonly label?: string | null;
  readonly band?: WifiBand;
  readonly rssi?: number | null;
  readonly rx_mbps?: number | null;
  readonly tx_mbps?: number | null;
  readonly speed_mbps?: number | null;
  readonly backhaul?: BackhaulInfo | null;
  readonly synthetic?: boolean;
  readonly anchored?: boolean;
  readonly quality?: PortQualityMetrics;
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
  readonly printer?: CollectorStatus;
  readonly discovery?: DiscoveryProgress;
}

export interface TopologyPayload {
  readonly nodes: readonly TopologyNode[];
  readonly links: readonly TopologyLink[];
  readonly collectors?: CollectorsMap;
  readonly name_order?: readonly NodeNameSource[];
  readonly generated_at?: number;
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
  readonly in_err_rate_avg?: number | null;
  readonly out_err_rate_avg?: number | null;
  readonly rx_dbm_avg?: number | null;
  readonly tx_dbm_avg?: number | null;
  readonly sfp_temp_c_avg?: number | null;
}

export interface HistoryPayload {
  readonly hours?: number;
  readonly bucket_seconds?: number;
  readonly router?: readonly HistoryPoint[];
  readonly devices?: Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>;
  readonly wans?: Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>;
  readonly switch_ports?: Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>;
  readonly switch_ports_by_device?: Readonly<
    Record<HistorySeriesKey, Readonly<Record<HistorySeriesKey, readonly HistoryPoint[]>>>
  >;
  readonly switch_name?: string;
  readonly printers?: Readonly<
    Record<
      HistorySeriesKey,
      { readonly label: string; readonly points: readonly PrinterHistoryPoint[] }
    >
  >;
}
