// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import type { TopologyNode } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import { renderHistoryCharts } from '../src/ui/historyView.ts';
import { renderStatusBar, renderTopologySvg, showTooltip } from '../src/ui/renderer.ts';
import { drawPill, drawSignalPill, formatRateCompact } from '../src/ui/rendererPills.ts';
import { svgEl } from '../src/ui/svgDom.ts';

describe('ui/historyView', () => {
  it('renders device, WAN, and switch port charts and handles empty points', () => {
    const container = document.createElement('div');
    renderHistoryCharts(container, {
      devices: {
        Router: [
          { ts: 100, cpu_pct_avg: 12, cpu_pct_max: 24, mem_used_pct_avg: 40 },
          { ts: 200, cpu_pct_avg: 18, cpu_pct_max: 30, mem_used_pct_avg: 42 }
        ]
      },
      wans: {
        'ether1-WAN': [
          { ts: 100, rx_mbps_avg: 10, tx_mbps_avg: 4 },
          { ts: 200, rx_mbps_avg: 15, tx_mbps_avg: 6 }
        ]
      },
      switch_ports: {
        Port1: [
          { ts: 100, rx_mbps_avg: 50, tx_mbps_avg: 20 },
          { ts: 200, rx_mbps_avg: 60, tx_mbps_avg: 25 }
        ]
      }
    });
    expect(container.querySelectorAll('.sb-chart-card').length).toBeGreaterThanOrEqual(3);

    renderHistoryCharts(container, { router: [] });
    expect(container.innerHTML).toBe('');
  });
});

describe('ui/renderer & detailTables', () => {
  it('renders status bar, tooltip, pills, and full SVG graph', () => {
    const statusBar = document.createElement('div');
    renderStatusBar(statusBar, {
      router: { online: true, age_seconds: 5, online_count: 2, total_count: 2 },
      switch: { online: false, age_seconds: 12, online_count: 0, total_count: 1 },
      wifi: { online: true, stale: true, age_seconds: 20 },
      nvr: { online: true, stale: false, age_seconds: 8 }
    });
    expect(statusBar.textContent).toContain('Routers 2/2');
    expect(statusBar.textContent).toContain('Wi-Fi');

    const g = svgEl('g');
    drawPill(g, 50, 50, ['Line 1', 'Line 2'], '#22c55e', '#fff', 9);
    drawSignalPill(g, 50, 80, '5G', -62, '#3b82f6', '#fff', 8.5);
    expect(g.children.length).toBeGreaterThan(4);
    expect(formatRateCompact(10, 5)).toBe('10/5M');
    expect(formatRateCompact(null, null)).toBe('');

    const host = document.createElement('div');
    const tooltip = document.createElement('div');
    const swNode: TopologyNode = {
      id: 'sw1',
      name: 'CoreSwitch',
      type: 'switch',
      ip: '192.168.88.2',
      status: 'up',
      ports_up: 1,
      ports_total: 2,
      details: {
        ports: [
          {
            port: 'Port1',
            display: 'Port1',
            status: 'up',
            speed_mbps: 1000,
            rx_mbps: 10,
            tx_mbps: 2,
            is_uplink: true
          },
          { port: 'Port2', display: 'Port2', status: 'down', speed_mbps: 0 }
        ]
      }
    };
    const apNode: TopologyNode = {
      id: 'ap1',
      name: 'Living AP',
      type: 'ap',
      ip: '192.168.88.3',
      status: 'up',
      details: {
        ports: [{ port: 'LAN1', status: 'up', speed_mbps: 100, duplex: 'full' }],
        mlo: { mlo_2g: true, mlo_5g: false }
      }
    };
    const routerNode: TopologyNode = {
      id: 'r1',
      name: 'Router',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      details: {
        interfaces: [{ name: 'ether1-WAN', status: 'up', rx_mbps: 20, tx_mbps: 5 }]
      }
    };

    const panel = document.createElement('div');
    renderDetailPanel(panel, swNode, undefined, () => {});
    expect(panel.textContent).toContain('Puertos');
    renderDetailPanel(panel, apNode, undefined, () => {});
    expect(panel.textContent).toContain('Puertos Ethernet');
    renderDetailPanel(panel, routerNode, undefined, () => {});
    expect(panel.textContent).toContain('Interfaces');

    showTooltip(tooltip, host, new MouseEvent('mousemove', { clientX: 50, clientY: 50 }), swNode);
    expect(tooltip.style.display).toBe('block');

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    renderTopologySvg(
      svg,
      {
        nodes: [routerNode, swNode, apNode],
        links: [
          { source: 'r1', target: 'sw1', label: 'Port1', status: 'up', rx_mbps: 10, tx_mbps: 2 },
          { source: 'r1', target: 'ap1', label: 'LAN AP', status: 'up' }
        ]
      },
      {
        expandedParents: new Set(),
        expandAllHosts: false,
        isDragging: () => false,
        shouldSelect: () => true,
        onSelectNode: () => {},
        onToggleExpand: () => {},
        onHoverNode: () => {},
        onLeaveNode: () => {},
        onFitBounds: () => {}
      }
    );
    expect(svg.querySelectorAll('path')).toHaveLength(2);
  });
});
