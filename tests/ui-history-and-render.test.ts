// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyNode } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import {
  listHistoryFilterOptions,
  renderHistoryCharts,
  renderNodeHistoryCharts,
  splitPortChartTitle
} from '../src/ui/historyView.ts';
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

  it('splits port chart titles with real name first and filters cleanly', () => {
    expect(splitPortChartTitle('SFP1 (OFI-CEVT-001361)')).toEqual({
      primary: 'OFI-CEVT-001361',
      secondary: 'SFP1'
    });
    expect(splitPortChartTitle('SFP12')).toEqual({ primary: 'SFP12' });
    expect(splitPortChartTitle('SFP1 ()')).toEqual({ primary: 'SFP1 ()' });
    expect(splitPortChartTitle('SFP1 (Rack A (PB))')).toEqual({
      primary: 'Rack A (PB)',
      secondary: 'SFP1'
    });

    const container = document.createElement('div');
    const historyData = {
      devices: {
        'SW-Temp-Only': [
          { ts: 100, temp_c_avg: 42.5, temp_c_max: 44.0 },
          { ts: 200, temp_c_avg: 43.0, temp_c_max: 45.0 }
        ],
        'Host-No-Temp': [
          { ts: 100, cpu_pct_avg: 12, cpu_pct_max: 24, mem_used_pct_avg: 40, temp_c_avg: 0 }
        ]
      },
      switch_ports: {
        'SFP1 (OFI-CEVT-001361)': [{ ts: 100, rx_mbps_avg: 50, tx_mbps_avg: 20 }]
      }
    };
    renderHistoryCharts(container, historyData);
    const headings = [...container.querySelectorAll('h3')].map((h) => h.textContent);
    expect(headings).toContain('OFI-CEVT-001361 (SFP1)');
    expect(container.textContent).not.toContain('Switch SFP1');
    expect(container.textContent).not.toContain('(Mbps)');
    expect(container.textContent).not.toContain('(CPU/RAM %)');
    // Switch without CPU/RAM still gets its °C chart; Host-No-Temp with temp_c_avg=0 does not
    expect(container.querySelectorAll('.sb-chart-card')).toHaveLength(3);
    expect(container.querySelector('.sb-chart-title-secondary')?.textContent).toBe('(SFP1)');

    renderHistoryCharts(container, historyData, 'ofi-cevt');
    expect(container.querySelectorAll('.sb-chart-card')).toHaveLength(1);

    renderHistoryCharts(container, historyData, 'zzzz-no-match');
    expect(container.querySelector('.sb-chart-empty')?.textContent).toBe(
      'Sin gráficas que coincidan'
    );

    const panel = document.createElement('div');
    renderNodeHistoryCharts(
      panel,
      { id: 'sw:1', name: 'SW-Temp-Only', type: 'switch', status: 'up' },
      historyData
    );
    expect(panel.querySelectorAll('.sb-detail-charts .sb-chart-card')).toHaveLength(1);
  });

  it('uses compact Option A headers with integer counter formatting and delta badge across sparklines', () => {
    const tooltip = document.createElement('div');
    const host = document.createElement('div');
    document.body.append(host, tooltip);
    const printerNode: TopologyNode = {
      id: 'dev:30:C9:AB:6C:8B:5B',
      name: 'Impresora Brother - CASA',
      type: 'host',
      status: 'up',
      ip: '192.168.88.40'
    };
    const history = {
      printers: {
        'dev:30:C9:AB:6C:8B:5B': {
          label: 'Impresora Brother - CASA',
          points: [
            {
              ts: 1000,
              hr_status: 'idle' as const,
              total_pages: 3759,
              color_pages: 100,
              bw_pages: 3659,
              scan_count: 611,
              alert_count: 0,
              supplies_pct: {}
            },
            {
              ts: 2000,
              hr_status: 'idle' as const,
              total_pages: 3760,
              color_pages: 100,
              bw_pages: 3660,
              scan_count: 611,
              alert_count: 0,
              supplies_pct: {}
            }
          ]
        }
      }
    };
    showTooltip(tooltip, host, { clientX: 50, clientY: 50 }, printerNode, undefined, history);
    const sparklines = [...tooltip.querySelectorAll('.sb-tooltip-sparkline')];
    expect(sparklines).toHaveLength(2);
    expect(sparklines[0]?.querySelector('.sb-tooltip-sparkline-title')?.textContent).toBe(
      'Páginas'
    );
    expect(sparklines[0]?.querySelector('.sb-tooltip-sparkline-badge')?.textContent).toBe('+1');
    expect(sparklines[0]?.textContent).not.toContain('Delta en período');
    expect(sparklines[0]?.textContent).not.toContain('.0');
    expect(sparklines[1]?.querySelector('.sb-tooltip-sparkline-title')?.textContent).toBe(
      'Escaneos'
    );
    expect(sparklines[1]?.querySelector('.sb-tooltip-sparkline-max')?.textContent).toBe('611 esc.');
    expect(sparklines[1]?.textContent).not.toContain('611.0');
    host.remove();
    tooltip.remove();
  });

  it('resolves chart titles from live topology nodes (including literal nvr key, IPs, switches, and WANs)', () => {
    const nodes: TopologyNode[] = [
      {
        id: 'nvr:main',
        name: 'NVR Pellegrini',
        type: 'nvr',
        ip: '192.168.88.34',
        status: 'up'
      },
      {
        id: 'host:nas',
        name: 'NAS Franco',
        host_name: 'TS-X53D',
        type: 'host',
        ip: '192.168.88.200',
        status: 'up'
      },
      {
        id: 'sw:core',
        name: 'Switch Principal',
        host_name: 'SW-CORE',
        type: 'switch',
        ip: '192.168.88.2',
        status: 'up'
      },
      {
        id: 'wan:1',
        name: 'Fibertel WAN',
        host_name: 'ether1-ISP',
        type: 'wan',
        status: 'up'
      }
    ];
    const historyData = {
      devices: {
        nvr: [{ ts: 100, mem_used_pct_avg: 67.2 }],
        '192.168.88.200': [{ ts: 100, cpu_pct_avg: 25, cpu_pct_max: 40, mem_used_pct_avg: 48 }]
      },
      wans: {
        'ether1-ISP': [{ ts: 100, rx_mbps_avg: 120, tx_mbps_avg: 20 }]
      },
      switch_ports_by_device: {
        'SW-CORE': {
          'Ether 2': [{ ts: 100, rx_mbps_avg: 50, tx_mbps_avg: 10 }]
        }
      }
    };

    const container = document.createElement('div');
    renderHistoryCharts(container, historyData, '', '', nodes);
    const headings = [...container.querySelectorAll('h3')].map((h) => h.textContent ?? '');
    expect(headings).toContain('NVR Pellegrini');
    expect(headings).toContain('NAS Franco');
    expect(headings).toContain('Fibertel WAN');
    expect(headings.some((h) => h.startsWith('Switch Principal'))).toBe(true);
    expect(headings).not.toContain('nvr');
    expect(headings).not.toContain('192.168.88.200');

    // Filter also matches the resolved display name
    renderHistoryCharts(container, historyData, 'pellegrini', '', nodes);
    expect(container.querySelectorAll('.sb-chart-card')).toHaveLength(1);
    expect(container.querySelector('h3')?.textContent).toBe('NVR Pellegrini');

    // Detail panel matches the literal 'nvr' series for the nvr node and shows its real name
    const detail = document.createElement('div');
    renderNodeHistoryCharts(detail, nodes[0]!, historyData);
    expect(detail.querySelectorAll('.sb-detail-charts .sb-chart-card')).toHaveLength(1);
    expect(detail.querySelector('.sb-detail-charts h3')?.textContent).toBe('NVR Pellegrini');

    // Quick-filter dropdown lists every device/switch/WAN with its resolved display name
    const options = listHistoryFilterOptions(historyData, nodes);
    expect(options).toEqual([
      { value: 'ether1-ISP', label: 'Fibertel WAN' },
      { value: '192.168.88.200', label: 'NAS Franco' },
      { value: 'nvr', label: 'NVR Pellegrini' },
      { value: 'SW-CORE', label: 'Switch Principal' }
    ]);
    renderHistoryCharts(container, historyData, '', 'nvr', nodes);
    expect(container.querySelectorAll('.sb-chart-card')).toHaveLength(1);
    expect(container.querySelector('h3')?.textContent).toBe('NVR Pellegrini');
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
    expect(svg.querySelectorAll('path[fill="none"]')).toHaveLength(2);
  });

  it('defers renderHistoryCharts and renderNodeHistoryCharts when text is selected inside host', () => {
    const historyData = {
      hours: 24,
      devices: {
        '192.168.0.253': [
          { ts: 1000, cpu_pct_avg: 10, mem_used_pct_avg: 20 },
          { ts: 2000, cpu_pct_avg: 15, mem_used_pct_avg: 25 }
        ]
      }
    };
    const container = document.createElement('div');
    renderHistoryCharts(container, historyData);
    const firstCard = container.firstChild;
    expect(firstCard).not.toBeNull();

    const selSpy = vi.spyOn(globalThis, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: firstCard,
      focusNode: firstCard,
      getRangeAt: () => ({ commonAncestorContainer: container })
    } as unknown as Selection);

    renderHistoryCharts(container, { router: [] });
    expect(container.firstChild).toBe(firstCard);

    const node: TopologyNode = {
      id: 'dev:E4:5F:01:3E:99:28',
      name: 'Honeypot',
      type: 'host',
      ip: '192.168.0.253'
    };
    const detailPanel = document.createElement('aside');
    const slot = document.createElement('div');
    slot.className = 'sb-dp-charts-slot';
    detailPanel.appendChild(slot);
    selSpy.mockRestore();

    expect(renderNodeHistoryCharts(detailPanel, node, historyData)).toBe(true);
    const chartSection = slot.querySelector('.sb-detail-charts');
    expect(chartSection).not.toBeNull();

    const slotSpy = vi.spyOn(globalThis, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: chartSection,
      focusNode: chartSection,
      getRangeAt: () => ({ commonAncestorContainer: slot })
    } as unknown as Selection);
    expect(renderNodeHistoryCharts(detailPanel, node, { router: [] })).toBe(false);
    expect(slot.querySelector('.sb-detail-charts')).toBe(chartSection);

    slotSpy.mockRestore();
    expect(renderNodeHistoryCharts(detailPanel, node, { router: [] })).toBe(true);
    expect(slot.querySelector('.sb-detail-charts')).toBeNull();
  });

  it('shows interactive crosshair and formatted values on pointermove/pointerdown and hides on pointerleave', () => {
    const historyData = {
      hours: 24,
      devices: {
        '192.168.0.253': [
          { ts: 1_798_600_000, cpu_pct_avg: 12.5, cpu_pct_max: 24.0, mem_used_pct_avg: 48.2 },
          { ts: 1_798_603_600, cpu_pct_avg: 35.1, cpu_pct_max: 60.4, mem_used_pct_avg: 50.8 }
        ]
      }
    };
    const container = document.createElement('div');
    renderHistoryCharts(container, historyData);
    const svg = container.querySelector<SVGSVGElement>('.sb-chart-svg');
    const tooltip = container.querySelector<HTMLElement>('.sb-chart-tooltip');
    expect(svg).not.toBeNull();
    expect(tooltip).not.toBeNull();
    expect(tooltip?.hidden).toBe(true);

    Object.defineProperty(svg, 'getBoundingClientRect', {
      value: () => ({ left: 0, width: 400, top: 0, height: 136, right: 400, bottom: 136 })
    });

    svg?.dispatchEvent(new Event('pointermove'));
    expect(tooltip?.hidden).toBe(true);
    // Dispatch synthetic MouseEvent-compatible pointermove with clientX near the second sample
    const moveEv = new MouseEvent('pointermove', { bubbles: true, clientX: 385 });
    svg?.dispatchEvent(moveEv);

    expect(tooltip?.hidden).toBe(false);
    expect(tooltip?.textContent).toContain('35.1 %');
    expect(tooltip?.textContent).toContain('60.4 %');
    expect(tooltip?.textContent).toContain('50.8 %');
    expect(tooltip?.classList.contains('is-flip-left')).toBe(true);

    const crosshair = svg?.querySelector<SVGLineElement>('.sb-chart-crosshair');
    expect(crosshair?.style.display).not.toBe('none');
    const dots = svg?.querySelectorAll<SVGCircleElement>('.sb-chart-hover-dot');
    expect(dots?.length).toBe(3);

    svg?.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
    expect(tooltip?.hidden).toBe(true);
    expect(crosshair?.style.display).toBe('none');

    // Touch / pointerdown near the first sample shows first point values
    svg?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 12 }));
    expect(tooltip?.hidden).toBe(false);
    expect(tooltip?.textContent).toContain('12.5 %');
    expect(tooltip?.classList.contains('is-flip-left')).toBe(false);

    // Node detail panel charts inherit the exact same interactive tooltip
    const node: TopologyNode = {
      id: 'dev:E4:5F:01:3E:99:28',
      name: 'Honeypot',
      type: 'host',
      ip: '192.168.0.253'
    };
    const detailPanel = document.createElement('aside');
    renderNodeHistoryCharts(detailPanel, node, historyData);
    expect(detailPanel.querySelector('.sb-chart-tooltip')).not.toBeNull();

    // Single-point chart aligns crosshair and hover dot directly on the plotted point (x = 10.0)
    const singleContainer = document.createElement('div');
    renderHistoryCharts(singleContainer, {
      hours: 24,
      devices: {
        '192.168.0.253': [{ ts: 1_798_600_000, cpu_pct_avg: 42.0 }]
      }
    });
    const singleSvg = singleContainer.querySelector<SVGSVGElement>('.sb-chart-svg');
    Object.defineProperty(singleSvg, 'getBoundingClientRect', {
      value: () => ({ left: 0, width: 400, top: 0, height: 136, right: 400, bottom: 136 })
    });
    singleSvg?.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 200 }));
    expect(singleSvg?.querySelector('.sb-chart-crosshair')?.getAttribute('x1')).toBe('10.0');
    expect(singleSvg?.querySelector('.sb-chart-hover-dot')?.getAttribute('cx')).toBe('10.0');
  });
});
