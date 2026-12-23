/**
 * Pure (non-DOM) node detail field builder for tooltips and side detail panel.
 */
import { cleanDiskName, fmtGb, fullestDisk } from '../shared/diskFormat.ts';
import { fmtUptime } from '../shared/format.ts';
import { normName } from '../shared/normalize.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { VM_VENDOR_LABELS } from '../shared/vmVendor.ts';
import { getNodeAlerts } from './nodeAlerts.ts';

const HDD_WARN_TEMP = 48;
const WEAK_RSSI_DBM = -75;

export interface NodeField {
  readonly k: string;
  readonly v: string;
  readonly critical: boolean;
}

type FieldPusher = (k: string, v: string | number | null | undefined, critical?: boolean) => void;

function pushHubFields(node: Extract<TopologyNode, { type: 'hub' }>, push: FieldPusher): void {
  const cls = node.classification;
  if (node.mac_count !== null && node.mac_count !== undefined)
    push('MACs detectadas', node.mac_count);
  if (cls?.laa_count && cls.laa_count > 0) push('MACs LAA (virtuales)', cls.laa_count);
  if (cls?.cluster_count && cls.cluster_count >= 2) push('MACs en cluster /40', cls.cluster_count);
  if (cls?.vendors) {
    const vendorStr = Object.entries(cls.vendors)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([k, v]) => `${k} (${String(v)})`)
      .join(', ');
    if (vendorStr) push('Fabricantes IEEE', vendorStr);
  }
  if (cls?.evidence?.length) push('Evidencia', cls.evidence.join(' · '));
  if (cls?.notes) push('Notas', cls.notes);
  push('IP', 'Sin IP');
  push('MAC', node.mac ?? '—');
}

function pushIdentityFields(node: TopologyNode, push: FieldPusher): void {
  push('Nombre', node.name, true);
  const curName = normName(node.name);
  if (node.real_name && normName(node.real_name) !== curName) {
    push('Nombre real', node.real_name, true);
  }
  if (node.custom_name) push('Personalizado', node.custom_name, true);
  if (
    node.alias &&
    normName(node.alias) !== curName &&
    normName(node.alias) !== normName(node.real_name)
  ) {
    push('Alias', node.alias, true);
  }
  if (node.type === 'hub') pushHubFields(node, push);
  if (node.is_hypervisor) push('Rol', 'Hipervisor (SNMP)', true);
  if (node.uplink_ports && node.uplink_ports.length > 1) {
    push('Puertos uplink', node.uplink_ports.join(' · '), true);
  }
  const statusLabel = node.status === 'arp' ? 'En caché ARP, no confirmado' : node.status;
  push(
    'Estado',
    statusLabel,
    node.status !== null && node.status !== undefined && node.status !== 'up'
  );
  if (node.type !== 'hub') {
    if (node.zone === 'public') push('Zona', 'Pública / DMZ', true);
    push('IP', node.ip, true);
    if (node.all_ips && node.all_ips.length > 1) {
      push('Otras IPs', node.all_ips.filter((x) => x !== node.ip).join(', '));
    }
    push('MAC', node.mac);
    if (node.vendor) push('Fabricante', node.vendor, true);
  }
  push('Fuente', node.source);
  if (node.model) push('Modelo', node.model);
  if (node.firmware_version) push('Firmware', node.firmware_version);
}

function pushVirtualizationFields(
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  push: FieldPusher
): void {
  const hasVmVendor = Boolean(node.vm_nic_vendor && node.vm_nic_vendor !== 'unknown');
  const uplinkPort = node.uplink_port ?? linkInfo?.label ?? null;
  if (!hasVmVendor && !node.hypervisor_name && !node.vm_notes) return;
  if (node.vm_nic_vendor && node.vm_nic_vendor !== 'unknown') {
    push('Virtualización', VM_VENDOR_LABELS[node.vm_nic_vendor], true);
  }
  if (node.hypervisor_name) push('Hipervisor / Host', node.hypervisor_name, true);
  if (uplinkPort) push('Puerto físico', uplinkPort, true);
  if (node.all_ips && node.all_ips.length > 1 && uplinkPort) {
    push('Múltiples IPs', `Comparten mismo puerto físico (${uplinkPort})`);
  }
  if (node.vm_notes) push('Notas VM', node.vm_notes);
}

function pushLinkAndWifiFields(
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  push: FieldPusher
): void {
  if (linkInfo?.label) push('Enlace', linkInfo.label);
  if (
    (linkInfo?.rx_mbps !== null && linkInfo?.rx_mbps !== undefined) ||
    (linkInfo?.tx_mbps !== null && linkInfo?.tx_mbps !== undefined)
  ) {
    push('Trafico', `${linkInfo.rx_mbps ?? 0} / ${linkInfo.tx_mbps ?? 0} Mbps`);
  }
  if (node.type === 'wifi_client' || node.type === 'host') {
    if (node.band) push('Banda', node.band, node.type === 'wifi_client');
    if (node.rssi !== null && node.rssi !== undefined) {
      push('Senal', `${node.rssi} dBm`, node.type === 'wifi_client' || node.rssi <= WEAK_RSSI_DBM);
    }
    if (node.tx_rate_mbps !== null && node.tx_rate_mbps !== undefined) {
      push('Link TX/RX', `${node.tx_rate_mbps} / ${node.rx_rate_mbps ?? '-'} Mbps`);
    }
  }
}

function isSmartBad(smartStatus: string | undefined): boolean {
  return smartStatus !== undefined && smartStatus !== 'ok' && smartStatus !== 'functional';
}

