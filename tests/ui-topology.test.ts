// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyLink, TopologyNode, TopologyPayload } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import { fullestDisk, gaugeColorPct, getNodeAlerts, nodeGauges, nodeSize } from '../src/ui/gauges.ts';
import { computeLayout, TRUNK_OFFSET_Y } from '../src/ui/layout.ts';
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
        name: 'Disk 1',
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
        name: 'HDD1',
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
    expect(gaugeColorPct(92, 75, 90)).toBe('#ef4444');
    expect(gaugeColorPct(80, 75, 90)).toBe('#f59e0b');
    expect(gaugeColorPct(20, 75, 90)).toBe('#22c55e');

    const nasGauges = nodeGauges(NAS);
    expect(nasGauges.map((g) => g.label)).toEqual(['CPU', 'RAM', 'HDD°', 'FAN', 'DSK']);
    expect(nodeSize(NAS).w).toBeGreaterThanOrEqual(168);

    const nvrAlerts = getNodeAlerts(NVR);
    expect(nvrAlerts.some((a) => a.label.includes('sectores reasignados'))).toBe(true);
    expect(nvrAlerts.some((a) => a.label.includes('camara'))).toBe(true);

    const wifiAlerts = getNodeAlerts(WIFI_CLIENT);
    expect(wifiAlerts.some((a) => a.label.includes('Senal debil'))).toBe(true);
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
    renderDetailPanel(hostEl, NAS, new Map(), () => {});
    expect(hostEl.textContent).toContain('NAS Franco');
    expect(hostEl.textContent).toContain('Discos HDD');
    expect(hostEl.textContent).toContain('WD80EFZZ');

    renderDetailPanel(hostEl, NVR, new Map(), () => {});
    expect(hostEl.textContent).toContain('NVR Pellegrini');
    expect(hostEl.textContent).toContain('SMART HDD 1');
    expect(hostEl.textContent).toContain('Discos HDD');
  });
});

describe('ui/plugin', () => {
  it('mounts, refreshes, and destroys cleanly in jsdom without apiKey', async () => {
    const payload: TopologyPayload = {
      site: 'Homelab',
      nodes: [ROUTER, NAS, NVR, WIFI_CLIENT],
      links: LINKS,
      meta: { ui_expand_all_hosts: true }
    };
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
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
      fetcher: mockFetch as typeof fetch
    });
    await handle.refresh();
    expect(container.querySelector('.sb-topo-root')).not.toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
    handle.destroy();
    expect(container.innerHTML).toBe('');
    container.remove();
  });

  it('exports mountTopologyWidget from built dist/plugin/index.js', async () => {
    const built = await import('../dist/plugin/index.js');
    expect(typeof built.mountTopologyWidget).toBe('function');
  });
});
