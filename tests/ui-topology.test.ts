// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import { resolveDeviceKind } from '../src/shared/deviceKindResolver.ts';
import { DEVICE_KIND_LABELS_ES, DEVICE_KINDS, isDeviceKind } from '../src/shared/deviceKinds.ts';
import { fullestDisk } from '../src/shared/diskFormat.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import type { TopologyLink, TopologyNode, TopologyPayload } from '../src/shared/types.ts';
import { createAlertsPanel } from '../src/ui/alertsPanel.ts';
import { appendHypervisorEditor } from '../src/ui/detailHypervisorEditor.ts';
import { destroyDetailPanel, renderDetailPanel } from '../src/ui/detailPanel.ts';
import { appendDetailSections } from '../src/ui/detailTables.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  stripeGlyphColor
} from '../src/ui/deviceIcons.ts';
import { nodeGauges, toggleQueuesCollapsed } from '../src/ui/gauges.ts';
import { computeLayout, TRUNK_OFFSET_Y } from '../src/ui/layout.ts';
import { nodeColor } from '../src/ui/nodeColors.ts';
import { nodeSize } from '../src/ui/nodeGeometry.ts';
import { mountTopologyWidget } from '../src/ui/plugin.ts';
import { renderTopologySvg, showTooltip } from '../src/ui/renderer.ts';
import { renderStandaloneNodeCardSvg, renderTopologyNode } from '../src/ui/rendererCards.ts';

const ROUTER: TopologyNode = {
  id: 'r1',
  name: 'MikroTik-Franco',
  type: 'router',
  ip: '192.168.88.1',
  status: 'up',
  cpu_pct: 5,
  mem_used_pct: 32
};

const NAS: TopologyNode = {
  id: 'nas1',
  name: 'NAS Franco',
  type: 'host',
  ip: '192.168.88.200',
  status: 'up',
  cpu_pct: 12,
  mem_used_pct: 41,
  hdd_temp_c: 44,
  fan_rpm: 1180,
  storage_used_pct: 52,
  storage: [{ name: '[Volume Data1, Pool 1]', used_pct: 52, free_gb: 7800, total_gb: 16000 }],
  hdd: {
    status: 'ok',
    temp_c: 44,
    disks: [
      {
        id: '1',
        model: 'WD80EFZZ',
        status: 'ok',
        smart_status: 'ok',
        temp_c: 44,
        power_on_hours: 1200,
        reallocated_sectors: 0
      }
    ]
  }
};

const NVR: TopologyNode = {
  id: 'nvr1',
  name: 'NVR Pellegrini',
  type: 'nvr',
  ip: '192.168.88.34',
  status: 'up',
  mem_used_pct: 67,
  hdd_temp_c: 42,
  cameras_dropped_count: 1,
  details: {
    drives: [
      {
        id: '1',
        status: 'ok',
        smart_status: 'ok',
        temp_c: 42,
        reallocated_sectors: 2
      }
    ]
  }
};

const WIFI_CLIENT: TopologyNode = {
  id: 'wifi1',
  name: 'Pixel 8',
  type: 'wifi_client',
  ip: '192.168.88.244',
  status: 'up',
  band: '5G',
  rssi: -82
};

const LINKS: TopologyLink[] = [
  { source: 'r1', target: 'nas1', label: 'Port2' },
  { source: 'r1', target: 'nvr1', label: 'Port7' },
  { source: 'r1', target: 'wifi1', label: '5G' }
];

describe('ui/gauges', () => {
  it('computes gauges, fullest disk, colors, sizes, and alerts', () => {
    expect(fullestDisk(NAS)?.name).toBe('[Volume Data1, Pool 1]');
    const critCpu = nodeGauges({ ...ROUTER, cpu_pct: 92 }).find((g) => g.label === 'CPU');
    const warnCpu = nodeGauges({ ...ROUTER, cpu_pct: 80 }).find((g) => g.label === 'CPU');
    const okCpu = nodeGauges({ ...ROUTER, cpu_pct: 20 }).find((g) => g.label === 'CPU');
    expect(critCpu?.color).toBe('#ef4444');
    expect(warnCpu?.color).toBe('#f59e0b');
    expect(okCpu?.color).toBe('#22c55e');

    const nasGauges = nodeGauges(NAS);
    expect(nasGauges.map((g) => g.label)).toEqual(['CPU', 'RAM', 'HDD°', 'FAN', 'DSK']);
    expect(nodeSize(NAS).w).toBeGreaterThanOrEqual(168);

    const nvrAlerts = getNodeAlerts(NVR);
    expect(nvrAlerts.some((a) => a.label.includes('sectores reasignados'))).toBe(true);
    expect(nvrAlerts.some((a) => a.label.includes('cámara'))).toBe(true);

    const wifiAlerts = getNodeAlerts(WIFI_CLIENT);
    expect(wifiAlerts.some((a) => a.label.includes('Señal débil'))).toBe(true);

    const critNode: TopologyNode = {
      id: 'crit1',
      name: 'CritBox',
      type: 'host',
      status: 'down',
      cpu_pct: 95,
      mem_used_pct: 97,
      temp_c: 80,
      hdd_temp_c: 60,
      storage_used_pct: 95,
      storage: [{ name: 'C:', used_pct: 95, total_gb: 100, free_gb: 5 }],
      hdd: {
        status: 'degraded',
        temp_c: 60,
        disks: [{ id: '2', status: 'error', smart_status: 'failing', reallocated_sectors: 5 }]
      }
    };
    const critAlerts = getNodeAlerts(critNode);
    expect(critAlerts.some((a) => a.label === 'Desconectado')).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('HDD Degradado'))).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('SMART Failing'))).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('CPU 95%'))).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('RAM 97%'))).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('Temp 80'))).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('Disco C: 95%'))).toBe(true);

    const warnNode: TopologyNode = {
      id: 'warn1',
      name: 'WarnBox',
      type: 'host',
      status: 'stale',
      cpu_pct: 78,
      mem_used_pct: 88,
      temp_c: 72,
      hdd_temp_c: 50,
      storage_used_pct: 82
    };
    const warnAlerts = getNodeAlerts(warnNode);
    expect(warnAlerts.some((a) => a.label === 'Sin actualizar')).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('CPU 78%'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('RAM 88%'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('Temp 72'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('alto'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('Disco 82%'))).toBe(true);

    const droppedCam: TopologyNode = { id: 'cam1', name: 'Cam1', type: 'camera', dropped: true };
    expect(getNodeAlerts(droppedCam).some((a) => a.label === 'Cámara caída')).toBe(true);
  });
});

describe('ui/layout', () => {
  it('uses shared orthogonal trunk offset and respects expandAllHosts', () => {
    expect(TRUNK_OFFSET_Y).toBe(28);
    const collapsed = computeLayout([ROUTER, NAS, NVR], LINKS.slice(0, 2), new Set(), false);
    expect(collapsed.positions.r1).toBeDefined();
    expect(collapsed.positions.nvr1).toBeDefined();
    expect(collapsed.hiddenHostCounts.r1).toBe(1);

    const expanded = computeLayout([ROUTER, NAS, NVR], LINKS.slice(0, 2), new Set(), true);
    expect(expanded.positions.nas1).toBeDefined();
    expect(expanded.positions.nas1?.railX).toBeDefined();
  });
});

describe('ui/detailPanel', () => {
  it('renders Discos HDD table for both NAS and NVR nodes', () => {
    const hostEl = document.createElement('div');
    renderDetailPanel(hostEl, NAS, undefined, () => {});
    expect(hostEl.textContent).toContain('NAS Franco');
    expect(hostEl.textContent).toContain('Discos HDD');
    expect(hostEl.textContent).toContain('WD80EFZZ');

    renderDetailPanel(hostEl, NVR, undefined, () => {});
    expect(hostEl.textContent).toContain('NVR Pellegrini');
    expect(hostEl.textContent).toContain('SMART HDD 1');
    expect(hostEl.textContent).toContain('Discos HDD');

    const richSwitch: TopologyNode = {
      id: 'sw1',
      name: 'CoreSwitch',
      type: 'switch',
      ip: '192.168.88.2',
      status: 'up',
      ports_up: 8,
      ports_total: 10,
      uptime_sec: 86400,
      mem_used_pct: 40,
      memory_used_mb: 200,
      memory_avail_mb: 300,
      sys_descr: 'RouterOS 7.16'
    };
    renderDetailPanel(
      hostEl,
      richSwitch,
      { source: 'r1', target: 'sw1', label: 'Port1' },
      () => {}
    );
    expect(hostEl.textContent).toContain('8/10 activos');
    expect(hostEl.textContent).toContain('RouterOS 7.16');
    expect(hostEl.textContent).toContain('200 / 500 MB');

    const richAp: TopologyNode = {
      id: 'ap1',
      name: 'AX55',
      type: 'ap',
      status: 'up',
      details: { mlo: { mlo_2g: true, mlo_5g: false } }
    };
    renderDetailPanel(hostEl, richAp, undefined, () => {});
    expect(hostEl.textContent).toContain('2,4 GHz Activo · 5 GHz Inactivo');

    const richNvr: TopologyNode = {
      ...NVR,
      cameras_online: 3,
      cameras_total: 4,
      details: {
        drives: [
          {
            id: '1',
            status: 'ok',
            smart_status: 'ok',
            temp_c: 42,
            power_on_days: 100,
            power_on_hours: 2400
          }
        ]
      }
    };
    renderDetailPanel(hostEl, richNvr, undefined, () => {});
    expect(hostEl.textContent).toContain('3/4 en línea');
    expect(hostEl.textContent).toContain('100d');
    expect(hostEl.textContent).toContain('2400h');

    expect(() =>
      renderDetailPanel(hostEl, { id: '', name: '', type: 'host' }, undefined, () => {})
    ).toThrow('missing required identifier');

    const hubNode: TopologyNode = {
      id: 'hub:sw1:4',
      name: 'Port 4',
      type: 'hub',
      status: 'arp',
      mac_count: 5,
      host_name: 'Switch Real',
      custom_name: 'MyHub',
      router_comment: 'HubAlias',
      zone: 'public',
      vendor: 'TP-Link',
      source: 'fdb',
      model: 'TL-SG108',
      firmware_version: '1.0',
      classification: {
        kind: 'hub',
        laa_count: 2,
        cluster_count: 3,
        vendors: { 'TP-Link': 3, Apple: 2 },
        evidence: ['multi-mac', 'laa'],
        notes: 'Desk switch'
      }
    };
    renderDetailPanel(
      hostEl,
      hubNode,
      { source: 'sw1', target: 'hub:sw1:4', rx_mbps: 12, tx_mbps: 4 },
      () => {}
    );
    expect(hostEl.textContent).toContain('TP-Link (3), Apple (2)');
    expect(hostEl.textContent).toContain('12 / 4 Mbps');
    expect(hostEl.textContent).toContain('Desk switch');

    const wifiRich: TopologyNode = {
      ...WIFI_CLIENT,
      all_ips: ['192.168.88.244', '10.0.0.5'],
      tx_rate_mbps: 866,
      rx_rate_mbps: 780
    };
    renderDetailPanel(hostEl, wifiRich, { source: 'ap1', target: 'wifi1', label: '5G' }, () => {});
    expect(hostEl.textContent).toContain('10.0.0.5');
    expect(hostEl.textContent).toContain('866 / 780 Mbps');
  });
});

