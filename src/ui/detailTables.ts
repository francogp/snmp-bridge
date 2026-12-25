/**
 * Table section builders for the topology node detail panel.
 */
import { cleanDiskName, fmtGb } from '../shared/diskFormat.ts';
import type { TopologyNode } from '../shared/types.ts';
import {
  buildTechnicalHint,
  formatCameraStatus,
  formatDiskStatus,
  formatDuplex,
  formatPortStatus,
  formatSmartStatus,
  isHealthyDiskStatus,
  isHealthySmartStatus
} from './detailLabels.ts';
import { QUEUE_MAX_DEPTH } from './gauges.ts';
import { hEl } from './svgDom.ts';

const MB_PER_GB = 1024;
const SLOW_PORT_MBPS = 1000;
const DISK_WARN_PCT = 80;
const DISK_CRIT_PCT = 90;
const MODEL_MAX_LEN = 20;
const VOL_LABEL_MAX_LEN = 26;

function createDetailTable(headers: readonly string[]): HTMLTableElement {
  const tbl = hEl('table', 'sb-dp-table');
  const hr = hEl('tr');
  for (const t of headers) hr.appendChild(hEl('th', '', t));
  tbl.appendChild(hr);
  return tbl;
}

function createBadgeCell(badgeClass: string, text: string, title?: string): HTMLTableCellElement {
  const td = hEl('td');
  const badge = hEl('span', `sb-badge ${badgeClass}`, text);
  if (title) badge.title = title;
  td.appendChild(badge);
  return td;
}

function createDiskStatusCell(status: string | null | undefined): HTMLTableCellElement {
  const statusText = status ? formatDiskStatus(status) : '-';
  return createBadgeCell(
    isHealthyDiskStatus(status) ? 'sb-up' : 'sb-err',
    statusText,
    buildTechnicalHint(status, statusText)
  );
}

function createDiskTempCell(tempC: number | null | undefined): HTMLTableCellElement {
  return hEl('td', '', tempC !== null && tempC !== undefined ? `${tempC}°C` : '-');
}

function createSmartCell(smartStatus: string | undefined): HTMLTableCellElement {
  if (!smartStatus) return hEl('td', '', '-');
  const label = formatSmartStatus(smartStatus);
  return createBadgeCell(
    isHealthySmartStatus(smartStatus) ? 'sb-up' : 'sb-err',
    label,
    buildTechnicalHint(smartStatus, label)
  );
}

function formatRatePair(rx: number | null | undefined, tx: number | null | undefined): string {
  return (rx !== null && rx !== undefined) || (tx !== null && tx !== undefined)
    ? `${rx ?? 0}/${tx ?? 0}`
    : '-';
}

function formatDrivePowerOn(
  days: number | null | undefined,
  hours: number | null | undefined
): string {
  const hasDays = days !== null && days !== undefined;
  const hasHours = hours !== null && hours !== undefined;
  if (hasDays) return hasHours ? `${days}d (${hours}h)` : `${days}d`;
  return hasHours ? `${hours}h` : '-';
}