function isTempHot(tempC: number | null | undefined): boolean {
  return tempC !== null && tempC !== undefined && tempC >= HDD_WARN_TEMP;
}

function pushNvrSmartFields(node: Extract<TopologyNode, { type: 'nvr' }>, push: FieldPusher): void {
  if (node.cameras_total !== null && node.cameras_total !== undefined) {
    const dropped = node.cameras_dropped_count ?? 0;
    const extra = dropped > 0 ? ` (${dropped} caida(s))` : '';
    push('Camaras', `${node.cameras_online ?? 0}/${node.cameras_total} online${extra}`, true);
  }
  for (const d of node.details?.drives ?? []) {
    const smartParts: string[] = [];
    if (d.smart_status) smartParts.push(d.smart_status);
    if (d.temp_c !== null && d.temp_c !== undefined) smartParts.push(`${d.temp_c} °C`);
    if (d.power_on_days !== null && d.power_on_days !== undefined)
      smartParts.push(`${d.power_on_days}d`);
    if (d.power_on_hours !== null && d.power_on_hours !== undefined)
      smartParts.push(`${d.power_on_hours}h`);
    const hasRealloc =
      d.reallocated_sectors !== null &&
      d.reallocated_sectors !== undefined &&
      d.reallocated_sectors > 0;
    if (hasRealloc) smartParts.push(`realloc=${d.reallocated_sectors}`);
    if (smartParts.length) {
      push(
        `SMART HDD ${d.id}`,
        smartParts.join(' · '),
        isSmartBad(d.smart_status) || hasRealloc || isTempHot(d.temp_c)
      );
    }
  }
}

function pushDiskFields(node: TopologyNode, push: FieldPusher): void {
  for (const d of node.hdd?.disks ?? []) {
    const parts: string[] = [];
    if (d.status) parts.push(d.status);
    if (d.temp_c !== null && d.temp_c !== undefined) parts.push(`${d.temp_c} °C`);
    if (d.smart_status && d.smart_status !== d.status) parts.push(`SMART ${d.smart_status}`);
    if (parts.length) {
      const isBad =
        (d.status !== undefined && d.status !== 'ok') ||
        isSmartBad(d.smart_status) ||
        isTempHot(d.temp_c);
      push(`HDD ${d.id}`, parts.join(' · '), isBad);
    }
  }
  if (node.type === 'nvr') pushNvrSmartFields(node, push);
}

function pushRamField(node: TopologyNode, push: FieldPusher): void {
  if (node.mem_used_pct === null || node.mem_used_pct === undefined) return;
  const hasMb =
    node.memory_used_mb !== null &&
    node.memory_used_mb !== undefined &&
    node.memory_avail_mb !== null &&
    node.memory_avail_mb !== undefined;
  const memExtra = hasMb
    ? ` (${node.memory_used_mb} / ${(node.memory_used_mb ?? 0) + (node.memory_avail_mb ?? 0)} MB)`
    : '';
  push('RAM', `${node.mem_used_pct}%${memExtra}`, true);
}

function pushStorageField(node: TopologyNode, push: FieldPusher): void {
  if (
    node.storage_used_pct === null ||
    node.storage_used_pct === undefined ||
    node.type === 'nvr'
  ) {
    return;
  }
  const fd = fullestDisk(node);
  const cleaned = fd?.name ? cleanDiskName(fd.name) : '';
  const dName = cleaned ? ` (${cleaned})` : '';
  const freeVal =
    fd?.free_gb !== null && fd?.free_gb !== undefined ? ` · ${fmtGb(fd.free_gb)} libres` : '';
  push(`Disco${dName}`, `${node.storage_used_pct}% usado${freeVal}`, true);
}

function pushMetricFields(node: TopologyNode, push: FieldPusher): void {
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) push('CPU', `${node.cpu_pct}%`, true);
  pushRamField(node, push);
  if (node.temp_c !== null && node.temp_c !== undefined) push('Temp', `${node.temp_c} °C`, true);
  if (node.fan_rpm !== null && node.fan_rpm !== undefined)
    push('Ventilador', `${node.fan_rpm} RPM`, true);
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) push('Temp HDD', `${hddTemp} °C`, true);
  if (node.hdd?.status) push('Estado HDD', node.hdd.status, true);
  pushDiskFields(node, push);
  if (node.uptime_sec !== null && node.uptime_sec !== undefined)
    push('Uptime', fmtUptime(node.uptime_sec), true);
  if (node.type === 'switch' && node.ports_total !== null && node.ports_total !== undefined) {
    push('Puertos', `${node.ports_up ?? 0}/${node.ports_total} UP`, true);
  }
  pushStorageField(node, push);
  if (node.type === 'ap' && node.details?.mlo) {
    push(
      'MLO',
      `2.4G ${node.details.mlo.mlo_2g ? 'ON' : 'OFF'} · 5G ${node.details.mlo.mlo_5g ? 'ON' : 'OFF'}`
    );
  }
  if (node.sys_descr) push('OS', node.sys_descr);
}

export function buildNodeFields(node: TopologyNode, linkInfo?: TopologyLink): NodeField[] {
  const fields: NodeField[] = [];
  const push: FieldPusher = (k, v, critical = false) => {
    if (v === undefined || v === null || v === '') return;
    fields.push({ k, v: String(v), critical });
  };
  pushIdentityFields(node, push);
  pushVirtualizationFields(node, linkInfo, push);
  pushLinkAndWifiFields(node, linkInfo, push);
  pushMetricFields(node, push);
  const alerts = getNodeAlerts(node);
  if (alerts.length) push('Alertas', alerts.map((a) => a.label).join(' · '), true);
  return fields;
}