describe('ui/plugin', () => {
  it('mounts, refreshes, and destroys cleanly in jsdom without apiKey', async () => {
    const payload: TopologyPayload = {
      nodes: [ROUTER, NAS, NVR, WIFI_CLIENT],
      links: LINKS
    };
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            username: 'admin',
            role: 'admin',
            expires_at: 9_999_999_999,
            public_viewer_enabled: false
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'Homelab',
      refreshIntervalMs: 60000,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();
    expect(container.querySelector('.sb-topo-root')).not.toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
    handle.destroy();
    expect(container.innerHTML).toBe('');
    container.remove();
  });

  it('exports mountTopologyWidget from plugin entrypoint', () => {
    expect(typeof mountTopologyWidget).toBe('function');
  });

  it('keeps alertsPanel separate from detailPanel and persists filter/collapse state', () => {
    localStorage.clear();
    const hotWarn: TopologyNode = {
      id: 'sw-hot',
      name: 'SUBS-AER-000743',
      type: 'switch',
      ip: '192.168.1.169',
      status: 'up',
      temp_c: 72
    };
    const downCrit: TopologyNode = {
      id: 'wan-down',
      name: 'ETHER-1-WAN-BACKUP',
      type: 'wan',
      status: 'down'
    };
    const diskWarn: TopologyNode = {
      id: 'srv-disk',
      name: 'SRV-DISK',
      type: 'host',
      ip: '192.168.1.50',
      status: 'up',
      storage_used_pct: 85,
      storage: [{ name: '/', used_pct: 85, free_gb: 15, total_gb: 100 }]
    };

    expect(getNodeAlerts(hotWarn).map((a) => a.category)).toContain('temp');
    expect(getNodeAlerts(downCrit).map((a) => a.category)).toContain('offline');
    expect(getNodeAlerts(diskWarn).map((a) => a.category)).toContain('disk');
    expect(
      getNodeAlerts({ id: 'c1', name: 'CPU', type: 'host', status: 'up', cpu_pct: 92 }).map(
        (a) => a.category
      )
    ).toContain('cpu');
    expect(
      getNodeAlerts({ id: 'm1', name: 'MEM', type: 'host', status: 'up', mem_used_pct: 96 }).map(
        (a) => a.category
      )
    ).toContain('mem');
    expect(
      getNodeAlerts({ id: 'cam1', name: 'CAM', type: 'camera', status: 'up', dropped: true }).map(
        (a) => a.category
      )
    ).toContain('camera');
    expect(
      getNodeAlerts({ id: 'w1', name: 'WIFI', type: 'wifi_client', status: 'up', rssi: -85 }).map(
        (a) => a.category
      )
    ).toContain('wifi');

    const onSelect = vi.fn();
    const onCollapseChange = vi.fn();
    const panel = createAlertsPanel('http://test.local', {
      onSelectNode: onSelect,
      onCollapseChange
    });
    panel.update([hotWarn, downCrit, diskWarn]);

    const items = [...panel.element.querySelectorAll('.sb-alert-item')];
    expect(items).toHaveLength(3);
    // Reuses real SVG node cards with gauge bars
    expect(items[0]?.querySelector('svg.sb-alert-card-svg')).not.toBeNull();
    // Critical node sorted first
    expect(items[0]?.textContent).toContain('ETHER-1-WAN-BACKUP');

    // Click triggers onSelectNode without collapsing alerts panel
    (items[0] as HTMLButtonElement).click();
    expect(onSelect).toHaveBeenCalledWith(downCrit);
    expect(panel.isCollapsed()).toBe(false);

    // Expand collapsible filter bar before interacting with checkboxes
    document.body.appendChild(panel.element);
    const filtersToggle = panel.element.querySelector(
      '.sb-alerts-filters-toggle'
    ) as HTMLButtonElement;
    expect(filtersToggle.getAttribute('aria-expanded')).toBe('false');
    expect(
      panel.element.querySelector('.sb-alerts-filters-body')?.classList.contains('sb-hidden')
    ).toBe(true);
    filtersToggle.click();
    expect(filtersToggle.getAttribute('aria-expanded')).toBe('true');

    // Filter out temp category and verify keyboard focus is preserved
    const tempChk = panel.element.querySelector(
      'input[data-filter-key="cat:temp"]'
    ) as HTMLInputElement;
    tempChk.focus();
    tempChk.checked = false;
    tempChk.dispatchEvent(new Event('change'));
    expect(panel.element.querySelectorAll('.sb-alert-item')).toHaveLength(2);
    expect((document.activeElement as HTMLInputElement | null)?.dataset.filterKey).toBe('cat:temp');
    expect(panel.element.querySelector('.sb-alerts-filters-meta')?.textContent).toBe(
      '2/3 visibles'
    );

    // Filter out disk category
    const diskChk = panel.element.querySelector(
      'input[data-filter-key="cat:disk"]'
    ) as HTMLInputElement;
    diskChk.checked = false;
    diskChk.dispatchEvent(new Event('change'));
    expect(panel.element.querySelectorAll('.sb-alert-item')).toHaveLength(1);

    // Filter out crit severity
    const critChk = panel.element.querySelector(
      'input[data-filter-key="sev:crit"]'
    ) as HTMLInputElement;
    critChk.checked = false;
    critChk.dispatchEvent(new Event('change'));
    expect(panel.element.querySelectorAll('.sb-alert-item')).toHaveLength(0);

    // Restore crit and disk, uncheck warn, then collapse to verify persistence
    const critRestore = panel.element.querySelector(
      'input[data-filter-key="sev:crit"]'
    ) as HTMLInputElement;
    critRestore.checked = true;
    critRestore.dispatchEvent(new Event('change'));
    const warnChk = panel.element.querySelector(
      'input[data-filter-key="sev:warn"]'
    ) as HTMLInputElement;
    warnChk.checked = false;
    warnChk.dispatchEvent(new Event('change'));
    expect(panel.element.querySelectorAll('.sb-alert-item')).toHaveLength(1);

    const toggleBtn = panel.element.querySelector('.sb-alerts-toggle') as HTMLButtonElement;
    toggleBtn.click();
    expect(panel.isCollapsed()).toBe(true);
    expect(onCollapseChange).toHaveBeenLastCalledWith(true);
    panel.destroy();

    const remounted = createAlertsPanel('http://test.local', { onSelectNode: vi.fn() });
    remounted.update([hotWarn, downCrit, diskWarn]);
    expect(remounted.isCollapsed()).toBe(true);
    expect(remounted.element.querySelectorAll('.sb-alert-item')).toHaveLength(1);
    remounted.destroy();
    localStorage.clear();
  });

  it('mounts separate alertsPanel and detailPanel siblings with independent layout classes', async () => {
    localStorage.clear();
    const hotWarn: TopologyNode = {
      id: 'sw-hot',
      name: 'SUBS-AER-000743',
      type: 'switch',
      ip: '192.168.1.169',
      status: 'up',
      temp_c: 72
    };
    const payload: TopologyPayload = {
      nodes: [ROUTER, hotWarn],
      links: [{ source: 'r1', target: 'sw-hot', label: 'Port2' }]
    };
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            username: 'admin',
            role: 'admin',
            expires_at: 9_999_999_999,
            public_viewer_enabled: false
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      baseUrl: 'http://widget-alerts.local',
      refreshIntervalMs: 60000,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();

    const mainEl = container.querySelector('.sb-main') as HTMLElement;
    const alertsEl = container.querySelector('.sb-alerts-panel') as HTMLElement;
    const detailEl = container.querySelector('.sb-detail-panel') as HTMLElement;
    expect(alertsEl).not.toBeNull();
    expect(detailEl).not.toBeNull();
    expect(alertsEl).not.toBe(detailEl);
    expect(mainEl.classList.contains('sb-alerts-open')).toBe(true);

    const svgEl = container.querySelector('.sb-svg') as SVGSVGElement;
    const vbBefore = svgEl.getAttribute('viewBox');
    const firstAlertBtn = alertsEl.querySelector('.sb-alert-item') as HTMLButtonElement;
    expect(firstAlertBtn).not.toBeNull();
    firstAlertBtn.click();
    expect(detailEl.style.display).toBe('block');
    expect(detailEl.textContent).toContain('SUBS-AER-000743');
    expect(mainEl.classList.contains('sb-detail-open')).toBe(true);
    // Clicking alert centers camera viewBox on node
    expect(svgEl.getAttribute('viewBox')).not.toBe(vbBefore);
    // Alerts panel stays open alongside the separate detail panel
    expect(mainEl.classList.contains('sb-alerts-open')).toBe(true);

    // Collapsing alerts panel does not close detailPanel
    const toggleBtn = alertsEl.querySelector('.sb-alerts-toggle') as HTMLButtonElement;
    toggleBtn.click();
    expect(mainEl.classList.contains('sb-alerts-collapsed')).toBe(true);
    expect(mainEl.classList.contains('sb-alerts-open')).toBe(false);
    expect(detailEl.style.display).toBe('block');

    // Clicking empty SVG background closes detailPanel
    svgEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(detailEl.style.display).toBe('none');
    expect(mainEl.classList.contains('sb-detail-open')).toBe(false);

    handle.destroy();
    container.remove();
    localStorage.clear();
  });

  it('evaluates FAN thresholds, colors FAN bar, and shows all 8 alert categories', () => {
    const base: TopologyNode = { id: 'fan-node', name: 'FAN-TEST', type: 'switch', status: 'up' };
    const cases: Array<{
      rpm: number | null | undefined;
      color: string;
      level: 'crit' | 'warn' | null;
      labelPart?: string;
    }> = [
      { rpm: 0, color: '#ef4444', level: 'crit', labelPart: 'detenido' },
      { rpm: 799, color: '#f59e0b', level: 'warn', labelPart: 'bajo' },
      { rpm: 800, color: '#22c55e', level: null },
      { rpm: 3945, color: '#22c55e', level: null },
      { rpm: 5999, color: '#22c55e', level: null },
      { rpm: 6000, color: '#f59e0b', level: 'warn', labelPart: 'alto' },
      { rpm: 7199, color: '#f59e0b', level: 'warn', labelPart: 'alto' },
      { rpm: 7200, color: '#ef4444', level: 'crit', labelPart: 'crítico' },
      { rpm: 8000, color: '#ef4444', level: 'crit', labelPart: 'crítico' },
      { rpm: 9500, color: '#ef4444', level: 'crit', labelPart: 'crítico' },
      { rpm: -1, color: '#22c55e', level: null },
      { rpm: Number.NaN, color: '#22c55e', level: null }
    ];

    for (const tc of cases) {
      const n: TopologyNode = { ...base, fan_rpm: tc.rpm };
      const fanGauge = nodeGauges(n).find((g) => g.label === 'FAN');
      expect(fanGauge?.color).toBe(tc.color);
      const fanAlerts = getNodeAlerts(n).filter((a) => a.category === 'fan');
      if (tc.level === null) {
        expect(fanAlerts).toHaveLength(0);
      } else {
        expect(fanAlerts).toHaveLength(1);
        expect(fanAlerts[0]?.level).toBe(tc.level);
        if (tc.labelPart) expect(fanAlerts[0]?.label).toContain(tc.labelPart);
      }
    }

    const panel = createAlertsPanel('http://all-cats.local', { onSelectNode: vi.fn() });
    panel.update([base]);
    const catLabels = [...panel.element.querySelectorAll('.sb-alert-chk-cat')];
    expect(catLabels).toHaveLength(17);
    expect(catLabels.every((el) => el.classList.contains('sb-alert-chk-empty'))).toBe(true);
    const uncheckAllBtn = panel.element.querySelector<HTMLButtonElement>(
      '.sb-alerts-bulk-btn[data-action="uncheck-all"]'
    );
    const checkAllBtn = panel.element.querySelector<HTMLButtonElement>(
      '.sb-alerts-bulk-btn[data-action="check-all"]'
    );
    expect(uncheckAllBtn).not.toBeNull();
    expect(checkAllBtn).not.toBeNull();
    expect(checkAllBtn?.disabled).toBe(true);
    uncheckAllBtn?.click();
    const afterUncheckCats = [
      ...panel.element.querySelectorAll<HTMLInputElement>('.sb-alert-chk-cat input')
    ];
    const afterUncheckSev = [
      ...panel.element.querySelectorAll<HTMLInputElement>(
        '.sb-alert-chk-crit input, .sb-alert-chk-warn input'
      )
    ];
    expect(afterUncheckCats.every((i) => !i.checked)).toBe(true);
    expect(afterUncheckSev.every((i) => i.checked)).toBe(true);
    expect(
      panel.element.querySelector<HTMLButtonElement>(
        '.sb-alerts-bulk-btn[data-action="uncheck-all"]'
      )?.disabled
    ).toBe(true);
    panel.element
      .querySelector<HTMLButtonElement>('.sb-alerts-bulk-btn[data-action="check-all"]')
      ?.click();
    const afterCheck = [
      ...panel.element.querySelectorAll<HTMLInputElement>('.sb-alert-chk-cat input')
    ];
    expect(afterCheck.every((i) => i.checked)).toBe(true);
    panel.destroy();
  });

  it('renders full structured tooltip content without hiding non-critical fields or duplicating label_drift', () => {
    const host = document.createElement('div');
    const tip = document.createElement('div');
    const node: TopologyNode = {
      id: 'switch:192.168.1.216',
      name: 'LAB-001313',
      type: 'switch',
      ip: '192.168.1.216',
      mac: '04:F4:1C:C5:D6:C7',
      vendor: 'Routerboard.com',
      status: 'up',
      source: 'snmpv2c',
      temp_c: 61,
      uptime_sec: 151200,
      ports_up: 4,
      ports_total: 26,
      alert_mode: 'critical',
      label_drift: { parent_tag: 'Oficina-Tec/TEL', host_name: 'LAB-001313' }
    };
    showTooltip(tip, host, { clientX: 100, clientY: 100 }, node);
    expect(tip.querySelector('.sb-tt-title')?.textContent).toBe('LAB-001313');
    expect(tip.querySelector('.sb-tt-sub')?.textContent).toContain('192.168.1.216');
    expect(tip.querySelector('.sb-tt-uptime')?.textContent).toBeTruthy();
    expect(tip.querySelector('.sb-tt-alert-crit')?.textContent).toContain('Oficina-Tec/TEL');
    expect(tip.textContent).toContain('04:F4:1C:C5:D6:C7');
    expect(tip.textContent).not.toContain('Etiqueta puerto');
  });

  it('handles critical node alerts and detailPanel toggle rollback on failure', async () => {
    const critHost: TopologyNode = {
      id: 'host:crit',
      name: 'PC-CRITICA',
      type: 'host',
      status: 'down',
      alert_mode: 'critical'
    };
    const hostAlerts = getNodeAlerts(critHost);
    expect(hostAlerts).toHaveLength(1);
    expect(hostAlerts[0]).toMatchObject({
      level: 'crit',
      category: 'offline',
      label: 'Desconectado (Crítico)'
    });

    const critCam: TopologyNode = {
      id: 'cam:1',
      name: 'CAM-PORTON',
      type: 'camera',
      status: 'down',
      dropped: true,
      alert_mode: 'critical'
    };
    const camAlerts = getNodeAlerts(critCam);
    expect(camAlerts).toHaveLength(1);
    expect(camAlerts[0]).toMatchObject({
      level: 'crit',
      category: 'offline',
      label: 'Desconectado (Crítico)'
    });

    const panel = document.createElement('div');
    const onSaveNodeState = vi.fn(async () => false);
    renderDetailPanel(
      panel,
      { ...critHost, saved: true, alert_mode: 'normal' },
      undefined,
      () => {},
      onSaveNodeState
    );
    const normalRadio = panel.querySelector(
      '.sb-dp-alert-mode input[type="radio"][value="normal"]'
    ) as HTMLInputElement;
    const critRadio = panel.querySelector(
      '.sb-dp-alert-mode input[type="radio"][value="critical"]'
    ) as HTMLInputElement;
    const ignoreRadio = panel.querySelector(
      '.sb-dp-alert-mode input[type="radio"][value="ignored"]'
    ) as HTMLInputElement;
    expect(normalRadio.checked).toBe(true);
    expect(critRadio.name).toBe(ignoreRadio.name);
    expect(critRadio.name).toBe(normalRadio.name);

    // Failed transition reverts back to normal without inline error banner (Toast is emitted by plugin.ts)
    critRadio.checked = true;
    critRadio.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(onSaveNodeState).toHaveBeenCalledWith('host:crit', true, 'critical');
    expect(normalRadio.checked).toBe(true);
    expect(critRadio.checked).toBe(false);
    expect(panel.querySelector('.sb-dp-error')).toBeNull();

    // Successful transition to ignored keeps only ignored active
    onSaveNodeState.mockResolvedValueOnce(true);
    ignoreRadio.checked = true;
    ignoreRadio.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(onSaveNodeState).toHaveBeenCalledWith('host:crit', true, 'ignored');
    expect(ignoreRadio.checked).toBe(true);
    expect(critRadio.checked).toBe(false);
  });

  it('renders custom name editor with 3-name hierarchy, keeps critical hosts visible, renders trust pill badge, and shows scan progress', async () => {
    const { isDetailAliasEditing } = await import('../src/ui/detailPanel.ts');
    const { renderStandaloneNodeCardSvg } = await import('../src/ui/rendererCards.ts');
    const { renderStatusBar } = await import('../src/ui/renderer.ts');
    const { computeLayout } = await import('../src/ui/layout.ts');

    // 3-name hierarchy chips + custom name editor
    const hostNode = {
      id: 'host:multi',
      name: 'Srv Custom',
      custom_name: 'Srv Custom',
      host_name: 'SRV-REAL-01',
      router_comment: 'DHCP Alias',
      type: 'host' as const,
      status: 'up' as const,
      saved: true,
      alert_mode: 'critical' as const
    };
    const panel = document.createElement('div');
    const onSaveAlias = vi.fn(async () => false);
    renderDetailPanel(panel, hostNode, undefined, () => {}, undefined, onSaveAlias);
    const chips = [...panel.querySelectorAll('.sb-dp-name-chip')].map((el) => el.textContent);
    expect(chips).toEqual(['Local: Srv Custom', 'Equipo: SRV-REAL-01', 'Router: DHCP Alias']);
    const chipTitles = [...panel.querySelectorAll('.sb-dp-name-chip')].map((el) =>
      el.getAttribute('title')
    );
    expect(chipTitles).toEqual([
      'Nombre guardado localmente en snmp-bridge',
      'Hostname informado por el propio equipo (SNMP / agente)',
      'Comentario DHCP / ARP configurado en el router; se edita ahí'
    ]);
    const input = panel.querySelector('.sb-dp-alias-input') as HTMLInputElement;
    const saveBtn = panel.querySelector('.sb-dp-alias-save') as HTMLButtonElement;
    expect(input.value).toBe('Srv Custom');
    expect(saveBtn.disabled).toBe(true);
    input.value = 'Nuevo Borrador';
    input.dispatchEvent(new Event('input'));
    expect(saveBtn.disabled).toBe(false);
    expect(isDetailAliasEditing(panel)).toBe(true);
    const form = panel.querySelector('.sb-dp-alias') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(onSaveAlias).toHaveBeenCalledWith('host:multi', 'Nuevo Borrador');
    expect(input.value).toBe('Nuevo Borrador');
    expect(panel.querySelector('.sb-dp-error')).toBeNull();

    // Clear button calls onSaveAlias(id, null)
    const clearBtn = panel.querySelector('.sb-dp-alias-clear') as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(onSaveAlias).toHaveBeenCalledWith('host:multi', null);

    // Empty custom_name: placeholder clarifies active name, Guardar stays disabled & submit is a no-op
    const emptyPanel = document.createElement('div');
    const onSaveEmpty = vi.fn(async () => true);
    renderDetailPanel(
      emptyPanel,
      {
        id: 'host:nas',
        name: 'FRANCO-NAS',
        host_name: 'FRANCO-NAS',
        router_comment: 'NAS Franco',
        type: 'host' as const,
        status: 'up' as const,
        saved: true,
        alert_mode: 'critical' as const
      },
      undefined,
      () => {},
      undefined,
      onSaveEmpty
    );
    const emptyInput = emptyPanel.querySelector('.sb-dp-alias-input') as HTMLInputElement;
    const emptySaveBtn = emptyPanel.querySelector('.sb-dp-alias-save') as HTMLButtonElement;
    expect(emptyInput.placeholder).toBe('Usando "FRANCO-NAS" (opcional)');
    expect(emptySaveBtn.disabled).toBe(true);
    emptyPanel
      .querySelector('.sb-dp-alias')
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(onSaveEmpty).not.toHaveBeenCalled();

    // alert_mode: 'ignored' suppresses every alert regardless of status/metrics
    expect(
      getNodeAlerts({
        id: 'wan:bak',
        name: 'ETHER-1-WAN-BACKUP',
        type: 'wan',
        status: 'down',
        saved: true,
        alert_mode: 'ignored',
        cpu_pct: 99,
        temp_c: 95
      })
    ).toEqual([]);

    // Option C trust pill badge rendered on saved+critical standalone card SVG (top-right)
    const cardSvg = renderStandaloneNodeCardSvg(hostNode);
    expect(cardSvg.querySelector('.sb-trust-pill')).not.toBeNull();
    expect(cardSvg.querySelectorAll('.sb-trust-pill svg path')).toHaveLength(2);
    expect(cardSvg.querySelector('.sb-trust-pill')?.textContent).not.toContain('📌');
    expect(cardSvg.querySelector('path.sb-card-stripe')).not.toBeNull();
    expect(cardSvg.querySelector('clipPath')).toBeNull();
    const alertCardSvg = renderStandaloneNodeCardSvg({ ...hostNode, status: 'down' });
    expect(alertCardSvg.querySelector('.sb-alert-badge svg path')).not.toBeNull();

    // Host card subtitle displays resolved MAC vendor brand
    const vendorSvg = renderStandaloneNodeCardSvg({
      id: 'host:hp',
      name: 'EC:8E:B5:7D:F7:66',
      type: 'host',
      status: 'up',
      mac: 'EC:8E:B5:7D:F7:66',
      vendor: 'Hewlett Packard, Inc.'
    });
    expect(vendorSvg.textContent).toContain('Hewlett Packard');

    // Critical host is never hidden by collapsed parent
    const layoutRes = computeLayout(
      [
        { id: 'r1', name: 'Router', type: 'router', status: 'up' },
        hostNode,
        { id: 'host:normal', name: 'Normal', type: 'host', status: 'up' }
      ],
      [
        { source: 'r1', target: 'host:multi', status: 'up' },
        { source: 'r1', target: 'host:normal', status: 'up' }
      ],
      new Set(),
      false
    );
    expect(layoutRes.positions['host:multi']).toBeDefined();
    expect(layoutRes.positions['host:normal']).toBeUndefined();
    expect(layoutRes.hiddenHostCounts['r1']).toBe(1);
    expect(layoutRes.collapsibleHostCounts['r1']).toBe(1);

    // Status bar shows active scan progress and hides it when done
    const statusEl = document.createElement('div');
    renderStatusBar(statusEl, {
      router: { online: true, online_count: 1, total_count: 1 },
      discovery: { active: true, done: 5, total: 10 }
    });
    expect(statusEl.querySelector('.sb-scan-progress')?.getAttribute('aria-valuenow')).toBe('5');
    expect(statusEl.textContent).toContain('Escaneando 5/10');
    renderStatusBar(statusEl, {
      router: { online: true, online_count: 1, total_count: 1 },
      discovery: { active: false, done: 0, total: 0 }
    });
    expect(statusEl.querySelector('.sb-scan-progress')).toBeNull();
  });

  it('resolves device icon kinds deterministically with WCAG contrast and XSS-safe FA SVGs', () => {
    // Manual icon_kind override wins
    expect(
      resolveDeviceKind({ id: 'h1', name: 'DESKTOP-01', type: 'host', icon_kind: 'printer' })
    ).toBe('printer');
    // Protocol types
    expect(resolveDeviceKind({ id: 'r1', name: 'Core', type: 'router' })).toBe('router');
    expect(resolveDeviceKind({ id: 's1', name: 'SW1', type: 'switch' })).toBe('switch');
    expect(resolveDeviceKind({ id: 'n1', name: 'NVR', type: 'nvr' })).toBe('nvr');
    expect(resolveDeviceKind({ id: 'c1', name: 'Cam', type: 'camera' })).toBe('camera');
    expect(resolveDeviceKind({ id: 'a1', name: 'AP', type: 'ap' })).toBe('ap');
    expect(resolveDeviceKind({ id: 'w1', name: 'WAN', type: 'wan' })).toBe('wan');
    expect(resolveDeviceKind({ id: 'u1', name: 'Hub', type: 'hub' })).toBe('hub');
    // Vendor OUI heuristics
    expect(
      resolveDeviceKind({
        id: 'h2',
        name: '192.168.0.50',
        type: 'host',
        vendor: 'Seiko Epson Corp'
      })
    ).toBe('printer');
    expect(
      resolveDeviceKind({ id: 'h3', name: 'laboratorio', type: 'host', vendor: 'VMware, Inc.' })
    ).toBe('vm');
    expect(
      resolveDeviceKind({
        id: 'h4',
        name: 'web.cevt.ar',
        type: 'host',
        vendor: 'Hewlett Packard Enterprise'
      })
    ).toBe('server');
    expect(resolveDeviceKind({ id: 'nas1', name: 'TS-X53D', type: 'host' })).toBe('nas');
    expect(
      resolveDeviceKind({ id: 'nas2', name: 'Storage', type: 'host', vendor: 'QNAP Systems' })
    ).toBe('nas');
    expect(
      resolveDeviceKind({ id: 'srv1', name: 'minisforum', type: 'host', sys_descr: 'Ubuntu Linux' })
    ).toBe('server');
    expect(isDeviceKind('nas')).toBe(true);
    expect(DEVICE_KIND_LABELS_ES.server).not.toBe(DEVICE_KIND_LABELS_ES.nas);
    expect(FA_DEVICE_ICONS.nas.path).not.toBe(FA_DEVICE_ICONS.server.path);
    // Hostname / sys_descr heuristics
    expect(resolveDeviceKind({ id: 'h5', name: 'NB-FRANCO', type: 'host' })).toBe('laptop');
    expect(resolveDeviceKind({ id: 'h6', name: 'iPhone-Juan', type: 'wifi_client' })).toBe('phone');
    expect(
      resolveDeviceKind({
        id: 'v1',
        name: '192.168.100.201',
        type: 'host',
        vendor: 'Grandstream Networks, Inc.'
      })
    ).toBe('voip');
    expect(resolveDeviceKind({ id: 'v2', name: 'CENTRAL-ADMIN', type: 'host' })).toBe('voip');
    expect(resolveDeviceKind({ id: 'v3', name: 'VoIP-10', type: 'host' })).toBe('voip');
    expect(DEVICE_KIND_LABELS_ES.phone).toBe('Móvil / Celular');
    expect(DEVICE_KIND_LABELS_ES.voip).toBe('Teléfono / VoIP');
    expect(FA_DEVICE_ICONS.voip.path.length).toBeGreaterThan(10);
    expect(FA_DEVICE_ICONS.voip.path).not.toBe(FA_DEVICE_ICONS.phone.path);
    expect(resolveDeviceKind({ id: 'h7', name: 'IMP-CONTABLE', type: 'host' })).toBe('printer');
    // Homelab / IoT heuristics
    expect(resolveDeviceKind({ id: 'i1', name: 'iPad-Living', type: 'wifi_client' })).toBe(
      'tablet'
    );
    expect(resolveDeviceKind({ id: 'i2', name: 'Android-TV', type: 'wifi_client' })).toBe('tv');
    expect(resolveDeviceKind({ id: 'i3', name: 'Aire-Dormitorio', type: 'wifi_client' })).toBe(
      'ac'
    );
    expect(resolveDeviceKind({ id: 'i4', name: 'Luz-Cocina', type: 'wifi_client' })).toBe('light');
    expect(resolveDeviceKind({ id: 'i5', name: 'Shelly-Enchufe', type: 'wifi_client' })).toBe(
      'plug'
    );
    expect(resolveDeviceKind({ id: 'i6', name: 'Echo-Dot', type: 'wifi_client' })).toBe('speaker');
    expect(resolveDeviceKind({ id: 'i7', name: 'PS5-Living', type: 'wifi_client' })).toBe(
      'gamepad'
    );
    expect(
      resolveDeviceKind({
        id: 'i8',
        name: 'esp32-sensor',
        type: 'wifi_client',
        vendor: 'Espressif'
      })
    ).toBe('iot');
    expect(
      resolveDeviceKind({
        id: 'ap1',
        name: 'WIFI-001032',
        type: 'host',
        vendor: 'TP-Link Systems'
      })
    ).toBe('ap');
    expect(resolveDeviceKind({ id: 'i9', name: 'UPS-Rack', type: 'host', vendor: 'APC' })).toBe(
      'ups'
    );
    // Fallbacks
    expect(resolveDeviceKind({ id: 'h8', name: 'PC-10', type: 'host' })).toBe('pc');
    expect(resolveDeviceKind({ id: 'h9', name: 'dev-wifi', type: 'wifi_client' })).toBe('phone');

    // WCAG contrast helper on bright vs dark stripes
    expect(stripeGlyphColor('#38bdf8')).toBe('#18181b');
    expect(stripeGlyphColor('#f59e0b')).toBe('#18181b');
    expect(stripeGlyphColor('#06b6d4')).toBe('#18181b');
    expect(stripeGlyphColor('#0ea5e9')).toBe('#18181b');
    expect(stripeGlyphColor('#7c3aed')).toBe('#ffffff');
    expect(stripeGlyphColor('#2563eb')).toBe('#ffffff');
    expect(stripeGlyphColor('#ef4444')).toBe('#ffffff');

    // XSS-safe SVG builder
    const svg = createFaIconSvg(FA_DEVICE_ICONS.router, { size: 18, fill: '#ffffff' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('width')).toBe('18');
    expect(svg.querySelector('path')?.getAttribute('d')).toBe(FA_DEVICE_ICONS.router.path);
    expect(FA_ALERT_ICONS.pin.path.length).toBeGreaterThan(10);
    expect(FA_ALERT_ICONS.stale.path.length).toBeGreaterThan(10);
    expect(FA_ALERT_ICONS.heat.path.length).toBeGreaterThan(10);
  });

  it('registers all 47 unique Font Awesome v6 device icons and classifies new kinds', () => {
    const newKinds = [
      'hypervisor',
      'pbx',
      'radio',
      'firewall',
      'access',
      'bmc',
      'ereader',
      'container',
      'pos',
      'scanner',
      'solar',
      'meter',
      'intercom',
      'alarm',
      'lock',
      'satellite',
      'media',
      'robot',
      'thermostat',
      'irrigation',
      'ev',
      'printer3d'
    ] as const;

    expect(DEVICE_KINDS).toHaveLength(47);
    const seenPaths = new Set<string>();
    for (const kind of DEVICE_KINDS) {
      expect(isDeviceKind(kind)).toBe(true);
      expect(DEVICE_KIND_LABELS_ES[kind].length).toBeGreaterThan(0);
      const def = FA_DEVICE_ICONS[kind];
      expect(def.viewBox).toMatch(/^0 0 \d+ \d+$/);
      expect(def.path.length).toBeGreaterThan(10);
      seenPaths.add(def.path);
    }
    expect(seenPaths.size).toBe(DEVICE_KINDS.length);
    for (const kind of newKinds) {
      expect(DEVICE_KINDS).toContain(kind);
    }

    expect(resolveDeviceKind({ id: 'e1', name: 'Kindle Paperwhite 10', type: 'wifi_client' })).toBe(
      'ereader'
    );
    expect(resolveDeviceKind({ id: 'hv1', name: 'ESXi-01', type: 'host' })).toBe('hypervisor');
    expect(resolveDeviceKind({ id: 'hv2', name: 'Proxmox-Node', type: 'host' })).toBe('hypervisor');
    expect(
      resolveDeviceKind({ id: 'hv3', name: 'Host-Bare', type: 'host', is_hypervisor: true })
    ).toBe('hypervisor');
    expect(resolveDeviceKind({ id: 'fw1', name: 'Fortigate-Core', type: 'host' })).toBe('firewall');
    expect(resolveDeviceKind({ id: 'fw2', name: 'pfSense-GW', type: 'host' })).toBe('firewall');
    expect(resolveDeviceKind({ id: 'p1', name: 'Asterisk-PBX', type: 'host' })).toBe('pbx');
    expect(resolveDeviceKind({ id: 'p2', name: 'UCM6202', type: 'host' })).toBe('pbx');
    expect(resolveDeviceKind({ id: 'b1', name: 'iDRAC-Srv1', type: 'host' })).toBe('bmc');
    expect(resolveDeviceKind({ id: 'b2', name: 'iLO-HP', type: 'host' })).toBe('bmc');
    expect(resolveDeviceKind({ id: 'ra1', name: 'AirFiber-5X', type: 'host' })).toBe('radio');
    expect(resolveDeviceKind({ id: 'ra2', name: 'LHG-5', type: 'host' })).toBe('radio');
    expect(resolveDeviceKind({ id: 'sat1', name: 'Starlink-Main', type: 'host' })).toBe(
      'satellite'
    );
    expect(resolveDeviceKind({ id: 'm1', name: 'Chromecast-Living', type: 'wifi_client' })).toBe(
      'media'
    );
    expect(resolveDeviceKind({ id: 'm2', name: 'Apple-TV', type: 'wifi_client' })).toBe('media');
    expect(resolveDeviceKind({ id: 'rb1', name: 'Roborock-S7', type: 'wifi_client' })).toBe(
      'robot'
    );
    expect(resolveDeviceKind({ id: 'pr3', name: 'Bambu-X1C', type: 'wifi_client' })).toBe(
      'printer3d'
    );
    expect(resolveDeviceKind({ id: 'ac1', name: 'ZKTeco-Acceso', type: 'host' })).toBe('access');
    expect(resolveDeviceKind({ id: 'ct1', name: 'Docker-Host', type: 'host' })).toBe('container');
  });

  it('keeps hover tooltip compact, omits drawer-only fields, keeps drift alerts, and re-clamps async activity height', async () => {
    const host = document.createElement('div');
    Object.defineProperty(host, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 800, height: 420 })
    });
    const tip = document.createElement('div');
    document.body.append(host, tip);

    let mockHeight = 180;
    Object.defineProperty(tip, 'offsetWidth', { configurable: true, get: () => 300 });
    Object.defineProperty(tip, 'offsetHeight', { configurable: true, get: () => mockHeight });

    const heavyNas: TopologyNode = {
      id: 'dev:24:5E:BE:41:1C:DE',
      name: 'NAS Franco',
      host_name: 'FRANCO-NAS',
      type: 'host',
      ip: '192.168.88.200',
      mac: '24:5E:BE:41:1C:DE',
      vendor: 'QNAP Systems, Inc.',
      status: 'up',
      source: 'snmpv3',
      model: 'TS-251D',
      serial_number: 'Q208B33469',
      firmware_version: '5.2.11',
      host_description: 'Homelab',
      host_description_present: true,
      sys_contact: 'admin',
      load_avg: '7.70 · 6.45 · 4.53',
      sys_descr: 'Linux TS-X53D 5.2.11.3683',
      cpu_pct: 100,
      mem_used_pct: 39.2,
      memory_used_mb: 3838,
      memory_avail_mb: 5956,
      temp_c: 64,
      hdd_temp_c: 44,
      fan_rpm: 3529,
      storage_used_pct: 48.3,
      last_seen_ts: 1798861573,
      uptime_sec: 6240
    };
    const link: TopologyLink = {
      source: 'switch',
      target: heavyNas.id,
      label: 'Port2 (FRANCO-NAS)',
      status: 'up'
    };

    showTooltip(tip, host, { clientX: 200, clientY: 200 }, heavyNas, link);
    const chipKeys = [...tip.querySelectorAll('.sb-tt-chip-k')].map((el) => el.textContent);
    expect(chipKeys).toContain('Disco');
    const rowKeys = [...tip.querySelectorAll('.sb-tt-row-k')].map((el) => el.textContent);
    expect(rowKeys).toContain('MAC');
    expect(rowKeys).toContain('Modelo');
    expect(rowKeys).toContain('Enlace');
    expect(rowKeys).not.toContain('Número de serie');
    expect(rowKeys).not.toContain('Firmware');
    expect(rowKeys).not.toContain('Contacto (SNMP)');
    expect(rowKeys).not.toContain('Carga (1/5/15m)');
    expect(rowKeys).not.toContain('Sistema');
    expect(rowKeys).not.toContain('Fuente');
    expect(rowKeys).not.toContain('Descripción del equipo');
    expect(tip.querySelector('.sb-tt-more-hint')?.textContent).toBe('Clic para ver ficha completa');

    // Critical description drift MUST remain visible on hover
    const driftNas: TopologyNode = {
      ...heavyNas,
      id: 'dev:24:5E:BE:41:1C:DF',
      host_description: 'MODIFICADA',
      approved_host_description: 'Homelab',
      host_description_changed: true
    };
    showTooltip(tip, host, { clientX: 200, clientY: 200 }, driftNas, link);
    const driftRowKeys = [...tip.querySelectorAll('.sb-tt-row-k')].map((el) => el.textContent);
    expect(driftRowKeys).toContain('Descripción del equipo');

    // Async activity load must re-measure tooltip height and re-clamp translate3d Y inside host
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    globalThis.cancelAnimationFrame = () => {};
    try {
      const fetchFn = vi.fn(async () => {
        mockHeight = 350;
        return new Response(
          JSON.stringify({
            node_id: 'dev:24:5E:BE:41:1C:E0',
            from_ts: 1798775000,
            to_ts: 1798861573,
            retention_days: 30,
            uptime_pct: 100,
            online_sec: 86400,
            transitions: 0,
            intervals: [{ start_ts: 1798775000, end_ts: null, state: 'up' }]
          }),
          { status: 200 }
        );
      });
      const asyncNode: TopologyNode = {
        ...heavyNas,
        id: 'dev:24:5E:BE:41:1C:E0'
      };
      mockHeight = 160;
      showTooltip(tip, host, { clientX: 120, clientY: 200 }, asyncNode, link, null, undefined, {
        baseUrl: 'http://127.0.0.1:8010',
        fetchFn
      });
      while (rafQueue.length > 0) rafQueue.shift()?.(0);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      while (rafQueue.length > 0) rafQueue.shift()?.(0);
      const match = /translate3d\([^,]+,\s*(-?\d+)px/.exec(tip.style.transform);
      expect(match).not.toBeNull();
      const clampedY = Number(match?.[1] ?? 9999);
      expect(clampedY + 350).toBeLessThanOrEqual(420);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      host.remove();
      tip.remove();
    }
  });

  it('uses inline Font Awesome SVGs instead of Unicode UI control glyphs', () => {
    const panel = document.createElement('aside');
    renderDetailPanel(panel, ROUTER, undefined, () => {});
    const closeBtn = panel.querySelector('.sb-dp-close');
    expect(closeBtn?.querySelector('svg path')).not.toBeNull();
    expect(closeBtn?.textContent ?? '').not.toContain('×');

    const alerts = createAlertsPanel('http://test', { onSelectNode: () => {} });
    expect(alerts.element.querySelector('.sb-alerts-toggle svg path')).not.toBeNull();
    expect(alerts.element.querySelector('.sb-alerts-filters-label svg path')).not.toBeNull();
    expect(alerts.element.textContent ?? '').not.toMatch(/[▸▾]/);
    alerts.destroy();

    const host = document.createElement('div');
    const widget = mountTopologyWidget(host, { baseUrl: 'http://test', theme: 'dark' });
    const refreshBtn = host.querySelector('#sb-btn-refresh');
    const fitBtn = host.querySelector('#sb-btn-fit');
    expect(refreshBtn?.querySelector('svg path')).not.toBeNull();
    expect(fitBtn?.querySelector('svg path')).not.toBeNull();
    expect(refreshBtn?.textContent ?? '').not.toContain('↻');
    expect(fitBtn?.textContent ?? '').not.toContain('⌖');
    widget.destroy();
  });

  it('does not render legacy Clasificación del equipo picker inside detailPanel (Option A1)', () => {
    const panel = document.createElement('aside');
    renderDetailPanel(
      panel,
      { id: 'h1', name: 'IMP-CONTABLE', type: 'host', vendor: 'Epson' },
      undefined,
      () => {}
    );
    expect(panel.querySelector('.sb-dp-icon-trigger')).toBeNull();
    expect(panel.querySelector('.sb-dp-icon-menu')).toBeNull();
    const templateCard = panel.querySelector('.sb-dp-template-card');
    expect(templateCard).not.toBeNull();
    expect(templateCard?.querySelector('.sb-dp-profile-slot')).not.toBeNull();
    expect(templateCard?.querySelector('.sb-dp-vault-slot')).not.toBeNull();
    const configPane = panel.querySelector('#sb-dp-panel-config');
    expect(configPane?.firstElementChild).toBe(templateCard);
  });

  it('keeps taller host beside single switch above its trunk and keeps public hosts below WAN pills', () => {
    const router: TopologyNode = {
      id: 'r1',
      name: 'ADMINISTRACION',
      type: 'router',
      status: 'up',
      cpu_pct: 1,
      mem_used_pct: 4,
      temp_c: 38,
      fan_rpm: 3945,
      storage_used_pct: 20
    };
    const wan: TopologyNode = { id: 'wan1', name: 'WAN-Bridge', type: 'wan', status: 'up' };
    const sw: TopologyNode = {
      id: 'sw1',
      name: 'DC-CORE',
      type: 'switch',
      status: 'up',
      temp_c: 31
    };
    const childSw: TopologyNode = { id: 'sw2', name: 'PISO2', type: 'switch', status: 'up' };
    const lab: TopologyNode = {
      id: 'lab1',
      name: 'laboratorio',
      type: 'host',
      status: 'up',
      vendor: 'VMware',
      cpu_pct: 11,
      mem_used_pct: 8,
      storage_used_pct: 58
    };
    const pubWeb: TopologyNode = {
      id: 'pub1',
      name: 'web.cevt.ar',
      type: 'host',
      zone: 'public',
      status: 'up',
      cpu_pct: 3,
      mem_used_pct: 12,
      storage_used_pct: 7
    };
    const pubMail: TopologyNode = {
      id: 'pub2',
      name: 'mail.cevt.ar',
      type: 'host',
      zone: 'public',
      status: 'up',
      cpu_pct: 3,
      mem_used_pct: 30,
      storage_used_pct: 2
    };
    const nodes = [router, wan, sw, childSw, lab, pubWeb, pubMail];
    const links: TopologyLink[] = [
      { source: wan.id, target: router.id, status: 'up' },
      { source: router.id, target: sw.id, status: 'up' },
      { source: sw.id, target: childSw.id, status: 'up' },
      { source: router.id, target: lab.id, status: 'up' },
      { source: router.id, target: pubWeb.id, status: 'up' },
      { source: router.id, target: pubMail.id, status: 'up' }
    ];
    const res = computeLayout(nodes, links, new Set(), true);
    const swPos = res.positions[sw.id];
    const labPos = res.positions[lab.id];
    const rPos = res.positions[router.id];
    const pubWebPos = res.positions[pubWeb.id];
    expect(swPos).toBeDefined();
    expect(labPos).toBeDefined();
    expect(rPos).toBeDefined();
    expect(pubWebPos).toBeDefined();

    // Taller host beside single switch must NOT hang below switch bottom onto its trunk bus
    if (swPos && labPos) {
      const swBottom = swPos.y + nodeSize(sw).h / 2;
      const labBottom = labPos.y + nodeSize(lab).h / 2;
      expect(labBottom).toBeLessThanOrEqual(swBottom);
    }
    // Public host dashed line target center must stay below the router top edge (clear of WAN pills)
    if (rPos && pubWebPos) {
      const routerTop = rPos.y - nodeSize(router).h / 2;
      expect(pubWebPos.y).toBeGreaterThanOrEqual(routerTop);
    }
  });

  it('renders offline_retained non-critical nodes with ARP style and discreet ghost badge (no critical alert)', () => {
    const quietRetained: TopologyNode = {
      id: 'arp:70:1A:B8:79:2B:6F',
      name: 'Celia-PC',
      type: 'host',
      ip: '192.168.88.240',
      status: 'down',
      source: 'offline_retained'
    };
    const arpNode: TopologyNode = {
      id: 'arp:11:22:33:44:55:66',
      name: '192.168.88.25',
      type: 'host',
      ip: '192.168.88.25',
      status: 'arp',
      source: 'arp_fallback'
    };
    const critRetained: TopologyNode = {
      id: 'arp:AA:BB:CC:DD:EE:FF',
      name: 'CritServer',
      type: 'host',
      ip: '192.168.88.99',
      status: 'down',
      source: 'critical_retained',
      alert_mode: 'critical'
    };

    expect(getNodeAlerts(quietRetained)).toEqual([]);
    expect(getNodeAlerts(arpNode)).toEqual([]);
    expect(getNodeAlerts(critRetained).map((a) => a.label)).toEqual(['Desconectado (Crítico)']);

    const retainedSvg = renderStandaloneNodeCardSvg(quietRetained);
    expect(retainedSvg.querySelector('.sb-ghost-badge')).not.toBeNull();
    expect(retainedSvg.querySelector('.sb-alert-badge')).toBeNull();
    expect(retainedSvg.querySelector('rect[stroke-dasharray="2,3"]')).not.toBeNull();
    expect(retainedSvg.querySelector('g[opacity="0.62"]')).toBeNull();

    const arpSvg = renderStandaloneNodeCardSvg(arpNode);
    expect(arpSvg.querySelector('.sb-ghost-badge')).toBeNull();
    expect(arpSvg.querySelector('.sb-alert-badge')).toBeNull();
  });

  it('renders simple queues table inside router detail panel', () => {
    const router: TopologyNode = {
      id: 'router',
      name: 'MikroTik-Franco',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      queues: [
        {
          name: 'Balance-ISP1-Franco',
          rx_mbps: 1.5,
          tx_mbps: 0.4,
          bytes_in: 1024,
          bytes_out: 2048,
          packets_in: 100,
          packets_out: 80,
          queues_in: 2,
          queues_out: 0
        }
      ]
    };
    const panel = document.createElement('div');
    appendDetailSections(panel, router);
    expect(panel.textContent).toContain('Colas');
    expect(panel.textContent).toContain('Balance-ISP1-Franco');
    expect(panel.textContent).toContain('1.5/0.4');
    expect(panel.textContent).toContain('100/80');
    expect(panel.textContent).toContain('2/0');

    const gauges = nodeGauges(router);
    expect(gauges).toEqual([]);
    const expandedSvg = renderStandaloneNodeCardSvg(router);
    expect(expandedSvg.querySelector('.sb-queues-toggle')?.textContent).toContain('COLAS (1)');
    expect(expandedSvg.textContent).toContain('Balance-ISP1-Franco');
    expect(expandedSvg.textContent).toContain('1.5/0.4M');

    expect(toggleQueuesCollapsed(router.id)).toBe(true);
    const collapsedSvg = renderStandaloneNodeCardSvg(router);
    expect(collapsedSvg.querySelector('.sb-queues-toggle')?.textContent).toContain('COLAS (1)');
    expect(collapsedSvg.textContent).not.toContain('Balance-ISP1-Franco');
    expect(toggleQueuesCollapsed(router.id)).toBe(false);
  });

  it('renders collapsible ARP section header and triggers onToggleArpSection on click', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const toggled: string[] = [];
    renderTopologySvg(
      svg,
      {
        nodes: [
          { id: 'router', name: 'MikroTik', type: 'router', status: 'up' },
          { id: 'h-live', name: 'Live', type: 'host', status: 'up', source: 'fdb+arp' },
          { id: 'h-arp', name: 'ArpOnly', type: 'host', status: 'up', source: 'arp' }
        ],
        links: [
          { source: 'router', target: 'h-live', label: 'WIFI-2Ghtz', status: 'up' },
          { source: 'router', target: 'h-arp', status: 'up' }
        ],
        collectors: {},
        generated_at: 1000
      },
      {
        expandedParents: new Set(['router']),
        expandAllHosts: true,
        collapsedArpParents: new Set(),
        onToggleArpSection: (parentId) => toggled.push(parentId),
        isDragging: () => false,
        shouldSelect: () => true,
        onSelectNode: () => {},
        onToggleExpand: () => {},
        onHoverNode: () => {},
        onLeaveNode: () => {},
        onFitBounds: () => {}
      }
    );
    const hdr = svg.querySelector('.sb-arp-section-hdr');
    expect(hdr).not.toBeNull();
    expect(hdr?.textContent).toContain('Caché ARP / Desconectados (1)');
    expect(hdr?.textContent).toContain('Ocultar');
    hdr?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(toggled).toEqual(['router']);
  });

  it('preserves detail panel fieldset, scrollTop, and updates slices in place for same node', () => {
    const panel = document.createElement('div');
    const routerNode: TopologyNode = {
      ...ROUTER,
      saved: true,
      alert_mode: 'normal',
      detect_intruders: false
    };
    const onSaveNodeState = vi.fn(async () => true);
    const onSaveRouterIntruderPolicy = vi.fn(async () => true);
    const onClose = vi.fn();

    renderDetailPanel(
      panel,
      routerNode,
      undefined,
      onClose,
      onSaveNodeState,
      undefined,
      onSaveRouterIntruderPolicy,
      undefined,
      undefined,
      2
    );
    const firstFieldset = panel.querySelector('fieldset');
    expect(firstFieldset).not.toBeNull();
    panel.scrollTop = 120;

    renderDetailPanel(
      panel,
      routerNode,
      undefined,
      onClose,
      onSaveNodeState,
      undefined,
      onSaveRouterIntruderPolicy,
      undefined,
      undefined,
      2
    );
    expect(panel.querySelector('fieldset')).toBe(firstFieldset);
    expect(panel.scrollTop).toBe(120);

    renderDetailPanel(
      panel,
      { ...routerNode, cpu_pct: 55 },
      undefined,
      onClose,
      onSaveNodeState,
      undefined,
      onSaveRouterIntruderPolicy,
      undefined,
      undefined,
      5
    );
    expect(panel.querySelector('fieldset')).toBe(firstFieldset);
    expect(panel.scrollTop).toBe(120);
    expect(panel.querySelector('.sb-dp-policy-count')?.textContent).toContain('5');
    expect(panel.querySelector('.sb-dp-kv')?.textContent).toContain('55%');
    destroyDetailPanel(panel);
  });

  it('preserves alertsPanel scrollTop and skips DOM rebuild on identical updates', () => {
    const critNode: TopologyNode = {
      id: 'crit-sig-1',
      name: 'CritBox',
      type: 'host',
      status: 'up',
      cpu_pct: 95
    };
    const panel = createAlertsPanel('test-sig', { onSelectNode: vi.fn() });
    document.body.appendChild(panel.element);

    panel.update([critNode]);
    const firstItem = panel.element.querySelector('.sb-alert-item');
    const listEl = panel.element.querySelector<HTMLElement>('.sb-alerts-list');
    expect(firstItem).not.toBeNull();
    expect(listEl).not.toBeNull();
    if (listEl) {
      listEl.scrollTop = 45;
      listEl.dispatchEvent(new Event('scroll'));
    }

    panel.update([critNode]);
    expect(panel.element.querySelector('.sb-alert-item')).toBe(firstItem);
    expect(listEl?.scrollTop).toBe(45);

    panel.update([{ ...critNode, cpu_pct: 99 }]);
    expect(panel.element.querySelector('.sb-alerts-list')?.textContent).toContain('99%');
    expect(listEl?.scrollTop).toBe(45);

    panel.destroy();
  });

  it('colors offline and ARP wifi_client nodes slate gray and uses neutral link pill text when down', () => {
    const baseWifi: Extract<TopologyNode, { type: 'wifi_client' }> = {
      id: 'wifi-color-1',
      name: 'Redmi-Note-14-Pro-5G',
      type: 'wifi_client',
      ip: '192.168.88.35',
      mac: '46:F2:86:7D:1F:41',
      status: 'up',
      band: '5G'
    };

    // Online wifi_client keeps band colors
    expect(nodeColor({ ...baseWifi, status: 'up', band: '5G' })).toBe('#3b82f6');
    expect(nodeColor({ ...baseWifi, status: 'up', band: '2.4G' })).toBe('#14b8a6');
    expect(nodeColor({ ...baseWifi, status: 'up', band: undefined })).toBe('#16a34a');

    // Retained offline wifi_client uses slate gray matching ARP/disconnected hosts
    expect(
      nodeColor({
        ...baseWifi,
        status: 'down',
        source: 'offline_retained',
        band: '5G',
        alert_mode: 'normal'
      })
    ).toBe('#64748b');
    expect(
      nodeColor({
        ...baseWifi,
        status: 'down',
        source: 'offline_retained',
        band: '2.4G',
        alert_mode: 'ignored'
      })
    ).toBe('#64748b');

    // ARP / arp_fallback wifi_client uses slate gray
    expect(nodeColor({ ...baseWifi, status: 'arp', band: '5G' })).toBe('#64748b');
    expect(nodeColor({ ...baseWifi, status: 'up', source: 'arp_fallback', band: '5G' })).toBe(
      '#64748b'
    );

    // Critical retained down wifi_client falls through to down color (critical red border applied in rendererCards)
    expect(
      nodeColor({
        ...baseWifi,
        status: 'down',
        source: 'critical_retained',
        alert_mode: 'critical',
        band: '5G'
      })
    ).toBe('#52525b');

    // Rendered topology SVG uses neutral gray stripe and pill text for down offline_retained wifi_client
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const apNode: TopologyNode = {
      id: 'ap1',
      name: 'Archer BE400',
      type: 'ap',
      ip: '192.168.88.3',
      status: 'up'
    };
    const offlineWifi: TopologyNode = {
      ...baseWifi,
      id: 'w1',
      status: 'down',
      source: 'offline_retained',
      band: '5G',
      alert_mode: 'normal'
    };
    renderTopologySvg(
      svg,
      {
        nodes: [apNode, offlineWifi],
        links: [{ source: 'ap1', target: 'w1', label: '5G', status: 'down' }],
        generated_at: 1000
      },
      {
        expandedParents: new Set(),
        expandAllHosts: true,
        isDragging: () => false,
        shouldSelect: () => true,
        onSelectNode: vi.fn(),
        onToggleExpand: vi.fn(),
        onHoverNode: vi.fn(),
        onLeaveNode: vi.fn(),
        onFitBounds: vi.fn()
      }
    );

    const stripe = svg.querySelector('g[data-node-id="w1"] path.sb-card-stripe');
    expect(stripe?.getAttribute('fill')).toBe('#64748b');

    const pillTexts = [...svg.querySelectorAll('text')].filter((el) => el.textContent === '5G');
    expect(pillTexts).toHaveLength(1);
    expect(pillTexts[0]?.getAttribute('fill')).toBe('#cbd5e1');

    // Connector line for offline_retained wifi_client must be dotted slate gray like ARP
    const retainedLinkPaths = svg.querySelectorAll(
      '.sb-layer-links path:not(.sb-arp-section-link)'
    );
    expect(retainedLinkPaths).toHaveLength(1);
    expect(retainedLinkPaths[0]?.getAttribute('stroke')).toBe('#64748b');
    expect(retainedLinkPaths[0]?.getAttribute('stroke-dasharray')).toBe('2,3');
    expect(retainedLinkPaths[0]?.getAttribute('stroke-width')).toBe('1.2');
    expect(retainedLinkPaths[0]?.getAttribute('stroke-opacity')).toBe('0.55');
  });

  it('unifies dotted/dashed connector lines for offline_retained, arp, down, and online wifi links', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const ap: TopologyNode = { id: 'ap1', name: 'AP', type: 'ap', status: 'up' };
    const retainedWifi: TopologyNode = {
      id: 'w-ret',
      name: 'RetainedWiFi',
      type: 'wifi_client',
      status: 'down',
      source: 'offline_retained',
      band: '5G',
      alert_mode: 'normal'
    };
    const arpWifi: TopologyNode = {
      id: 'w-arp',
      name: 'ArpWiFi',
      type: 'wifi_client',
      status: 'arp',
      band: '5G'
    };
    const downCam: TopologyNode = {
      id: 'cam-down',
      name: 'CamDown',
      type: 'camera',
      status: 'down'
    };
    const onlineWifi: TopologyNode = {
      id: 'w-up',
      name: 'OnlineWiFi',
      type: 'wifi_client',
      status: 'up',
      band: '5G'
    };

    renderTopologySvg(
      svg,
      {
        nodes: [ap, retainedWifi, arpWifi, downCam, onlineWifi],
        links: [
          { source: 'ap1', target: 'w-ret', label: '5G', status: 'down', band: '5G' },
          { source: 'ap1', target: 'w-arp', status: 'arp', band: '5G' },
          { source: 'ap1', target: 'cam-down', status: 'down' },
          { source: 'ap1', target: 'w-up', status: 'up', band: '5G' }
        ],
        generated_at: 1000
      },
      {
        expandedParents: new Set(),
        expandAllHosts: true,
        isDragging: () => false,
        shouldSelect: () => true,
        onSelectNode: vi.fn(),
        onToggleExpand: vi.fn(),
        onHoverNode: vi.fn(),
        onLeaveNode: vi.fn(),
        onFitBounds: vi.fn()
      }
    );

    const paths = [...svg.querySelectorAll('.sb-layer-links path:not(.sb-arp-section-link)')];
    expect(paths).toHaveLength(4);
    // 0: offline_retained wifi_client (even when link.band is set) -> dotted slate gray
    expect(paths[0]?.getAttribute('stroke')).toBe('#64748b');
    expect(paths[0]?.getAttribute('stroke-dasharray')).toBe('2,3');
    expect(paths[0]?.getAttribute('stroke-width')).toBe('1.2');
    expect(paths[0]?.getAttribute('stroke-opacity')).toBe('0.55');
    // 1: arp wifi_client -> dotted slate gray (not blue)
    expect(paths[1]?.getAttribute('stroke')).toBe('#64748b');
    expect(paths[1]?.getAttribute('stroke-dasharray')).toBe('2,3');
    expect(paths[1]?.getAttribute('stroke-width')).toBe('1.2');
    expect(paths[1]?.getAttribute('stroke-opacity')).toBe('0.55');
    // 2: non-retained down camera -> dashed gray
    expect(paths[2]?.getAttribute('stroke')).toBe('#52525b');
    expect(paths[2]?.getAttribute('stroke-dasharray')).toBe('5,4');
    // 3: online 5G wifi_client -> dashed blue
    expect(paths[3]?.getAttribute('stroke')).toBe('#3b82f6');
    expect(paths[3]?.getAttribute('stroke-dasharray')).toBe('6,4');
  });

  it('implements Option C visual separation for 2.4G teal, hub slate, warning, critical, and intruder cards', () => {
    expect(nodeColor({ id: 'hub:1', name: 'Dumb Hub', type: 'hub', status: 'up' })).toBe('#94a3b8');
    expect(
      nodeColor({
        id: 'cam:drop',
        name: 'Cam 1',
        type: 'camera',
        status: 'down',
        dropped: true
      })
    ).toBe('#f59e0b');
    expect(stripeGlyphColor('#14b8a6')).toBe('#18181b');
    expect(stripeGlyphColor('#94a3b8')).toBe('#18181b');

    const apNode: TopologyNode = {
      id: 'ap:1',
      name: 'Archer BE400',
      type: 'ap',
      ip: '192.168.88.3',
      status: 'up'
    };
    const wifi24: TopologyNode = {
      id: 'w:24',
      name: 'Luz WiZ',
      type: 'wifi_client',
      ip: '192.168.88.7',
      status: 'up',
      band: '2.4G',
      rssi: -58
    };
    const warn5g: TopologyNode = {
      id: 'w:warn',
      name: 'Notebook Franco A15',
      type: 'wifi_client',
      ip: '192.168.88.252',
      status: 'up',
      band: '5G',
      rssi: -55,
      temp_c: 76
    };
    const critWired: TopologyNode = {
      id: 'h:crit',
      name: 'NAS Franco',
      type: 'host',
      ip: '192.168.88.200',
      status: 'up',
      cpu_pct: 95
    };
    const intruder: TopologyNode = {
      id: 'h:intr',
      name: 'Unknown',
      type: 'host',
      ip: '192.168.88.99',
      status: 'up',
      saved: false,
      is_intruder: true
    };
    const downInactive: TopologyNode = {
      id: 'h:downinactive',
      name: 'Down Inactive',
      type: 'host',
      status: 'down',
      alert_mode: 'ignored'
    };
    const arpFallbackWarn: TopologyNode = {
      id: 'h:arpwarn',
      name: 'ARP Warn',
      type: 'host',
      status: 'up',
      source: 'arp_fallback',
      temp_c: 75
    };
    const offlineIntruder: TopologyNode = {
      id: 'h:offintr',
      name: 'Offline Intruder',
      type: 'host',
      status: 'down',
      source: 'offline_retained',
      saved: false,
      is_intruder: true
    };

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    renderTopologySvg(
      svg,
      {
        nodes: [
          apNode,
          wifi24,
          warn5g,
          critWired,
          intruder,
          downInactive,
          arpFallbackWarn,
          offlineIntruder
        ],
        links: [
          { source: 'ap:1', target: 'w:24', band: '2.4G', rssi: -58, status: 'up' },
          { source: 'ap:1', target: 'w:warn', band: '2.4G', rssi: -55, status: 'stale' }
        ]
      },
      {
        expandedParents: new Set<string>(['ap:1']),
        expandAllHosts: true,
        isDragging: () => false,
        shouldSelect: () => true,
        onSelectNode: vi.fn(),
        onToggleExpand: vi.fn(),
        onHoverNode: vi.fn(),
        onLeaveNode: vi.fn(),
        onFitBounds: vi.fn()
      }
    );

    const links = [...svg.querySelectorAll('.sb-layer-links path:not(.sb-arp-section-link)')];
    expect(links[0]?.getAttribute('stroke')).toBe('#14b8a6');
    expect(links[1]?.getAttribute('stroke')).toBe('#f59e0b');
    const pillTexts = [...svg.querySelectorAll('text[fill="#ccfbf1"]')];
    expect(pillTexts.length).toBeGreaterThan(0);

    // Warning 5G card preserves blue stripe, amber border/fill, warn halo, no hazard stripes
    const warnSvg = renderStandaloneNodeCardSvg(warn5g);
    expect(warnSvg.querySelector('path.sb-card-stripe')?.getAttribute('fill')).toBe('#3b82f6');
    expect(warnSvg.querySelector('rect[fill="#2a2216"]')).not.toBeNull();
    expect(warnSvg.querySelector('rect[stroke="#f59e0b"]')).not.toBeNull();
    expect(warnSvg.querySelector('.sb-warn-halo')).not.toBeNull();
    expect(warnSvg.querySelector('.sb-intruder-hazard')).toBeNull();

    // Critical non-intruder wired card preserves green stripe, red border/fill, crit halo, no hazard
    const critSvg = renderStandaloneNodeCardSvg(critWired);
    expect(critSvg.querySelector('path.sb-card-stripe')?.getAttribute('fill')).toBe('#16a34a');
    expect(critSvg.querySelector('rect[fill="#2b1d20"]')).not.toBeNull();
    expect(critSvg.querySelector('rect[stroke="#ef4444"]')).not.toBeNull();
    expect(critSvg.querySelector('.sb-crit-halo')).not.toBeNull();
    expect(critSvg.querySelector('.sb-intruder-hazard')).toBeNull();

    // Intruder card keeps red stripe, hazard stripes, and crit halo
    const intrSvg = renderStandaloneNodeCardSvg(intruder);
    expect(intrSvg.querySelector('path.sb-card-stripe')?.getAttribute('fill')).toBe('#ef4444');
    expect(intrSvg.querySelector('.sb-intruder-hazard')).not.toBeNull();
    expect(intrSvg.querySelector('.sb-crit-halo')).not.toBeNull();

    // Edge cases via injected alertsById: down+hasWarn keeps opacity 0.62, offline_retained+hasWarn keeps solid amber border, offline intruder keeps 2,3
    const edgeLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const warnOnlyAlert = [
      {
        icon: 'temp' as const,
        level: 'warn' as const,
        label: 'Temp 75°C',
        category: 'temp' as const,
        signalKey: 'temp:cpu'
      }
    ];
    const downWarnNode: TopologyNode = {
      id: 'h:downwarn',
      name: 'Down Warn',
      type: 'host',
      status: 'down'
    };
    const retainedWarnNode: TopologyNode = {
      id: 'h:retwarn',
      name: 'Retained Warn',
      type: 'host',
      status: 'down',
      source: 'offline_retained',
      alert_mode: 'normal'
    };
    const edgeCb = {
      expandedParents: new Set<string>(),
      expandAllHosts: true,
      alertsById: new Map([
        [downWarnNode.id, warnOnlyAlert],
        [retainedWarnNode.id, warnOnlyAlert]
      ]),
      isDragging: () => false,
      shouldSelect: () => false,
      onSelectNode: vi.fn(),
      onToggleExpand: vi.fn(),
      onHoverNode: vi.fn(),
      onLeaveNode: vi.fn()
    };
    renderTopologyNode(edgeLayer, downWarnNode, { x: 0, y: 0 }, undefined, 0, 0, edgeCb);
    renderTopologyNode(edgeLayer, retainedWarnNode, { x: 0, y: 0 }, undefined, 0, 0, edgeCb);
    const downWarnG = edgeLayer.querySelector('[data-node-id="h:downwarn"]');
    expect(downWarnG?.getAttribute('opacity')).toBe('0.62');
    expect(downWarnG?.querySelector('rect[fill="#2a2216"]')).not.toBeNull();
    expect(downWarnG?.querySelector('rect[stroke="#f59e0b"]')).not.toBeNull();
    expect(downWarnG?.querySelector('.sb-warn-halo')).not.toBeNull();
    const retainedWarnG = edgeLayer.querySelector('[data-node-id="h:retwarn"]');
    expect(
      retainedWarnG?.querySelector('rect[stroke="#f59e0b"]')?.getAttribute('stroke-dasharray')
    ).toBeNull();
    expect(retainedWarnG?.querySelector('.sb-warn-halo')).not.toBeNull();

    const downInactiveSvg = renderStandaloneNodeCardSvg(downInactive);
    expect(downInactiveSvg.querySelector('g')?.getAttribute('opacity')).toBe('0.62');
    const arpFallbackWarnSvg = renderStandaloneNodeCardSvg(arpFallbackWarn);
    expect(
      arpFallbackWarnSvg.querySelector('rect[stroke="#f59e0b"]')?.getAttribute('stroke-dasharray')
    ).toBeNull();
    const offlineIntruderSvg = renderStandaloneNodeCardSvg(offlineIntruder);
    expect(
      offlineIntruderSvg.querySelector('rect[stroke="#ef4444"]')?.getAttribute('stroke-dasharray')
    ).toBe('2,3');
  });

  it('tracks alertsPanel scrollTop passively without reading scrollTop during render()', () => {
    const critNode: TopologyNode = {
      id: 'crit-scroll-1',
      name: 'ScrollBox',
      type: 'host',
      status: 'up',
      cpu_pct: 95
    };
    const panel = createAlertsPanel('test-scroll-passive', { onSelectNode: vi.fn() });
    document.body.appendChild(panel.element);

    const listEl = panel.element.querySelector<HTMLElement>('.sb-alerts-list');
    expect(listEl).not.toBeNull();
    if (!listEl) return;

    let storedScrollTop = 0;
    let getterReads = 0;
    Object.defineProperty(listEl, 'scrollTop', {
      configurable: true,
      get: () => {
        getterReads += 1;
        return storedScrollTop;
      },
      set: (value: number) => {
        storedScrollTop = value;
      }
    });

    panel.update([critNode]);
    expect(getterReads).toBe(0);

    // Simulate a real user scroll event updating the cached position
    storedScrollTop = 120;
    listEl.dispatchEvent(new Event('scroll'));
    const readsAfterScrollEvent = getterReads;

    // Subsequent update restores 120 without reading scrollTop inside render()
    panel.update([{ ...critNode, cpu_pct: 99 }]);
    expect(getterReads).toBe(readsAfterScrollEvent);
    expect(storedScrollTop).toBe(120);

    panel.destroy();
    expect(() => listEl.dispatchEvent(new Event('scroll'))).not.toThrow();
  });

  it('keeps alertsPanel filter checkboxes mounted on telemetry-only updates and restores focus on alert items', () => {
    const critNode: TopologyNode = {
      id: 'crit-focus-1',
      name: 'FocusBox',
      type: 'host',
      status: 'up',
      cpu_pct: 95
    };
    const panel = createAlertsPanel('test-focus-keep', { onSelectNode: vi.fn() });
    document.body.appendChild(panel.element);
    panel.update([critNode]);

    const critChk = panel.element.querySelector<HTMLInputElement>(
      'input[data-filter-key="sev:crit"]'
    );
    const firstItemBtn = panel.element.querySelector<HTMLButtonElement>('.sb-alert-item');
    expect(critChk).not.toBeNull();
    expect(firstItemBtn).not.toBeNull();
    firstItemBtn?.focus();

    // Telemetry tick (cpu_pct 95 -> 98) must NOT recreate filter checkboxes and must keep focus on item button
    panel.update([{ ...critNode, cpu_pct: 98 }]);
    expect(panel.element.querySelector('input[data-filter-key="sev:crit"]')).toBe(critChk);
    const activeAfter = document.activeElement as HTMLButtonElement | null;
    expect(activeAfter?.classList.contains('sb-alert-item')).toBe(true);
    expect(activeAfter?.dataset.alertNodeId).toBe('crit-focus-1');

    panel.destroy();
  });

  it('includes visible anchor tab label in aria-label for WCAG 2.5.3 compliance', () => {
    const makeWolNode = (
      id: string,
      name: string,
      portSpeedMbps: number | null = null
    ): TopologyNode => ({
      id,
      name,
      type: 'host',
      ip: '192.168.88.250',
      mac: 'A0:36:BC:AC:E5:1A',
      status: 'down',
      source: 'anchored_wol',
      saved: true,
      wol_enabled: true,
      wol_standby: true,
      anchored_port: {
        switch_id: 'sw1',
        if_index: 5,
        port_label: 'Ether 5',
        last_fdb_ts: 1000,
        last_speed_mbps: 1000,
        port_status: 'up',
        port_speed_mbps: portSpeedMbps
      }
    });

    const layer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const cb = {
      expandedParents: new Set<string>(),
      expandAllHosts: true,
      isDragging: () => false,
      shouldSelect: () => true,
      onSelectNode: vi.fn(),
      onToggleExpand: vi.fn(),
      onHoverNode: vi.fn(),
      onLeaveNode: vi.fn(),
      onWakeNode: vi.fn()
    };

    renderTopologyNode(
      layer,
      makeWolNode('wol-100', 'Franco-PC', 100),
      { x: 0, y: 0 },
      undefined,
      0,
      0,
      cb
    );
    renderTopologyNode(
      layer,
      makeWolNode('wol-plain', 'NAS Franco'),
      { x: 0, y: 200 },
      undefined,
      0,
      0,
      cb
    );

    const tabs = [...layer.querySelectorAll('.sb-anchor-tab-interactive')];
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) {
      const visibleText = tab.querySelector('text')?.textContent?.trim() ?? '';
      const ariaLabel = tab.getAttribute('aria-label') ?? '';
      expect(visibleText.length).toBeGreaterThan(0);
      expect(ariaLabel.startsWith(visibleText)).toBe(true);
    }
  });

  it('associates alias label with input via htmlFor/id and avoids orphaned labels in hypervisor editor', () => {
    const hostPanel = document.createElement('div');
    document.body.appendChild(hostPanel);

    const vmNode: TopologyNode = {
      id: 'vm:test',
      name: 'VM-App-01',
      type: 'host',
      ip: '192.168.88.50',
      status: 'up',
      saved: true
    };
    renderDetailPanel(
      hostPanel,
      vmNode,
      undefined,
      () => {},
      undefined,
      async () => true
    );

    const aliasLabel = hostPanel.querySelector<HTMLLabelElement>('label.sb-dp-alias-label');
    const aliasInput = hostPanel.querySelector<HTMLInputElement>('input.sb-dp-alias-input');
    expect(aliasLabel).not.toBeNull();
    expect(aliasInput).not.toBeNull();
    expect(aliasLabel?.htmlFor.length).toBeGreaterThan(0);
    expect(aliasLabel?.htmlFor).toBe(aliasInput?.id);
    expect(aliasLabel?.control).toBe(aliasInput);
    expect(hostPanel.querySelector('.sb-dp-alias-row input.sb-dp-alias-input')).toBe(aliasInput);

    const hvHost = document.createElement('div');
    const cleanupHv = appendHypervisorEditor(hvHost, vmNode, async () => true);
    expect(hvHost.querySelectorAll('label')).toHaveLength(0);
    expect(hvHost.querySelector('.sb-dp-k')?.textContent).toBe('Hipervisor / Notas VM');
    const hvInputs = hvHost.querySelectorAll<HTMLInputElement>('input.sb-dp-hv-input');
    expect(hvInputs).toHaveLength(2);
    for (const input of hvInputs) {
      expect(input.getAttribute('aria-label')?.length).toBeGreaterThan(0);
    }

    cleanupHv();
    destroyDetailPanel(hostPanel);
    hostPanel.remove();
  });

  it('emits critical offline alert and red card styling for critical hosts in arp status', () => {
    const critArpNas: TopologyNode = {
      id: 'dev:24:5E:BE:41:1C:DE',
      name: 'NAS Franco',
      type: 'host',
      ip: '192.168.88.200',
      mac: '24:5E:BE:41:1C:DE',
      status: 'arp',
      source: 'arp_fallback',
      saved: true,
      alert_mode: 'critical',
      wol_enabled: true
    };
    const normalArpHost: TopologyNode = {
      ...critArpNas,
      id: 'dev:24:5E:BE:41:1C:DF',
      alert_mode: 'normal'
    };

    expect(getNodeAlerts(critArpNas)).toEqual([
      {
        icon: 'offline',
        level: 'crit',
        label: 'Desconectado (Crítico)',
        category: 'offline',
        signalKey: 'offline'
      }
    ]);
    expect(getNodeAlerts(normalArpHost)).toEqual([]);

    const svg = renderStandaloneNodeCardSvg(critArpNas);
    expect(svg.querySelector('rect[fill="#2b1d20"]')).not.toBeNull();
    const borderRect = svg.querySelector('rect[stroke="#ef4444"]');
    expect(borderRect).not.toBeNull();
    expect(borderRect?.getAttribute('stroke-dasharray')).toBeNull();
    expect(svg.querySelector('.sb-crit-halo')).not.toBeNull();
  });

  it('toggles .sb-motion-reduced and hazard pattern animation based on HIGH_ALERT_MOTION_THRESHOLD', () => {
    const buildIntruderNodes = (count: number): TopologyNode[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `h:int-${String(idx)}`,
        name: `Intruder ${String(idx)}`,
        type: 'host',
        status: 'up',
        saved: false,
        is_intruder: true
      }));
    const cb = {
      expandedParents: new Set<string>(),
      expandAllHosts: true,
      isDragging: () => false,
      shouldSelect: () => false,
      onSelectNode: () => {},
      onToggleExpand: () => {},
      onHoverNode: () => {},
      onLeaveNode: () => {},
      onFitBounds: () => {}
    };

    const lowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    renderTopologySvg(lowSvg, { nodes: buildIntruderNodes(20), links: [] }, cb);
    expect(lowSvg.classList.contains('sb-motion-reduced')).toBe(false);
    expect(lowSvg.querySelector('defs pattern .sb-intruder-hazard-scroll')).not.toBeNull();

    const highSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    renderTopologySvg(highSvg, { nodes: buildIntruderNodes(21), links: [] }, cb);
    expect(highSvg.classList.contains('sb-motion-reduced')).toBe(true);
    expect(highSvg.querySelector('defs pattern .sb-intruder-hazard-scroll')).toBeNull();
  });

  it('preserves title text node, identity chips, and active text selections across telemetry refreshes', () => {
    const panel = document.createElement('aside');
    document.body.appendChild(panel);
    const baseNode: TopologyNode = {
      id: 'dev:E4:5F:01:3E:99:28',
      name: 'ADMIN | 3 | Sistemas IT | Franco Pellegrini | Honeypot',
      router_comment: 'Honeypot',
      type: 'host',
      ip: '192.168.0.253',
      mac: 'E4:5F:01:3E:99:28',
      status: 'up',
      cpu_pct: 1,
      mem_used_pct: 5
    };
    renderDetailPanel(panel, baseNode, undefined, () => {});
    const titleEl = panel.querySelector('.sb-dp-title') as HTMLElement;
    const titleTextNode = titleEl.firstChild;
    const chipsHost = panel.querySelector('.sb-dp-names') as HTMLElement;
    const firstChipNode = chipsHost.firstChild;
    const kvHost = panel.querySelector('.sb-dp-kv') as HTMLElement;
    const initialKvHtml = kvHost.innerHTML;

    // 1. Telemetry change only: title text node and chips must stay identical DOM nodes
    renderDetailPanel(panel, { ...baseNode, cpu_pct: 42 }, undefined, () => {});
    expect(titleEl.firstChild).toBe(titleTextNode);
    expect(chipsHost.firstChild).toBe(firstChipNode);
    expect(kvHost.textContent).toContain('42%');

    // 2. Active non-collapsed selection inside kvHost: must defer DOM replacement
    const kvTextNode = kvHost.firstChild?.firstChild ?? kvHost.firstChild;
    const selSpy = vi.spyOn(globalThis, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: kvTextNode,
      focusNode: kvTextNode,
      getRangeAt: () => ({ commonAncestorContainer: kvHost })
    } as unknown as Selection);
    const prevKvHtml = kvHost.innerHTML;
    renderDetailPanel(panel, { ...baseNode, cpu_pct: 88 }, undefined, () => {});
    expect(kvHost.innerHTML).toBe(prevKvHtml);
    expect(kvHost.textContent).not.toContain('88%');

    // 3. Once selection clears, the deferred update applies on the next refresh
    selSpy.mockReturnValue({
      isCollapsed: true,
      rangeCount: 0,
      anchorNode: null,
      focusNode: null,
      getRangeAt: () => ({ commonAncestorContainer: document.body })
    } as unknown as Selection);
    renderDetailPanel(panel, { ...baseNode, cpu_pct: 88 }, undefined, () => {});
    expect(kvHost.textContent).toContain('88%');
    expect(kvHost.innerHTML).not.toBe(initialKvHtml);

    // 4. Spanning selection (anchor/focus outside kvHost, intersectsNode(kvHost) === true) also defers
    selSpy.mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: titleEl,
      focusNode: panel.querySelector('.sb-dp-sections-slot'),
      getRangeAt: () => ({
        commonAncestorContainer: panel,
        intersectsNode: (node: Node) => node === kvHost
      })
    } as unknown as Selection);
    renderDetailPanel(panel, { ...baseNode, cpu_pct: 91 }, undefined, () => {});
    expect(kvHost.textContent).toContain('88%');
    expect(kvHost.textContent).not.toContain('91%');

    selSpy.mockRestore();
    destroyDetailPanel(panel);
    panel.remove();
  });

  it('defers alertsPanel list rebuild when user has active text selection inside it', () => {
    const panel = createAlertsPanel('test-sel-guard', { onSelectNode: vi.fn() });
    document.body.appendChild(panel.element);
    const alertNode: TopologyNode = {
      id: 'dev:AA:BB:CC:00:00:99',
      name: 'Critical Server',
      type: 'host',
      ip: '192.168.0.99',
      status: 'down',
      saved: true,
      alert_mode: 'critical'
    };
    panel.update([alertNode]);
    const listEl = panel.element.querySelector('.sb-alerts-list') as HTMLElement;
    const firstItem = listEl.querySelector('.sb-alert-item');
    expect(firstItem).not.toBeNull();

    const selSpy = vi.spyOn(globalThis, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: firstItem,
      focusNode: firstItem,
      getRangeAt: () => ({ commonAncestorContainer: listEl })
    } as unknown as Selection);
    panel.update([{ ...alertNode, name: 'Critical Server Renamed' }]);
    expect(listEl.querySelector('.sb-alert-item')).toBe(firstItem);

    selSpy.mockRestore();
    panel.update([{ ...alertNode, name: 'Critical Server Renamed' }]);
    expect(listEl.querySelector('.sb-alert-item')).not.toBe(firstItem);
    panel.destroy();
    panel.element.remove();
  });
});
