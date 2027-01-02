/**
 * Table section builders for the topology node detail panel.
 */
import { resolveDeviceKind } from '../shared/deviceKindResolver.ts';
import { cleanDiskName, fmtGb } from '../shared/diskFormat.ts';
import {
  DEFAULT_THRESHOLDS,
  resolveThresholdsForKind,
  type ThresholdsConfig
} from '../shared/thresholds.ts';
import {
  isReceptacleFull,
  type PortQualityMetrics,
  PRINTER_PRIMARY_INK_COLORS,
  type PrinterSupply,
  resolvePrinterTotalPages,
  type TopologyNode
} from '../shared/types.ts';
import {
  buildTechnicalHint,
  formatCameraStatus,
  formatDiskStatus,
  formatDuplex,
  formatPortHealthCell,
  formatPortStatus,
  formatPrinterAlertSeverity,
  formatPrinterCoverStatus,
  formatPrinterErrorFlag,
  formatPrinterHrStatus,
  formatPrinterInkColor,
  formatPrinterSupplyBadgeState,
  formatPrinterSupplyKind,
  formatPrinterSupplyState,
  formatSmartStatus,
  isHealthyDiskStatus,
  isHealthySmartStatus
} from './detailLabels.ts';
import { QUEUE_MAX_DEPTH } from './gauges.ts';
import { hEl } from './svgDom.ts';

const MB_PER_GB = 1024;
const BYTES_PER_KB = 1024;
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

