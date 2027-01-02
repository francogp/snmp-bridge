/**
 * Shared type definitions for net-snmp table rows, metrics, and probed devices.
 */
import type { HddDisk, LinkDuplexMode, OpticalDdmMetrics } from '../shared/types.ts';

export type KvRow = readonly [string, string];

export interface DeviceCapabilities {
  readonly sys_name: string;
  readonly sys_descr: string;
  readonly l3_forwarder: boolean;
  readonly l2_bridge: boolean;
  readonly has_default_route: boolean;
  readonly is_mikrotik: boolean;
  readonly role: 'router' | 'switch' | 'host';
}

export interface LldpNeighbor {
  local_port_num: number;
  local_port: string | null;
  rem_chassis_mac?: string | null;
  rem_port_id?: string | null;
  rem_sys_name?: string | null;
}

export interface SnmpInterfaceMetric {
  readonly if_index: number;
  readonly name: string;
  readonly alias?: string | null;
  readonly if_type?: number | null;
  readonly status: 'up' | 'down';
  readonly speed_mbps: number;
  readonly in_octets: number | null;
  readonly out_octets: number | null;
  readonly in_errors?: number | null;
  readonly out_errors?: number | null;
  readonly duplex?: LinkDuplexMode;
  readonly optical?: OpticalDdmMetrics | null;
}

export interface SnmpQueueMetric {
  readonly name: string;
  readonly bytes_in: number | null;
  readonly bytes_out: number | null;
  readonly packets_in: number | null;
  readonly packets_out: number | null;
  readonly queues_in: number | null;
  readonly queues_out: number | null;
}

export interface SnmpSwitchPortMetric {
  readonly if_index: number;
  readonly port: string;
  readonly label: string;
  readonly display: string;
  readonly status: 'up' | 'down';
  readonly speed_mbps: number;
  readonly in_octets: number | null;
  readonly out_octets: number | null;
  readonly in_errors?: number | null;
  readonly out_errors?: number | null;
  readonly duplex?: LinkDuplexMode;
  readonly optical?: OpticalDdmMetrics | null;
}

export interface SnmpSensorResult {
  readonly temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly hdd_temp_c: number | null;
  readonly hdd: {
    readonly status: string;
    readonly temp_c: number | null;
    readonly disks: HddDisk[];
  } | null;
}

export interface SnmpChassisInfo {
  readonly serial_number: string | null;
  readonly model: string | null;
  readonly firmware_version: string | null;
}

export interface SnmpProbedDevice extends DeviceCapabilities {
  readonly ip: string;
  readonly version: '3' | '2c';
  readonly default_route_known: boolean;
  readonly engine_id: string | null;
  readonly bridge_mac: string | null;
}
