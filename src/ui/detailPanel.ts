/**
 * Shared node field builder and side detail panel renderer (DOM-safe via textContent).
 */
import { cleanDiskName, fmtGb, fmtUptime, normName } from '../shared/format.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { fullestDisk, getNodeAlerts } from './gauges.ts';

export interface NodeField {
  readonly k: string;
  readonly v: string;
  readonly critical: boolean;
}

export function hEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const elem = document.createElement(tag);
  if (className) elem.className = className;
  if (text !== undefined) elem.textContent = text;
  return elem;
}

export function buildNodeFields(node: TopologyNode, linkInfo?: TopologyLink): NodeField[] {
  const fields: NodeField[] = [];
  const push = (k: string, v: string | number | null | undefined, critical = false): void => {
    if (v === undefined || v === null || v === '') return;
    fields.push({ k, v: String(v), critical });
  };
  const statusLabel = node.status === 'arp' ? 'En caché ARP, no confirmado' : node.status;
  push('Nombre', node.name, true);
  const curName = normName(node.name);
  if (node.real_name && normName(node.real_name) !== curName)
    push('Nombre real', node.real_name, true);
  if (node.custom_name) push('Personalizado', node.custom_name, true);
  if (
    node.alias &&
    normName(node.alias) !== curName &&
    normName(node.alias) !== normName(node.real_name)
  ) {
    push('Alias', node.alias, true);
  }
  if (node.type === 'hub') {
    const cls = node.classification;
    if (node.mac_count != null) push('MACs detectadas', node.mac_count, false);
    if (cls?.laa_count && cls.laa_count > 0) push('MACs LAA (virtuales)', cls.laa_count, false);
    if (cls?.cluster_count && cls.cluster_count >= 2)
      push('MACs en cluster /40', cls.cluster_count, false);
    if (cls?.vendors) {
      const vendorStr = Object.entries(cls.vendors)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} (${v})`)
        .join(', ');
      if (vendorStr) push('Fabricantes IEEE', vendorStr, false);
    }
    if (cls?.evidence?.length) push('Evidencia', cls.evidence.join(' · '), false);
    if (cls?.notes) push('Notas', cls.notes, false);
    push('IP', 'Sin IP', false);
    push('MAC', node.mac ?? '—', false);
  }
  push('Estado', statusLabel, node.status != null && node.status !== 'up');
  if (node.type !== 'hub') {
    if (node.zone === 'public') push('Zona', 'Pública / DMZ', true);
    push('IP', node.ip, true);
    if (node.all_ips && node.all_ips.length > 1) {
      push('Otras IPs', node.all_ips.filter((x) => x !== node.ip).join(', '), false);
    }
    push('MAC', node.mac, false);
    if (node.vendor) push('Fabricante', node.vendor, false);
  }
  push('Fuente', node.source, false);
  if (node.model) push('Modelo', node.model, false);
  if (node.firmware_version) push('Firmware', node.firmware_version, false);
  if (linkInfo?.label) push('Enlace', linkInfo.label, false);
  if (linkInfo?.rx_mbps != null || linkInfo?.tx_mbps != null) {
    push('Trafico', `${linkInfo.rx_mbps ?? 0} / ${linkInfo.tx_mbps ?? 0} Mbps`, false);
  }
  if (node.type === 'wifi_client' || node.type === 'host') {
    if (node.band) push('Banda', node.band, node.type === 'wifi_client');
    if (node.rssi != null)
      push('Senal', `${node.rssi} dBm`, node.type === 'wifi_client' || node.rssi <= -75);
    if (node.tx_rate_mbps != null)
      push('Link TX/RX', `${node.tx_rate_mbps} / ${node.rx_rate_mbps ?? '-'} Mbps`, false);
  }
  if (node.cpu_pct != null) push('CPU', `${node.cpu_pct}%`, true);
  if (node.mem_used_pct != null) {
    const memExtra =
      node.memory_used_mb != null && node.memory_avail_mb != null
        ? ` (${node.memory_used_mb} / ${node.memory_used_mb + node.memory_avail_mb} MB)`
        : '';
    push('RAM', `${node.mem_used_pct}%${memExtra}`, true);
  }
  if (node.temp_c != null) push('Temp', `${node.temp_c} °C`, true);
  if (node.fan_rpm != null) push('Ventilador', `${node.fan_rpm} RPM`, true);
  const hddTemp = node.hdd_temp_c ?? node.hdd?.temp_c;
  if (hddTemp != null) push('Temp HDD', `${hddTemp} °C`, true);
  if (node.hdd?.status) push('Estado HDD', node.hdd.status, true);
  for (const d of node.hdd?.disks ?? []) {
    const parts: string[] = [];
    if (d.status) parts.push(d.status);
    if (d.temp_c != null) parts.push(`${d.temp_c} °C`);
    if (d.smart_status && d.smart_status !== d.status) parts.push(`SMART ${d.smart_status}`);
    if (parts.length) {
      const isBad =
        (d.status != null && d.status !== 'ok') ||
        (d.smart_status != null && d.smart_status !== 'ok' && d.smart_status !== 'functional') ||
        (d.temp_c != null && d.temp_c >= 48);
      push(`HDD ${d.id}`, parts.join(' · '), isBad);
    }
  }
  if (node.type === 'nvr') {
    if (node.cameras_total != null) {
      const dropped = node.cameras_dropped_count ?? 0;
      const extra = dropped > 0 ? ` (${dropped} caida(s))` : '';
      push('Camaras', `${node.cameras_online ?? 0}/${node.cameras_total} online${extra}`, true);
    }
    for (const d of node.details?.drives ?? []) {
      const smartParts: string[] = [];
      if (d.smart_status) smartParts.push(d.smart_status);
      if (d.temp_c != null) smartParts.push(`${d.temp_c} °C`);
      if (d.power_on_days != null) smartParts.push(`${d.power_on_days}d`);
      if (d.power_on_hours != null) smartParts.push(`${d.power_on_hours}h`);
      if (d.reallocated_sectors != null && d.reallocated_sectors > 0)
        smartParts.push(`realloc=${d.reallocated_sectors}`);
      if (smartParts.length) {
        const isBad =
          (d.smart_status != null && d.smart_status !== 'ok' && d.smart_status !== 'functional') ||
          (d.reallocated_sectors != null && d.reallocated_sectors > 0) ||
          (d.temp_c != null && d.temp_c >= 48);
        push(`SMART HDD ${d.id}`, smartParts.join(' · '), isBad);
      }
    }
  }
  if (node.uptime_sec != null) push('Uptime', fmtUptime(node.uptime_sec), true);
  if (node.type === 'switch' && node.ports_total != null) {
    push('Puertos', `${node.ports_up ?? 0}/${node.ports_total} UP`, true);
  }
  if (node.storage_used_pct != null && node.type !== 'nvr') {
    const fd = fullestDisk(node);
    const cleaned = fd?.name ? cleanDiskName(fd.name) : '';
    const dName = cleaned ? ` (${cleaned})` : '';
    const freeVal = fd?.free_gb != null ? ` · ${fmtGb(fd.free_gb)} libres` : '';
    push(`Disco${dName}`, `${node.storage_used_pct}% usado${freeVal}`, true);
  }
  if (node.type === 'ap' && node.details?.mlo) {
    push(
      'MLO',
      `2.4G ${node.details.mlo.mlo_2g ? 'ON' : 'OFF'} · 5G ${node.details.mlo.mlo_5g ? 'ON' : 'OFF'}`,
      false
    );
  }
  if (node.sys_descr) push('OS', node.sys_descr, false);
  const alerts = getNodeAlerts(node);
  if (alerts.length) push('Alertas', alerts.map((a) => `${a.emoji} ${a.label}`).join(' · '), true);
  return fields;
}

export function renderDetailPanel(
  panel: HTMLElement,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  onClose: () => void
): void {
  panel.textContent = '';
  const head = hEl('div', 'sb-dp-head');
  head.appendChild(hEl('div', 'sb-dp-title', node.name || node.id));
  const closeBtn = hEl('button', 'sb-dp-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Cerrar detalle');
  closeBtn.addEventListener('click', onClose);
  head.appendChild(closeBtn);
  panel.appendChild(head);

  const kv = hEl('div', 'sb-dp-kv');
  for (const f of buildNodeFields(node, linkInfo)) {
    if (f.k === 'Nombre') continue;
    kv.appendChild(hEl('div', 'sb-dp-k', f.k));
    kv.appendChild(hEl('div', 'sb-dp-v', f.v));
  }
  panel.appendChild(kv);

  if (node.type === 'nvr' && node.details) {
    const drives = node.details.drives ?? [];
    if (drives.length) {
      panel.appendChild(hEl('div', 'sb-dp-sec', 'Discos HDD'));
      const tbl = hEl('table', 'sb-dp-table');
      const hr = hEl('tr');
      for (const t of ['ID', 'Estado', 'Temp', 'Uso', 'SMART', 'Capacidad'])
        hr.appendChild(hEl('th', '', t));
      tbl.appendChild(hr);
      for (const d of drives) {
        const tr = hEl('tr');
        tr.appendChild(hEl('td', '', d.id));
        const tdSt = hEl('td');
        tdSt.appendChild(
          hEl('span', `sb-badge ${d.status === 'ok' ? 'sb-up' : 'sb-err'}`, d.status ?? '-')
        );
        tr.appendChild(tdSt);
        tr.appendChild(hEl('td', '', d.temp_c != null ? `${d.temp_c}°C` : '-'));
        const uso =
          d.power_on_days != null
            ? `${d.power_on_days}d${d.power_on_hours != null ? ` (${d.power_on_hours}h)` : ''}`
            : d.power_on_hours != null
              ? `${d.power_on_hours}h`
              : '-';
        tr.appendChild(hEl('td', '', uso));
        const tdSm = hEl('td');
        if (d.smart_status) {
          const ok = d.smart_status === 'ok' || d.smart_status === 'functional';
          tdSm.appendChild(hEl('span', `sb-badge ${ok ? 'sb-up' : 'sb-err'}`, d.smart_status));
        } else {
          tdSm.textContent = '-';
        }
        tr.appendChild(tdSm);
        tr.appendChild(
          hEl('td', '', d.capacity_mb != null ? `${Math.round(d.capacity_mb / 1024)} GB` : '-')
        );
        tbl.appendChild(tr);
      }
      panel.appendChild(tbl);
    }
    const cams = node.details.cameras ?? [];
    if (cams.length) {
      panel.appendChild(
        hEl(
          'div',
          'sb-dp-sec',
          `Camaras (${node.cameras_online ?? 0}/${node.cameras_total ?? cams.length})`
        )
      );
      const tbl = hEl('table', 'sb-dp-table');
      const hr = hEl('tr');
      for (const t of ['Canal', 'Nombre', 'IP', 'Estado']) hr.appendChild(hEl('th', '', t));
      tbl.appendChild(hr);
      for (const c of cams) {
        const tr = hEl('tr');
        tr.appendChild(hEl('td', '', c.label));
        tr.appendChild(hEl('td', '', c.name ?? '-'));
        tr.appendChild(hEl('td', '', c.ip ?? '-'));
        const tdSt = hEl('td');
        const cls = c.online ? 'sb-up' : c.dropped ? 'sb-drop' : 'sb-down';
        const txt = c.online ? 'online' : c.dropped ? 'caida' : 'sin uso';
        tdSt.appendChild(hEl('span', `sb-badge ${cls}`, txt));
        tr.appendChild(tdSt);
        tbl.appendChild(tr);
      }
      panel.appendChild(tbl);
    }
  } else if (node.type === 'switch' && node.details?.ports) {
    panel.appendChild(
      hEl(
        'div',
        'sb-dp-sec',
        `Puertos (${node.ports_up ?? 0}/${node.ports_total ?? node.details.ports.length} UP)`
      )
    );
    const tbl = hEl('table', 'sb-dp-table');
    const hr = hEl('tr');
    for (const t of ['Puerto', 'Estado', 'Vel.', 'RX/TX Mbps']) hr.appendChild(hEl('th', '', t));
    tbl.appendChild(hr);
    for (const p of node.details.ports) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', p.display ?? p.port));
      const tdSt = hEl('td');
      tdSt.appendChild(
        hEl(
          'span',
          `sb-badge ${p.status === 'up' ? 'sb-up' : 'sb-down'}`,
          p.is_uplink ? 'uplink' : p.status
        )
      );
      tr.appendChild(tdSt);
      tr.appendChild(hEl('td', '', p.speed_mbps ? `${p.speed_mbps}` : '-'));
      tr.appendChild(
        hEl(
          'td',
          '',
          p.rx_mbps != null || p.tx_mbps != null ? `${p.rx_mbps ?? 0}/${p.tx_mbps ?? 0}` : '-'
        )
      );
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  } else if (node.type === 'router' && node.details?.interfaces) {
    panel.appendChild(hEl('div', 'sb-dp-sec', 'Interfaces'));
    const tbl = hEl('table', 'sb-dp-table');
    const hr = hEl('tr');
    for (const t of ['Interfaz', 'Estado', 'RX/TX Mbps']) hr.appendChild(hEl('th', '', t));
    tbl.appendChild(hr);
    for (const it of node.details.interfaces) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', it.name));
      const tdSt = hEl('td');
      tdSt.appendChild(
        hEl('span', `sb-badge ${it.status === 'up' ? 'sb-up' : 'sb-down'}`, it.status)
      );
      tr.appendChild(tdSt);
      tr.appendChild(
        hEl(
          'td',
          '',
          it.rx_mbps != null || it.tx_mbps != null ? `${it.rx_mbps ?? 0}/${it.tx_mbps ?? 0}` : '-'
        )
      );
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  } else if (node.type === 'ap' && node.details?.ports?.length) {
    panel.appendChild(hEl('div', 'sb-dp-sec', 'Puertos Ethernet'));
    const tbl = hEl('table', 'sb-dp-table');
    const hr = hEl('tr');
    for (const t of ['Puerto', 'Estado', 'Vel.', 'Duplex']) hr.appendChild(hEl('th', '', t));
    tbl.appendChild(hr);
    for (const p of node.details.ports) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', p.port));
      const tdSt = hEl('td');
      const isSlow = p.status === 'up' && p.speed_mbps != null && p.speed_mbps < 1000;
      const cls = p.status === 'up' ? (isSlow ? 'sb-drop' : 'sb-up') : 'sb-down';
      tdSt.appendChild(hEl('span', `sb-badge ${cls}`, p.status));
      tr.appendChild(tdSt);
      tr.appendChild(hEl('td', '', p.speed_mbps ? `${p.speed_mbps}M` : '-'));
      tr.appendChild(hEl('td', '', p.duplex ?? '-'));
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  }

  if (node.hdd?.disks?.length) {
    panel.appendChild(hEl('div', 'sb-dp-sec', 'Discos HDD'));
    const tbl = hEl('table', 'sb-dp-table');
    const hr = hEl('tr');
    for (const t of ['ID', 'Modelo', 'Temp', 'Estado', 'SMART']) hr.appendChild(hEl('th', '', t));
    tbl.appendChild(hr);
    for (const d of node.hdd.disks) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', d.id || '-'));
      const mdl = d.model ?? '-';
      tr.appendChild(hEl('td', '', mdl.length > 20 ? `${mdl.slice(0, 19)}…` : mdl));
      tr.appendChild(hEl('td', '', d.temp_c != null ? `${d.temp_c}°C` : '-'));
      const tdSt = hEl('td');
      tdSt.appendChild(
        hEl('span', `sb-badge ${d.status === 'ok' ? 'sb-up' : 'sb-err'}`, d.status ?? '-')
      );
      tr.appendChild(tdSt);
      const tdSm = hEl('td');
      if (d.smart_status) {
        const ok = d.smart_status === 'ok' || d.smart_status === 'functional';
        tdSm.appendChild(hEl('span', `sb-badge ${ok ? 'sb-up' : 'sb-err'}`, d.smart_status));
      } else {
        tdSm.textContent = '-';
      }
      tr.appendChild(tdSm);
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  }

  if (node.storage?.length) {
    panel.appendChild(hEl('div', 'sb-dp-sec', 'Almacenamiento'));
    const tbl = hEl('table', 'sb-dp-table');
    const hr = hEl('tr');
    for (const t of ['Volumen', 'Libre / Total', '%']) hr.appendChild(hEl('th', '', t));
    tbl.appendChild(hr);
    for (const d of node.storage) {
      const tr = hEl('tr');
      const name = cleanDiskName(d.name);
      const label = d.fs ? `${name} (${d.fs})` : name;
      tr.appendChild(hEl('td', '', label.length > 26 ? `${label.slice(0, 25)}…` : label));
      tr.appendChild(hEl('td', '', `${fmtGb(d.free_gb)} / ${fmtGb(d.total_gb)}`));
      const tdP = hEl('td');
      const cls = d.used_pct >= 90 ? 'sb-err' : d.used_pct >= 80 ? 'sb-drop' : 'sb-up';
      tdP.appendChild(hEl('span', `sb-badge ${cls}`, `${d.used_pct}%`));
      tr.appendChild(tdP);
      tbl.appendChild(tr);
    }
    panel.appendChild(tbl);
  }

  panel.style.display = 'block';
}