function createPortHealthCell(quality?: PortQualityMetrics): HTMLTableCellElement {
  const health = formatPortHealthCell(quality);
  const td = hEl('td');
  const badgeCls =
    health.level === 'crit'
      ? 'sb-lq-badge sb-lq-badge--crit'
      : health.level === 'warn'
        ? 'sb-lq-badge sb-lq-badge--warn'
        : 'sb-lq-badge';
  const badge = hEl('span', badgeCls, health.text);
  if (health.tooltip) badge.title = health.tooltip;
  td.appendChild(badge);
  return td;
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
  const tbl = createDetailTable(['Puerto', 'Estado', 'Vel.', 'RX/TX Mbps', 'Salud']);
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
    const speedCell = hEl(
      'td',
      p.speed_mbps && p.speed_mbps < SLOW_PORT_MBPS && !p.is_uplink ? 'sb-port-slow' : '',
      p.speed_mbps ? `${p.speed_mbps}` : '-'
    );
    tr.appendChild(speedCell);
    tr.appendChild(hEl('td', '', formatRatePair(p.rx_mbps, p.tx_mbps)));
    tr.appendChild(createPortHealthCell(p.quality));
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
  const tbl = createDetailTable(['Interfaz', 'Estado', 'RX/TX Mbps', 'Salud']);
  for (const it of interfaces) {
    const tr = hEl('tr');
    const ifLabel = it.alias?.trim() ? `${it.name} (${it.alias.trim()})` : it.name;
    tr.appendChild(hEl('td', '', ifLabel));
    const itLabel = formatPortStatus(it.status);
    tr.appendChild(
      createBadgeCell(
        it.status === 'up' ? 'sb-up' : 'sb-down',
        itLabel,
        buildTechnicalHint(it.status, itLabel)
      )
    );
    tr.appendChild(hEl('td', '', formatRatePair(it.rx_mbps, it.tx_mbps)));
    tr.appendChild(createPortHealthCell(it.quality));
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

function formatPrinterBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes >= BYTES_PER_KB * BYTES_PER_KB * BYTES_PER_KB) {
    return `${(bytes / (BYTES_PER_KB * BYTES_PER_KB * BYTES_PER_KB)).toFixed(2)} GB`;
  }
  if (bytes >= BYTES_PER_KB * BYTES_PER_KB) {
    return `${(bytes / (BYTES_PER_KB * BYTES_PER_KB)).toFixed(1)} MB`;
  }
  if (bytes >= BYTES_PER_KB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  return `${String(bytes)} B`;
}

function supplyBadgeClass(
  supply: PrinterSupply,
  warnPct: number,
  critPct: number
): 'sb-up' | 'sb-drop' | 'sb-err' {
  if (supply.supply_class === 'receptacle') {
    return isReceptacleFull(supply) ? 'sb-err' : 'sb-up';
  }
  if (supply.state === 'empty') return 'sb-err';
  if (supply.level_pct !== null) {
    if (supply.level_pct <= critPct) return 'sb-err';
    if (supply.level_pct <= warnPct) return 'sb-drop';
  }
  return 'sb-up';
}

function appendPrinterSummary(
  panel: HTMLElement,
  node: TopologyNode,
  p: NonNullable<TopologyNode['printer']>,
  onOpenHistory?: (node: TopologyNode) => void
): void {
  const head = hEl('div', 'sb-dp-section-head');
  head.appendChild(hEl('h4', '', 'Impresora'));
  if (onOpenHistory) {
    const btn = hEl('button', 'sb-btn sb-dp-hist-btn', 'Ver histórico');
    btn.type = 'button';
    btn.onclick = (): void => {
      onOpenHistory(node);
    };
    head.appendChild(btn);
  }
  panel.appendChild(head);

  const summary = createDetailTable(['Campo', 'Valor']);
  const addRow = (label: string, val: string | null, title?: string): void => {
    if (val === null || val === '') return;
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', label));
    const td = hEl('td', '', val);
    if (title) td.title = title;
    tr.appendChild(td);
    summary.appendChild(tr);
  };
  const statusLabel = formatPrinterHrStatus(p.hr_status);
  addRow('Estado', statusLabel, buildTechnicalHint(p.hr_status, statusLabel));
  if (p.display_text) addRow('Pantalla', p.display_text);
  if (p.error_flags.length > 0) {
    addRow(
      'Indicadores activos',
      p.error_flags.map((f) => formatPrinterErrorFlag(f)).join(' · '),
      p.error_flags.join(', ')
    );
  }
  const totalPages = resolvePrinterTotalPages(p);
  if (totalPages !== null) addRow('Páginas totales', totalPages.toLocaleString('es-AR'));
  appendBrotherSummaryRows(p, addRow);
  if (p.net_rx_bytes !== null || p.net_tx_bytes !== null) {
    addRow(
      'Tráfico de red',
      `RX ${formatPrinterBytes(p.net_rx_bytes)} · TX ${formatPrinterBytes(p.net_tx_bytes)}`
    );
  }
  if (p.languages.length > 0) addRow('Lenguajes (PDL)', p.languages.join(', '));
  panel.appendChild(summary);
}

function formatMetricPairs(pairs: ReadonlyArray<readonly [string, number | null]>): string | null {
  const parts: string[] = [];
  for (const [label, value] of pairs) {
    if (value !== null) parts.push(`${label} ${value.toLocaleString('es-AR')}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function appendBrotherSummaryRows(
  p: NonNullable<TopologyNode['printer']>,
  addRow: (label: string, val: string | null, title?: string) => void
): void {
  const b = p.brother?.pages_breakdown;
  if (b) {
    addRow(
      'Desglose páginas',
      formatMetricPairs([
        ['Color', b.color],
        ['B&N', b.bw]
      ])
    );
    addRow(
      'Tamaños',
      formatMetricPairs([
        ['A4/Carta', b.a4_letter],
        ['10x15', b.photo_10x15]
      ])
    );
  }
  const j = p.brother?.job_breakdown;
  if (j) {
    addRow(
      'Trabajos',
      formatMetricPairs([
        ['Impresión', j.print_total],
        ['Copia', j.copy_total]
      ])
    );
  }
  const sc = p.brother?.scan_counts;
  if (sc) {
    addRow(
      'Escaneos',
      formatMetricPairs([
        ['Cama plana', sc.flatbed],
        ['ADF/Págs', sc.adf_or_page_count]
      ])
    );
  }
  const rf = p.brother?.refill_counts;
  if (rf) {
    addRow(
      'Recargas',
      formatMetricPairs(PRINTER_PRIMARY_INK_COLORS.map((c) => [formatPrinterInkColor(c), rf[c]]))
    );
  }
}

function buildSupplyLevelCell(
  s: PrinterSupply,
  cls: 'sb-up' | 'sb-drop' | 'sb-err',
  stateLabel: string
): HTMLTableCellElement {
  const barTd = hEl('td');
  if (s.level_pct !== null) {
    const wrap = hEl('div', 'sb-prn-bar-wrap');
    const fill = hEl('div', 'sb-prn-bar-fill');
    fill.classList.add(cls);
    fill.style.width = `${String(Math.min(100, Math.max(0, s.level_pct)))}%`;
    wrap.appendChild(fill);
    barTd.append(wrap, hEl('span', 'sb-prn-bar-lbl', `${String(s.level_pct)}%`));
  } else {
    barTd.textContent = 'Sin sensor %';
    barTd.title = buildTechnicalHint(s.state, stateLabel) ?? s.state;
  }
  return barTd;
}

function appendSupplyRow(
  tbl: HTMLTableElement,
  s: PrinterSupply,
  warnPct: number,
  critPct: number
): void {
  const tr = hEl('tr');
  tr.appendChild(hEl('td', '', s.name));
  const kindLabel =
    s.color !== 'other'
      ? `${formatPrinterSupplyKind(s.kind)} · ${formatPrinterInkColor(s.color)}`
      : formatPrinterSupplyKind(s.kind);
  const kindTd = hEl('td', '', kindLabel);
  kindTd.title = buildTechnicalHint(`${s.kind}:${s.color}`, kindLabel) ?? `${s.kind}:${s.color}`;
  tr.appendChild(kindTd);
  const cls = supplyBadgeClass(s, warnPct, critPct);
  const stateLabel = formatPrinterSupplyState(s.state);
  const badgeText = formatPrinterSupplyBadgeState(s);
  tr.appendChild(buildSupplyLevelCell(s, cls, stateLabel));
  tr.appendChild(createBadgeCell(cls, badgeText, buildTechnicalHint(s.state, badgeText)));
  tbl.appendChild(tr);
}

function appendBrotherInkTankRows(
  tbl: HTMLTableElement,
  brother: NonNullable<TopologyNode['printer']>['brother']
): void {
  if (!brother) return;
  for (const color of PRINTER_PRIMARY_INK_COLORS) {
    const ok = brother.ink_ok_by_color[color];
    if (ok === undefined) continue;
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', `Sensor tanque ${formatPrinterInkColor(color)}`));
    tr.appendChild(hEl('td', '', 'Tinta'));
    tr.appendChild(hEl('td', '', 'Binario'));
    tr.appendChild(createBadgeCell(ok ? 'sb-up' : 'sb-err', ok ? 'OK' : 'Agotado'));
    tbl.appendChild(tr);
  }
}

function appendPrinterSupplies(
  panel: HTMLElement,
  p: NonNullable<TopologyNode['printer']>,
  warnPct: number,
  critPct: number
): void {
  if (
    p.supplies.length === 0 &&
    !(p.brother && Object.keys(p.brother.ink_ok_by_color).length > 0)
  ) {
    return;
  }
  panel.appendChild(hEl('h4', '', 'Consumibles'));
  const tbl = createDetailTable(['Consumible', 'Tipo', 'Nivel', 'Estado']);
  for (const s of p.supplies) appendSupplyRow(tbl, s, warnPct, critPct);
  appendBrotherInkTankRows(tbl, p.brother);
  panel.appendChild(tbl);
}

function appendPrinterTrays(panel: HTMLElement, p: NonNullable<TopologyNode['printer']>): void {
  const allTrays = [
    ...p.input_trays.map((t) => ({ dir: 'Entrada', tray: t })),
    ...p.output_trays.map((t) => ({ dir: 'Salida', tray: t }))
  ];
  if (allTrays.length === 0) return;
  panel.appendChild(hEl('h4', '', 'Bandejas'));
  const tbl = createDetailTable(['Bandeja', 'Tipo', 'Papel', 'Capacidad']);
  for (const { dir, tray } of allTrays) {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', tray.name));
    tr.appendChild(hEl('td', '', dir));
    tr.appendChild(hEl('td', '', tray.media_name ?? '—'));
    const cap =
      tray.max_capacity !== null && tray.max_capacity > 0
        ? tray.current_or_remaining !== null && tray.current_or_remaining >= 0
          ? `${String(tray.current_or_remaining)} / ${String(tray.max_capacity)}`
          : String(tray.max_capacity)
        : '—';
    tr.appendChild(hEl('td', '', cap));
    tbl.appendChild(tr);
  }
  panel.appendChild(tbl);
}

function appendPrinterCoversAndAlerts(
  panel: HTMLElement,
  p: NonNullable<TopologyNode['printer']>
): void {
  if (p.covers.length > 0) {
    panel.appendChild(hEl('h4', '', 'Cubiertas'));
    const tbl = createDetailTable(['Cubierta', 'Estado']);
    for (const c of p.covers) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', c.descr));
      const isOpen = c.status === 'open' || c.status === 'interlockOpen';
      tr.appendChild(
        createBadgeCell(
          isOpen ? 'sb-err' : 'sb-up',
          formatPrinterCoverStatus(c.status),
          buildTechnicalHint(c.status, formatPrinterCoverStatus(c.status))
        )
      );
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  }
  if (p.alerts.length > 0) {
    panel.appendChild(hEl('h4', '', 'Alertas activas RFC 3805'));
    const tbl = createDetailTable(['Severidad', 'Descripción']);
    for (const a of p.alerts) {
      const tr = hEl('tr');
      const cls =
        a.severity === 'critical'
          ? 'sb-err'
          : a.severity === 'warning' || a.severity === 'warningBinaryChangeEvent'
            ? 'sb-drop'
            : 'sb-up';
      tr.appendChild(
        createBadgeCell(
          cls,
          formatPrinterAlertSeverity(a.severity),
          buildTechnicalHint(a.severity, formatPrinterAlertSeverity(a.severity))
        )
      );
      tr.appendChild(hEl('td', '', a.description || '—'));
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  }
  if (p.brother && p.brother.recent_errors.length > 0) {
    panel.appendChild(hEl('h4', '', 'Últimos errores Brother'));
    const tbl = createDetailTable(['Error', 'Página']);
    for (const e of p.brother.recent_errors) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', e.message));
      tr.appendChild(hEl('td', '', e.page !== null ? e.page.toLocaleString('es-AR') : '—'));
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  }
}

function appendPrinterSections(
  panel: HTMLElement,
  node: TopologyNode,
  onOpenHistory?: (node: TopologyNode) => void,
  thresholdsConfig?: ThresholdsConfig
): void {
  if (!('printer' in node) || !node.printer) return;
  const p = node.printer;
  const th = resolveThresholdsForKind(
    resolveDeviceKind(node),
    thresholdsConfig ?? DEFAULT_THRESHOLDS
  ).printer_supply;
  appendPrinterSummary(panel, node, p, onOpenHistory);
  appendPrinterSupplies(panel, p, th.warn, th.crit);
  appendPrinterTrays(panel, p);
  appendPrinterCoversAndAlerts(panel, p);
}

function appendHwBoardAndCpu(
  hw: NonNullable<TopologyNode['hardware']>,
  addRow: (comp: string, detail: string) => void
): void {
  if (hw.board) {
    const bParts = [hw.board.manufacturer, hw.board.product].filter(Boolean).join(' ');
    const biosParts = [hw.board.bios_vendor, hw.board.bios_version, hw.board.bios_date]
      .filter(Boolean)
      .join(' ');
    if (bParts) addRow('Placa madre', bParts);
    if (hw.board.serial) addRow('Serie placa', hw.board.serial);
    if (biosParts) addRow('BIOS', biosParts);
  }
  for (const cpu of hw.cpu ?? []) {
    const meta: string[] = [];
    if (cpu.cores !== null && cpu.cores !== undefined) {
      meta.push(
        cpu.threads !== null && cpu.threads !== undefined
          ? `${String(cpu.cores)}C/${String(cpu.threads)}T`
          : `${String(cpu.cores)}C`
      );
    }
    if (cpu.max_mhz !== null && cpu.max_mhz !== undefined) meta.push(`${String(cpu.max_mhz)} MHz`);
    addRow('CPU', meta.length > 0 ? `${cpu.model} (${meta.join(' · ')})` : cpu.model);
  }
}

function appendHwRamGpuDisks(
  hw: NonNullable<TopologyNode['hardware']>,
  addRow: (comp: string, detail: string) => void
): void {
  for (const ram of hw.ram_modules ?? []) {
    const parts = [`${String(ram.size_gb)} GB`];
    if (ram.type) parts.push(ram.type);
    if (ram.speed_mhz !== null && ram.speed_mhz !== undefined) {
      parts.push(`${String(ram.speed_mhz)} MHz`);
    }
    if (ram.manufacturer) parts.push(ram.manufacturer);
    if (ram.part_number) parts.push(ram.part_number);
    addRow(`RAM (${ram.slot})`, parts.join(' · '));
  }
  for (const gpu of hw.gpus ?? []) {
    const detail =
      gpu.vram_gb !== null && gpu.vram_gb !== undefined
        ? `${gpu.name} (${String(gpu.vram_gb)} GB)`
        : gpu.name;
    addRow('GPU', detail);
  }
  for (const disk of hw.disks ?? []) {
    const parts: string[] = [`${String(disk.size_gb)} GB`];
    if (disk.media_type) parts.push(disk.media_type);
    if (disk.bus) parts.push(disk.bus);
    if (disk.health) parts.push(disk.health);
    addRow('Disco físico', `${disk.model} (${parts.join(' · ')})`);
  }
}

function appendHardwareSection(panel: HTMLElement, node: TopologyNode): void {
  const hw = node.hardware;
  if (!hw) return;
  const hasAny =
    (hw.cpu?.length ?? 0) > 0 ||
    Boolean(hw.board) ||
    (hw.ram_modules?.length ?? 0) > 0 ||
    (hw.gpus?.length ?? 0) > 0 ||
    (hw.disks?.length ?? 0) > 0;
  if (!hasAny) return;
  panel.appendChild(hEl('div', 'sb-dp-sec', 'Hardware'));
  const tbl = createDetailTable(['Componente', 'Detalle']);
  const addRow = (comp: string, detail: string): void => {
    const tr = hEl('tr');
    tr.appendChild(hEl('td', '', comp));
    tr.appendChild(hEl('td', '', detail));
    tbl.appendChild(tr);
  };
  appendHwBoardAndCpu(hw, addRow);
  appendHwRamGpuDisks(hw, addRow);
  panel.appendChild(tbl);
}

export function appendDetailSections(
  panel: HTMLElement,
  node: TopologyNode,
  onOpenHistory?: (node: TopologyNode) => void,
  thresholdsConfig?: ThresholdsConfig
): void {
  if (node.type === 'nvr' && node.details) appendNvrSections(panel, node);
  else if (node.type === 'switch') appendSwitchPorts(panel, node);
  else if (node.type === 'router') {
    appendRouterInterfaces(panel, node);
    appendRouterQueues(panel, node);
  } else if (node.type === 'ap') appendApPorts(panel, node);
  appendPrinterSections(panel, node, onOpenHistory, thresholdsConfig);
  appendHardwareSection(panel, node);
  appendHddSection(panel, node);
  appendStorageSection(panel, node);
}
