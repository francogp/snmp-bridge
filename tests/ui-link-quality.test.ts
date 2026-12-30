// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import { evaluatePortQuality } from '../src/shared/linkQuality.ts';
import { DEFAULT_THRESHOLDS } from '../src/shared/thresholds.ts';
import type { SwitchNode, TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { formatPortQualityTooltip } from '../src/ui/detailLabels.ts';
import { appendDetailSections } from '../src/ui/detailTables.ts';
import { renderNodeHistoryCharts } from '../src/ui/historyView.ts';
import { renderTopologyLink } from '../src/ui/rendererLinks.ts';
import { drawPill } from '../src/ui/rendererPills.ts';

const TH = DEFAULT_THRESHOLDS.global;

describe('ui/linkQuality rendering & tables', () => {
  it('applies warn/crit stroke precedence on SVG links and renders accessible micro-badge on pills', () => {
    const svgNs = 'http://www.w3.org/2000/svg';
    const linkLayer = document.createElementNS(svgNs, 'g');
    const labelLayer = document.createElementNS(svgNs, 'g');
    const posA = { x: 100, y: 100 };
    const posB = { x: 100, y: 260 };
    const srcNode: TopologyNode = { id: 'r1', name: 'R1', type: 'router', status: 'up' };
    const tgtNode: TopologyNode = { id: 'sw1', name: 'SW1', type: 'switch', status: 'up' };

    const qCrit = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -25.5, tx_dbm: -5.1, temp_c: 40 }
      },
      TH
    );
    const critLink: TopologyLink = {
      source: 'r1',
      target: 'sw1',
      status: 'up',
      label: 'SFP 1',
      quality: qCrit
    };
    renderTopologyLink(linkLayer, labelLayer, critLink, posA, posB, srcNode, tgtNode);

    const path = linkLayer.querySelector('path');
    expect(path?.getAttribute('stroke')).toBe('#ef4444');
    expect(path?.getAttribute('stroke-dasharray')).toBe('6,4');
    expect(path?.getAttribute('title')).toContain('-25.5 dBm');

    const pillGroup = labelLayer.querySelector('g[title]');
    expect(pillGroup).toBeTruthy();
    expect(pillGroup?.querySelector('g[role="img"][aria-label]')).toBeTruthy();
    expect(pillGroup?.querySelector('text[aria-hidden="true"]')?.textContent).toBe('X');

    // Down link keeps grey precedence even if quality is crit
    const downLayer = document.createElementNS(svgNs, 'g');
    renderTopologyLink(
      downLayer,
      document.createElementNS(svgNs, 'g'),
      { ...critLink, status: 'down' },
      posA,
      posB,
      srcNode,
      tgtNode
    );
    expect(downLayer.querySelector('path')?.getAttribute('stroke')).toBe('#52525b');
  });

  it('draws standalone pill with <g title> and micro-badge when opts.quality is warn', () => {
    const svgNs = 'http://www.w3.org/2000/svg';
    const layer = document.createElementNS(svgNs, 'g');
    drawPill(layer, 50, 50, 'Ether 1', '#f59e0b', '#e4e4e7', 9, {
      quality: 'warn',
      tooltipText: '100 Mbps uplink'
    });
    const g = layer.querySelector('g[title="100 Mbps uplink"]');
    expect(g).toBeTruthy();
    expect(g?.querySelector('circle')?.getAttribute('fill')).toBe('#f59e0b');
  });

  it('renders Salud column in detailTables distinguishing 100M access vs uplink speed_degraded', () => {
    const qAccess = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 100,
        is_uplink: false,
        in_err_per_min: 0,
        out_err_per_min: 0
      },
      TH
    );
    const qUplink = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 100,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0
      },
      TH
    );
    const sw: SwitchNode = {
      id: 'sw1',
      name: 'SW1',
      type: 'switch',
      status: 'up',
      details: {
        ports: [
          { port: 'ether1', status: 'up', speed_mbps: 100, is_uplink: false, quality: qAccess },
          { port: 'ether2', status: 'up', speed_mbps: 100, is_uplink: true, quality: qUplink }
        ]
      }
    };
    const host = document.createElement('div');
    appendDetailSections(host, sw);
    const headers = [...host.querySelectorAll('th')].map((th) => th.textContent);
    expect(headers).toContain('Salud');
    const warnBadges = host.querySelectorAll('.sb-lq-badge--warn');
    expect(warnBadges).toHaveLength(1);
  });

  it('renders negative dBm optical subchart without NaN and omits optical charts when all null', () => {
    const container = document.createElement('div');
    const sw: SwitchNode = { id: 'sw1', name: 'SW1', type: 'switch', status: 'up' };
    renderNodeHistoryCharts(
      container,
      sw,
      {
        bucket_seconds: 300,
        hours: 24,
        switch_name: 'SW1',
        switch_ports: {
          'SFP 1': [
            {
              ts: 1000,
              rx_mbps_avg: 10,
              tx_mbps_avg: 5,
              rx_dbm_avg: -6.5,
              tx_dbm_avg: -4.2,
              sfp_temp_c_avg: 38,
              in_err_rate_avg: 0,
              out_err_rate_avg: 0
            },
            {
              ts: 1300,
              rx_mbps_avg: 12,
              tx_mbps_avg: 6,
              rx_dbm_avg: -6.5,
              tx_dbm_avg: -4.2,
              sfp_temp_c_avg: 38,
              in_err_rate_avg: 0,
              out_err_rate_avg: 0
            }
          ]
        }
      },
      DEFAULT_THRESHOLDS
    );
    const polylines = [...container.querySelectorAll('polyline')];
    expect(polylines.length).toBeGreaterThanOrEqual(3);
    for (const pl of polylines) {
      expect(pl.getAttribute('points')).not.toContain('NaN');
    }
    expect(container.textContent).toContain('Potencia Óptica');
    expect(container.textContent).toContain('Temperatura SFP');
  });

  it('renders speed, duplex, and errors tooltip on Ethernet access pills (switch -> host, router -> ap)', () => {
    expect(formatPortQualityTooltip(undefined, 1000)).toBe('1 Gbps');
    expect(formatPortQualityTooltip(undefined, 100)).toBe('100 Mbps');

    const qCopper = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 1000,
        is_uplink: false,
        in_err_per_min: 0,
        out_err_per_min: 0
      },
      TH
    );
    expect(formatPortQualityTooltip(qCopper, 1000)).toContain('1 Gbps');
    expect(formatPortQualityTooltip(qCopper, 1000)).toContain('Dúplex Completo');
    expect(formatPortQualityTooltip(qCopper, 1000)).toContain('Errores 0 / 0 err/min');

    const svgNs = 'http://www.w3.org/2000/svg';
    const linkLayer = document.createElementNS(svgNs, 'g');
    const labelLayer = document.createElementNS(svgNs, 'g');
    const sw: TopologyNode = { id: 'sw1', name: 'SW1', type: 'switch', status: 'up' };
    const host: TopologyNode = { id: 'h1', name: 'Host1', type: 'host', status: 'up' };
    renderTopologyLink(
      linkLayer,
      labelLayer,
      {
        source: 'sw1',
        target: 'h1',
        status: 'up',
        label: 'Ether 8',
        speed_mbps: 1000,
        quality: qCopper
      },
      { x: 100, y: 100 },
      { x: 100, y: 260 },
      sw,
      host
    );
    const swPill = labelLayer.querySelector('g[title]');
    expect(swPill).toBeTruthy();
    expect(swPill?.getAttribute('title')).toContain('1 Gbps');
    expect(swPill?.getAttribute('title')).toContain('Dúplex Completo');
    expect(swPill?.getAttribute('title')).toContain('Errores 0 / 0 err/min');

    const routerLabelLayer = document.createElementNS(svgNs, 'g');
    renderTopologyLink(
      document.createElementNS(svgNs, 'g'),
      routerLabelLayer,
      {
        source: 'r1',
        target: 'ap1',
        status: 'up',
        label: 'Ether 3',
        speed_mbps: 1000,
        quality: qCopper
      },
      { x: 100, y: 100 },
      { x: 100, y: 260 },
      { id: 'r1', name: 'R1', type: 'router', status: 'up' },
      { id: 'ap1', name: 'AP1', type: 'ap', status: 'up' }
    );
    const apPill = routerLabelLayer.querySelector('g[title]');
    expect(apPill).toBeTruthy();
    expect(apPill?.getAttribute('title')).toContain('1 Gbps');
  });
});