function appendNvrDrives(
  panel: HTMLElement,
  drives: NonNullable<NonNullable<Extract<TopologyNode, { type: 'nvr' }>['details']>['drives']>
): void {
  if (!drives.length) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Discos HDD'));
  const tbl = createDetailTable(['ID', 'Estado', 'Temp', 'Uso', 'SMART', 'Capacidad']);
  for (const d of drives) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', d.id));
    tr.appendChild(createDiskStatusCell(d.status));
    tr.appendChild(createDiskTempCell(d.temp_c));
    tr.appendChild(hEl('td', '', formatDrivePowerOn(d.power_on_days, d.power_on_hours)));
    tr.appendChild(createSmartCell(d.smart_status));
    const cap =
      d.capacity_mb !== null && d.capacity_mb !== undefined
        ? `${Math.round(d.capacity_mb / MB_PER_GB)} GB`
        : '-';
    tr.appendChild(hEl('td', '', cap));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendNvrCameras(panel: HTMLElement, node: Extract<TopologyNode, { type: 'nvr' }>): void {
  const cams = node.details?.cameras ?? [];
  if (!cams.length) return;
  panel.appendChild(
    hEl(
      'div',
      'sb-dp-sec',
      `Cámaras (${node.cameras_online ?? 0}/${node.cameras_total ?? cams.length})`
    )
  );
  const tbl = createDetailTable(['Canal', 'Nombre', 'IP', 'Estado']);
  for (const c of cams) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', c.label));
    tr.appendChild(hEl('td', '', c.name ?? '-'));
    tr.appendChild(hEl('td', '', c.ip ?? '-'));
    const cls = c.online ? 'sb-up' : c.dropped ? 'sb-drop' : 'sb-down';
    tr.appendChild(
      createBadgeCell(cls, formatCameraStatus({ online: c.online, dropped: c.dropped }))
    );
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendNvrSections(panel: HTMLElement, node: Extract<TopologyNode, { type: 'nvr' }>): void {
  appendNvrDrives(panel, node.details?.drives ?? []);
  appendNvrCameras(panel, node);
}

function appendSwitchPorts(
  panel: HTMLElement,
  node: Extract<TopologyNode, { type: 'switch' }>
): void {
  const ports = node.details?.ports;
  if (!ports) return;
  panel.appendChild(
    hEl(
      'div',
      'sb-dp-sec',
      `Puertos (${node.ports_up ?? 0}/${node.ports_total ?? ports.length} activos)`
    )
  );
  const tbl = createDetailTable(['Puerto', 'Estado', 'Vel.', 'RX/TX Mbps']);
  for (const p of ports) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', p.display ?? p.port));
    const pLabel = formatPortStatus(p.status, p.is_uplink);
    tr.appendChild(
      createBadgeCell(
        p.status === 'up' ? 'sb-up' : 'sb-down',
        pLabel,
        p.is_uplink ? undefined : buildTechnicalHint(p.status, pLabel)
      )
    );
    tr.appendChild(hEl('td', '', p.speed_mbps ? `${p.speed_mbps}` : '-'));
    tr.appendChild(hEl('td', '', formatRatePair(p.rx_mbps, p.tx_mbps)));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendRouterInterfaces(
  panel: HTMLElement,
  node: Extract<TopologyNode, { type: 'router' }>
): void {
  const interfaces = node.details?.interfaces;
  if (!interfaces) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Interfaces'));
  const tbl = createDetailTable(['Interfaz', 'Estado', 'RX/TX Mbps']);
  for (const it of interfaces) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', it.name));
    const itLabel = formatPortStatus(it.status);
    tr.appendChild(
      createBadgeCell(
        it.status === 'up' ? 'sb-up' : 'sb-down',
        itLabel,
        buildTechnicalHint(it.status, itLabel)
      )
    );
    tr.appendChild(hEl('td', '', formatRatePair(it.rx_mbps, it.tx_mbps)));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

const QUEUE_TABLE_INDENT_PX = 14;

function appendRouterQueues(
  panel: HTMLElement,
  node: Extract<TopologyNode, { type: 'router' }>
): void {
  const queues = node.queues;
  if (!queues?.length) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Colas'));
  const tbl = createDetailTable(['Cola', 'RX/TX Mbps', 'Paquetes (IN/OUT)', 'En cola (IN/OUT)']);
  for (const q of queues) {
    const tr = hEl('tr', q.disabled || q.invalid ? 'sb-queue-inactive' : '');
    const depth = Math.max(0, Math.min(QUEUE_MAX_DEPTH, q.depth ?? 0));
    const flags = `${q.disabled ? 'X' : ''}${q.invalid ? 'I' : ''}`;
    const label = flags ? `${q.name} [${flags}]` : q.name;
    const nameTd = hEl('td', '', label);
    if (depth > 0) {
      nameTd.style.paddingLeft = `${String(depth * QUEUE_TABLE_INDENT_PX)}px`;
    }
    tr.appendChild(nameTd);
    tr.appendChild(hEl('td', '', formatRatePair(q.rx_mbps, q.tx_mbps)));
    tr.appendChild(hEl('td', '', formatRatePair(q.packets_in, q.packets_out)));
    tr.appendChild(hEl('td', '', formatRatePair(q.queues_in, q.queues_out)));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendApPorts(panel: HTMLElement, node: Extract<TopologyNode, { type: 'ap' }>): void {
  const ports = node.details?.ports;
  if (!ports?.length) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Puertos Ethernet'));
  const tbl = createDetailTable(['Puerto', 'Estado', 'Vel.', 'Dúplex']);
  for (const p of ports) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', p.port));
    const isSlow =
      p.status === 'up' &&
      p.speed_mbps !== null &&
      p.speed_mbps !== undefined &&
      p.speed_mbps < SLOW_PORT_MBPS;
    const cls = p.status === 'up' ? (isSlow ? 'sb-drop' : 'sb-up') : 'sb-down';
    const pLabel = formatPortStatus(p.status);
    tr.appendChild(createBadgeCell(cls, pLabel, buildTechnicalHint(p.status, pLabel)));
    tr.appendChild(hEl('td', '', p.speed_mbps ? `${p.speed_mbps}M` : '-'));
    const duplexText = p.duplex ? formatDuplex(p.duplex) : '-';
    const duplexTd = hEl('td', '', duplexText);
    const duplexHint = buildTechnicalHint(p.duplex, duplexText);
    if (duplexHint) duplexTd.title = duplexHint;
    tr.appendChild(duplexTd);
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendHddSection(panel: HTMLElement, node: TopologyNode): void {
  const disks = node.hdd?.disks;
  if (!disks?.length) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Discos HDD'));
  const tbl = createDetailTable(['ID', 'Modelo', 'Temp', 'Estado', 'SMART']);
  for (const d of disks) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', d.id || '-'));
    const mdl = d.model ?? '-';
    tr.appendChild(
      hEl('td', '', mdl.length > MODEL_MAX_LEN ? `${mdl.slice(0, MODEL_MAX_LEN - 1)}…` : mdl)
    );
    tr.appendChild(createDiskTempCell(d.temp_c));
    tr.appendChild(createDiskStatusCell(d.status));
    tr.appendChild(createSmartCell(d.smart_status));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendStorageSection(panel: HTMLElement, node: TopologyNode): void {
  if (!node.storage?.length) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Almacenamiento'));
  const tbl = createDetailTable(['Volumen', 'Libre / Total', '%']);
  for (const d of node.storage) {
    const tr = hEl('tr');
    const name = cleanDiskName(d.name);
    const label = d.fs ? `${name} (${d.fs})` : name;
    tr.appendChild(
      hEl(
        'td',
        '',
        label.length > VOL_LABEL_MAX_LEN ? `${label.slice(0, VOL_LABEL_MAX_LEN - 1)}…` : label
      )
    );
    tr.appendChild(hEl('td', '', `${fmtGb(d.free_gb)} / ${fmtGb(d.total_gb)}`));
    const cls =
      d.used_pct >= DISK_CRIT_PCT ? 'sb-err' : d.used_pct >= DISK_WARN_PCT ? 'sb-drop' : 'sb-up';
    tr.appendChild(createBadgeCell(cls, `${d.used_pct}%`));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

export function appendDetailSections(panel: HTMLElement, node: TopologyNode): void {
  if (node.type === 'nvr' && node.details) appendNvrSections(panel, node);
  else if (node.type === 'switch') appendSwitchPorts(panel, node);
  else if (node.type === 'router') {
    appendRouterInterfaces(panel, node);
    appendRouterQueues(panel, node);
  } else if (node.type === 'ap') appendApPorts(panel, node);
  appendHddSection(panel, node);
  appendStorageSection(panel, node);
}
