/**
 * Supplemental hub, virtualization, disk, and metric field builders for node detail views.
 */
import { cleanDiskName, fmtGb, fullestDisk } from '../shared/diskFormat.ts';
import { fmtUptime } from '../shared/format.ts';
import { formatLabelDriftText } from '../shared/labelDrift.ts';
import { normName } from '../shared/normalize.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { VM_VENDOR_LABELS } from '../shared/vmVendor.ts';
import {
  buildTechnicalHint,
  formatDiskStatus,
  formatIpConflictText,
  formatMloStatus,
  formatNodeSource,
  formatNodeStatus,
  formatPortStatus,
  formatReallocatedSectors,
  formatSmartStatus,
  formatSyntheticLinkLabel,
  formatWifiBand
} from './detailLabels.ts';

const HDD_WARN_TEMP = 48;
const WEAK_RSSI_DBM = -75;

export type FieldPusher = (
  k: string,
  v: string | number | null | undefined,
  critical?: boolean,
  rawHint?: string
) => void;

const DATE_FMT = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'medium' });

export function formatTimestampEs(epochSec: number): string {
  return DATE_FMT.format(epochSec * 1000);
}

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

export function pushVirtualizationFields(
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

function isSmartBad(smartStatus: string | undefined): boolean {
  return smartStatus !== undefined && smartStatus !== 'ok' && smartStatus !== 'functional';
}

function isTempHot(tempC: number | null | undefined): boolean {
  return tempC !== null && tempC !== undefined && tempC >= HDD_WARN_TEMP;
}

function pushNvrSmartFields(node: Extract<TopologyNode, { type: 'nvr' }>, push: FieldPusher): void {
  if (node.cameras_total !== null && node.cameras_total !== undefined) {
    const dropped = node.cameras_dropped_count ?? 0;
    const extra = dropped > 0 ? ` (${dropped} caída(s))` : '';
    push('Cámaras', `${node.cameras_online ?? 0}/${node.cameras_total} en línea${extra}`, true);
  }
  for (const d of node.details?.drives ?? []) {
    const smartParts: string[] = [];
    let smartHint: string | undefined;
    if (d.smart_status) {
      const smartLabel = formatSmartStatus(d.smart_status);
      smartParts.push(smartLabel);
      smartHint = buildTechnicalHint(d.smart_status, smartLabel);
    }
    if (d.temp_c !== null && d.temp_c !== undefined) smartParts.push(`${d.temp_c} °C`);
    if (d.power_on_days !== null && d.power_on_days !== undefined)
      smartParts.push(`${d.power_on_days}d`);
    if (d.power_on_hours !== null && d.power_on_hours !== undefined)
      smartParts.push(`${d.power_on_hours}h`);
    const hasRealloc =
      d.reallocated_sectors !== null &&
      d.reallocated_sectors !== undefined &&
      d.reallocated_sectors > 0;
    if (hasRealloc) smartParts.push(formatReallocatedSectors(d.reallocated_sectors));
    if (smartParts.length) {
      push(
        `SMART HDD ${d.id}`,
        smartParts.join(' · '),
        isSmartBad(d.smart_status) || hasRealloc || isTempHot(d.temp_c),
        smartHint
      );
    }
  }
}

function pushDiskFields(node: TopologyNode, push: FieldPusher): void {
  for (const d of node.hdd?.disks ?? []) {
    const parts: string[] = [];
    const hints: string[] = [];
    if (d.status) {
      const statusLabel = formatDiskStatus(d.status);
      parts.push(statusLabel);
      const hint = buildTechnicalHint(d.status, statusLabel);
      if (hint) hints.push(hint);
    }
    if (d.temp_c !== null && d.temp_c !== undefined) parts.push(`${d.temp_c} °C`);
    if (d.smart_status && d.smart_status !== d.status) {
      const smartLabel = formatSmartStatus(d.smart_status);
      parts.push(`SMART ${smartLabel}`);
      const hint = buildTechnicalHint(d.smart_status, smartLabel);
      if (hint) hints.push(hint);
    }
    if (parts.length) {
      const isBad =
        (d.status !== undefined && d.status !== 'ok') ||
        isSmartBad(d.smart_status) ||
        isTempHot(d.temp_c);
      push(
        `HDD ${d.id}`,
        parts.join(' · '),
        isBad,
        hints.length > 0 ? hints.join(' | ') : undefined
      );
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

const VMFS_UUID_RE = /^\/?vmfs\/volumes\/[0-9a-f-]{16,}$/i;
const MAX_DISK_LABEL_LEN = 20;
const TRUNCATED_DISK_LABEL_LEN = 17;

function formatShortDiskLabel(rawName: string): string {
  const cleaned = cleanDiskName(rawName);
  if (!cleaned) return '';
  if (VMFS_UUID_RE.test(cleaned)) return 'VMFS';
  return cleaned.length > MAX_DISK_LABEL_LEN
    ? `${cleaned.slice(0, TRUNCATED_DISK_LABEL_LEN)}…`
    : cleaned;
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
  const cleaned = fd?.name ? formatShortDiskLabel(fd.name) : '';
  const dName = cleaned ? ` (${cleaned})` : '';
  const freeVal =
    fd?.free_gb !== null && fd?.free_gb !== undefined ? ` · ${fmtGb(fd.free_gb)} libres` : '';
  push(`Disco${dName}`, `${node.storage_used_pct}% usado${freeVal}`, true);
}

export function pushMetricFields(node: TopologyNode, push: FieldPusher): void {
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) push('CPU', `${node.cpu_pct}%`, true);
  if (node.load_avg) push('Carga (1/5/15m)', node.load_avg);
  pushRamField(node, push);
  if (node.temp_c !== null && node.temp_c !== undefined) push('Temp', `${node.temp_c} °C`, true);
  if (node.fan_rpm !== null && node.fan_rpm !== undefined)
    push('Ventilador', `${node.fan_rpm} RPM`, true);
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp !== null && hddTemp !== undefined) push('Temp HDD', `${hddTemp} °C`, true);
  if (node.hdd?.status) {
    const hddLabel = formatDiskStatus(node.hdd.status);
    push('Estado HDD', hddLabel, true, buildTechnicalHint(node.hdd.status, hddLabel));
  }
  pushDiskFields(node, push);
  if (node.uptime_sec !== null && node.uptime_sec !== undefined)
    push('Tiempo activo', fmtUptime(node.uptime_sec), true);
  if (node.type === 'switch' && node.ports_total !== null && node.ports_total !== undefined) {
    push('Puertos', `${node.ports_up ?? 0}/${node.ports_total} activos`, true);
  }
  pushStorageField(node, push);
  if (node.type === 'ap' && node.details?.mlo) {
    push('MLO', formatMloStatus(node.details.mlo));
  }
  if (node.sys_descr) push('Sistema', node.sys_descr);
}

export function pushLinkAndWifiFields(
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  push: FieldPusher
): void {
  if (linkInfo?.label) {
    const displayLabel = formatSyntheticLinkLabel(linkInfo.label);
    push('Enlace', displayLabel, false, buildTechnicalHint(linkInfo.label, displayLabel));
  }
  if (node.anchored_port) {
    const ap = node.anchored_port;
    const statusLabel = formatPortStatus(ap.port_status);
    push(
      'Puerto anclado',
      `${ap.port_label} (${statusLabel})`,
      false,
      buildTechnicalHint(ap.port_status, statusLabel)
    );
  }
  if (
    (linkInfo?.rx_mbps !== null && linkInfo?.rx_mbps !== undefined) ||
    (linkInfo?.tx_mbps !== null && linkInfo?.tx_mbps !== undefined)
  ) {
    push('Tráfico', `${linkInfo.rx_mbps ?? 0} / ${linkInfo.tx_mbps ?? 0} Mbps`);
  }
  if (node.type === 'wifi_client' || node.type === 'host') {
    if (node.band) {
      const bandLabel = formatWifiBand(node.band);
      push(
        'Banda',
        bandLabel,
        node.type === 'wifi_client',
        buildTechnicalHint(node.band, bandLabel)
      );
    }
    if (node.rssi !== null && node.rssi !== undefined) {
      push('Señal', `${node.rssi} dBm`, node.type === 'wifi_client' || node.rssi <= WEAK_RSSI_DBM);
    }
    if (node.tx_rate_mbps !== null && node.tx_rate_mbps !== undefined) {
      push('Velocidad TX/RX', `${node.tx_rate_mbps} / ${node.rx_rate_mbps ?? '-'} Mbps`);
    }
  }
}

function formatIpConflictsSummary(conflicts: NonNullable<TopologyNode['ip_conflicts']>): string {
  return conflicts.map(formatIpConflictText).join(' · ');
}

function pushNetworkFields(node: TopologyNode, push: FieldPusher): void {
  if (node.zone === 'public') push('Zona', 'Pública / DMZ', true);
  push('IP', node.ip, true);
  if (node.all_ips && node.all_ips.length > 1) {
    push('Otras IPs', node.all_ips.filter((x) => x !== node.ip).join(', '));
  }
  push('MAC', node.mac);
  if (node.linked_macs?.length) push('MACs vinculadas', node.linked_macs.join(', '));
  if (node.serial_number) push('Número de serie', node.serial_number);
  if (node.ip_conflicts?.length) {
    push('Conflicto de IP', formatIpConflictsSummary(node.ip_conflicts), true);
  }
  if (node.last_seen_ts) push('Última vez visto', formatTimestampEs(node.last_seen_ts));
  if (node.delete_at_ts) push('Eliminación programada', formatTimestampEs(node.delete_at_ts));
  if (node.vendor) push('Fabricante', node.vendor, true);
}

function pushHostDescriptionField(node: TopologyNode, push: FieldPusher): void {
  if (node.host_description_present !== true && !node.host_description) return;
  const actual = (node.host_description ?? '').trim();
  if (node.host_description_changed === true && node.approved_host_description) {
    push(
      'Descripción del equipo',
      `"${actual || '(vacía)'}" (esperada: "${node.approved_host_description}")`,
      true
    );
  } else if (actual) {
    push('Descripción del equipo', actual);
  }
}

function pushPassiveIdentityFields(node: TopologyNode, push: FieldPusher): void {
  if (node.sys_contact) push('Contacto (SNMP)', node.sys_contact);
  if (node.passive_names?.length) push('Nombres pasivos', node.passive_names.join(' · '));
  if (node.dhcp_fingerprint) {
    const fpParts: string[] = [];
    if (node.dhcp_fingerprint.option60) fpParts.push(node.dhcp_fingerprint.option60);
    if (node.dhcp_fingerprint.option55.length > 0) {
      fpParts.push(`Opt55: ${node.dhcp_fingerprint.option55.join(',')}`);
    }
    if (fpParts.length > 0) push('Huella DHCP', fpParts.join(' · '));
  }
  if (node.last_sensor_seen_ts) {
    push('Último evento sensor', formatTimestampEs(node.last_sensor_seen_ts));
  }
}

export function pushIdentityFields(node: TopologyNode, push: FieldPusher): void {
  push('Nombre', node.name, true);
  const curName = normName(node.name);
  if (node.host_name && normName(node.host_name) !== curName) {
    push('Nombre del equipo', node.host_name, true);
  }
  if (node.label_drift) push('Etiqueta puerto', formatLabelDriftText(node.label_drift), true);
  if (node.custom_name) push('Nombre local', node.custom_name, true);
  if (node.location_path) push('Ubicación', node.location_path, true);
  if (
    node.router_comment &&
    normName(node.router_comment) !== curName &&
    normName(node.router_comment) !== normName(node.host_name)
  ) {
    push('Nombre en router', node.router_comment, true);
  }
  if (node.type === 'hub') pushHubFields(node, push);
  if (node.is_hypervisor) push('Rol', 'Hipervisor (SNMP)', true);
  if (node.uplink_ports && node.uplink_ports.length > 1) {
    push('Puertos uplink', node.uplink_ports.join(' · '), true);
  }
  if (node.status !== undefined) {
    const statusLabel = formatNodeStatus(node.status);
    push('Estado', statusLabel, node.status !== 'up', buildTechnicalHint(node.status, statusLabel));
  }
  if (node.type !== 'hub') pushNetworkFields(node, push);
  if (node.source) {
    const sourceLabel = formatNodeSource(node.source);
    push('Fuente', sourceLabel, false, buildTechnicalHint(node.source, sourceLabel));
  }
  if (node.model) push('Modelo', node.model);
  if (node.firmware_version) push('Firmware', node.firmware_version);
  pushHostDescriptionField(node, push);
  pushPassiveIdentityFields(node, push);
}
