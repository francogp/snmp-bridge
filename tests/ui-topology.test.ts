// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import { fullestDisk } from '../src/shared/diskFormat.ts';
import type { TopologyLink, TopologyNode, TopologyPayload } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import { nodeGauges } from '../src/ui/gauges.ts';
import { computeLayout, TRUNK_OFFSET_Y } from '../src/ui/layout.ts';
import { getNodeAlerts } from '../src/ui/nodeAlerts.ts';
import { nodeSize } from '../src/ui/nodeGeometry.ts';
import { mountTopologyWidget } from '../src/ui/plugin.ts';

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
    expect(nvrAlerts.some((a) => a.label.includes('camara'))).toBe(true);

    const wifiAlerts = getNodeAlerts(WIFI_CLIENT);
    expect(wifiAlerts.some((a) => a.label.includes('Senal debil'))).toBe(true);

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
    expect(critAlerts.some((a) => a.label === 'Offline')).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('HDD degraded'))).toBe(true);
    expect(critAlerts.some((a) => a.label.includes('SMART failing'))).toBe(true);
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
      temp_c: 68,
      hdd_temp_c: 50,
      storage_used_pct: 82
    };
    const warnAlerts = getNodeAlerts(warnNode);
    expect(warnAlerts.some((a) => a.label === 'Sin actualizar')).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('CPU 78%'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('RAM 88%'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('Temp 68'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('alto'))).toBe(true);
    expect(warnAlerts.some((a) => a.label.includes('Disco 82%'))).toBe(true);

    const droppedCam: TopologyNode = { id: 'cam1', name: 'Cam1', type: 'camera', dropped: true };
    expect(getNodeAlerts(droppedCam).some((a) => a.label === 'Camara caida')).toBe(true);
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
    expect(hostEl.textContent).toContain('8/10 UP');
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
    expect(hostEl.textContent).toContain('2.4G ON · 5G OFF');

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
    expect(hostEl.textContent).toContain('3/4 online');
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
      real_name: 'Switch Real',
      custom_name: 'MyHub',
      alias: 'HubAlias',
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
      if (url.includes('/topology/prefs')) {
        return new Response(JSON.stringify({ expand_all_hosts: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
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
});
