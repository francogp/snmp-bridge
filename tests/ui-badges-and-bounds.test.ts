// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyNode } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import { iconStripeWidth } from '../src/ui/deviceIcons.ts';
import { nodeSize } from '../src/ui/nodeGeometry.ts';
import { renderStandaloneNodeCardSvg, renderTopologyNode } from '../src/ui/rendererCards.ts';

describe('/topology badges, contrast, multi-IP C, and delete confirmation', () => {
  it('renders a scanning hourglass badge on pending hubs', () => {
    const hub: TopologyNode = {
      id: 'hub:sw:core:if2',
      name: 'DC-01-000545',
      type: 'hub',
      hub_kind: 'pending',
      mac_count: 65,
      status: 'up'
    };
    const svg = renderStandaloneNodeCardSvg(hub);
    const badge = svg.querySelector('.sb-scanning-badge');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('Escaneando');
  });

  it('renders an arp-disabled badge on hosts with disabled router ARP entries', () => {
    const printer: TopologyNode = {
      id: 'host:94:DD:F8:9A:63:BF',
      name: 'CEVT-001317',
      type: 'host',
      ip: '192.168.1.151',
      mac: '94:DD:F8:9A:63:BF',
      vendor: 'Brother Industries',
      status: 'up',
      arp_disabled: true
    };
    const svg = renderStandaloneNodeCardSvg(printer);
    const badge = svg.querySelector('.sb-arp-disabled-badge');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain('ARP deshabilitado');
  });

  it('uses high-contrast dark background fill (#18181b) on alert badges', () => {
    const node: TopologyNode = {
      id: 'sw:hot',
      name: 'HOT-SW',
      type: 'switch',
      status: 'up',
      cpu_pct: 95
    };
    const svg = renderStandaloneNodeCardSvg(node);
    const rect = svg.querySelector('.sb-alert-badge rect:not(.sb-crit-halo):not(.sb-warn-halo)');
    expect(rect).not.toBeNull();
    expect(rect?.getAttribute('fill')).toBe('#18181b');
    expect(rect?.getAttribute('stroke')).toBe('#ef4444');
  });

  it('renders IP · MAC pair rows (Option B) without truncated MAC tails on cards', () => {
    const single: TopologyNode = {
      id: 'host:1',
      name: 'dev-host',
      type: 'host',
      ip: '192.168.0.150',
      mac: 'AC:16:2D:8A:F3:61',
      status: 'up'
    };
    const multi: TopologyNode = {
      ...single,
      all_ips: ['192.168.0.150', '192.168.1.150', '192.168.100.250']
    };
    expect(nodeSize(multi).h).toBeGreaterThan(nodeSize(single).h);
    const singleSvg = renderStandaloneNodeCardSvg(single);
    expect(singleSvg.textContent).toContain('192.168.0.150');
    expect(singleSvg.textContent).toContain('AC:16:2D:8A:F3:61');
    const singleIpEl = Array.from(singleSvg.querySelectorAll('.sb-multi-ip-chips text')).find(
      (t) => t.textContent === '192.168.0.150'
    );
    const singleMacEl = Array.from(singleSvg.querySelectorAll('.sb-multi-ip-chips text')).find(
      (t) => t.textContent === 'AC:16:2D:8A:F3:61'
    );
    expect(singleIpEl?.getAttribute('text-anchor')).toBe('start');
    expect(singleMacEl?.getAttribute('text-anchor')).toBe('end');
    expect(Number(singleIpEl?.getAttribute('x'))).toBeLessThan(
      Number(singleMacEl?.getAttribute('x'))
    );

    const svg = renderStandaloneNodeCardSvg(multi);
    expect(svg.textContent).toContain('192.168.0.150');
    expect(svg.textContent).toContain('192.168.1.150');
    expect(svg.textContent).toContain('192.168.100.250');

    const withVendor: TopologyNode = {
      ...multi,
      vendor: 'Raspberry Pi Trading'
    };
    const vendorSvg = renderStandaloneNodeCardSvg(withVendor);
    const texts = Array.from(vendorSvg.querySelectorAll('text'));
    const vendorText = texts.find((t) => t.textContent?.includes('Raspberry Pi'));
    const firstRowText = texts.find((t) => t.textContent === '192.168.0.150');
    expect(vendorText).toBeDefined();
    expect(firstRowText).toBeDefined();
    expect(Number(vendorText?.getAttribute('y'))).toBeLessThan(
      Number(firstRowText?.getAttribute('y')) - 6
    );
  });

  it('adds +N overflow row past 3 IP · MAC rows and omits chips on cameras', () => {
    const mixed: TopologyNode = {
      id: 'host:mixed',
      name: 'multi-wan',
      type: 'host',
      ip: '10.0.0.1',
      status: 'up',
      all_ips: ['10.0.0.1', '192.168.1.1', '172.16.0.1', '10.1.0.1']
    };
    const svg = renderStandaloneNodeCardSvg(mixed);
    expect(svg.textContent).toContain('10.0.0.1');
    expect(svg.textContent).toContain('+1');

    const { w, h } = nodeSize(mixed);
    const stripeW = iconStripeWidth(mixed);
    const rects = Array.from(svg.querySelectorAll('.sb-multi-ip-chips rect'));
    expect(rects.length).toBeGreaterThan(0);
    for (const r of rects) {
      const rx = Number(r.getAttribute('x'));
      const rw = Number(r.getAttribute('width'));
      const ry = Number(r.getAttribute('y'));
      const rh = Number(r.getAttribute('height'));
      expect(rx).toBeGreaterThanOrEqual(-w / 2 + stripeW);
      expect(rx + rw).toBeLessThanOrEqual(w / 2);
      expect(ry + rh).toBeLessThanOrEqual(h / 2);
    }

    const cam: TopologyNode = {
      id: 'cam:1',
      name: 'CAM-1',
      type: 'camera',
      ip: '192.168.0.10',
      all_ips: ['192.168.0.10', '192.168.1.10'],
      status: 'up'
    };
    expect(renderStandaloneNodeCardSvg(cam).querySelector('.sb-multi-ip-chips')).toBeNull();
  });

  it('renders single-IP nodes with the IP pill at the bottom (below gauges/vendor), never in top subtitle', () => {
    const sw: TopologyNode = {
      id: 'sw:core',
      name: 'DC-CORE-000973',
      type: 'switch',
      ip: '192.168.1.171',
      vendor: 'Routerboard.com',
      temp_c: 31,
      fan_rpm: 4005,
      status: 'up'
    };
    const svg = renderStandaloneNodeCardSvg(sw);
    const chipGroup = svg.querySelector('.sb-multi-ip-chips');
    expect(chipGroup).not.toBeNull();
    expect(chipGroup?.textContent).toContain('192.168.1.171');
    const texts = Array.from(svg.querySelectorAll('text'));
    const ipText = texts.find((t) => t.textContent === '192.168.1.171');
    const vendorText = texts.find((t) => t.textContent?.includes('Routerboard'));
    expect(ipText).toBeDefined();
    expect(vendorText).toBeDefined();
    expect(Number(ipText?.getAttribute('y'))).toBeGreaterThan(
      Number(vendorText?.getAttribute('y'))
    );

    // Verify expand pill (+60 hosts) sits cleanly below the card border and bottom IP chip.
    const layer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    renderTopologyNode(layer, sw, { x: 0, y: 0 }, undefined, 60, 0, {
      expandedParents: new Set(),
      expandAllHosts: false,
      isDragging: () => false,
      shouldSelect: () => true,
      onSelectNode: () => {},
      onToggleExpand: () => {},
      onHoverNode: () => {},
      onLeaveNode: () => {}
    });
    const ipRect = layer.querySelector('.sb-multi-ip-chips rect');
    const expandG = layer.querySelector('[data-no-pan="1"]');
    const expandRect = expandG?.querySelector('rect');
    expect(ipRect).not.toBeNull();
    expect(expandG).not.toBeNull();
    const match = /translate\(0,\s*([\d.-]+)\)/.exec(expandG?.getAttribute('transform') ?? '');
    const expandCenterY = Number(match?.[1]);
    const expandTopY = expandCenterY + Number(expandRect?.getAttribute('y'));
    const ipBottomY = Number(ipRect?.getAttribute('y')) + Number(ipRect?.getAttribute('height'));
    expect(expandTopY).toBeGreaterThan(ipBottomY);
  });

  it('requires explicit modal confirmation before invoking onDeleteNode', async () => {
    const panel = document.createElement('div');
    const onDelete = vi.fn(async () => true);
    const node: TopologyNode = {
      id: 'host:old',
      name: 'OLD-PC',
      type: 'host',
      ip: '192.168.0.99',
      status: 'down',
      source: 'offline_retained'
    };

    renderDetailPanel(
      panel,
      node,
      undefined,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      onDelete
    );

    const infoPane = panel.querySelector('#sb-dp-panel-info');
    const configPane = panel.querySelector('#sb-dp-panel-config');
    expect(infoPane?.querySelector('.sb-dp-charts-slot')).not.toBeNull();
    const lastConfigSlot = configPane ? Array.from(configPane.children).at(-1) : undefined;
    expect(lastConfigSlot?.className).toBe('sb-dp-delete-slot');

    const deleteBtn = Array.from(panel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Eliminar nodo')
    );
    expect(deleteBtn).toBeDefined();
    deleteBtn?.click();

    const dialog = panel.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(onDelete).not.toHaveBeenCalled();

    const confirmBtn = Array.from(dialog?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent?.includes('Eliminar')
    );
    confirmBtn?.click();
    await Promise.resolve();
    expect(onDelete).toHaveBeenCalledWith('host:old');
  });

  it('distinguishes saved vs pending-cleanup tooltip text on offline_retained ghost badges', () => {
    const savedNode: TopologyNode = {
      id: 'dev:60:E9:AA:54:15:AF',
      name: 'Adriana-Note',
      type: 'host',
      ip: '192.168.88.27',
      status: 'down',
      source: 'offline_retained',
      saved: true,
      alert_mode: 'normal'
    };
    const unsavedNode: TopologyNode = {
      ...savedNode,
      id: 'dev:00:45:E2:D2:64:57',
      saved: false
    };

    const savedSvg = renderStandaloneNodeCardSvg(savedNode);
    expect(savedSvg.querySelector('.sb-ghost-badge title')?.textContent).toBe(
      'Desconectado (equipo guardado)'
    );

    const unsavedSvg = renderStandaloneNodeCardSvg(unsavedNode);
    expect(unsavedSvg.querySelector('.sb-ghost-badge title')?.textContent).toBe(
      'Pendiente de limpieza (fuera de ARP)'
    );
  });
});

describe('alert halo Option A & modular animations', () => {
  const warnNode: TopologyNode = {
    id: 'sw:warn-halo',
    name: 'WARN-SW',
    type: 'switch',
    status: 'up',
    temp_c: 75
  };
  const critNode: TopologyNode = {
    id: 'dev:AA:BB:CC:DD:EE:FF',
    name: 'INTRUDER',
    type: 'host',
    status: 'up',
    is_intruder: true
  };

  it('renders crisp 2px stroked halo rings (Option A) with no radialGradient', () => {
    for (const { node, cls, color } of [
      { node: warnNode, cls: 'sb-warn-halo', color: '#f59e0b' },
      { node: critNode, cls: 'sb-crit-halo', color: '#ef4444' }
    ]) {
      const svg = renderStandaloneNodeCardSvg(node);
      const halo = svg.querySelector(`.${cls}`);
      expect(halo).not.toBeNull();
      expect(halo?.getAttribute('fill')).toBe('none');
      expect(halo?.getAttribute('stroke')).toBe(color);
      expect(halo?.getAttribute('stroke-width')).toBe('2');
      expect(svg.querySelector('defs radialGradient')).toBeNull();
    }
  });

  it('centralizes shared Option A halo keyframes in _animations.scss with 2s warn and 1s crit', () => {
    const animPath = resolve('src/ui/styles/_animations.scss');
    const topoPath = resolve('src/ui/styles/topology.scss');
    expect(existsSync(animPath)).toBe(true);
    const animScss = readFileSync(animPath, 'utf8');
    const topoScss = readFileSync(topoPath, 'utf8');

    expect(topoScss).toContain("@use 'animations';");
    expect(topoScss).not.toContain('@keyframes sb-crit-pulse');
    expect(topoScss).not.toContain('@keyframes sb-warn-pulse');

    expect(animScss).toContain('@keyframes sb-alert-halo-pulse');
    expect(animScss).toContain('opacity: 0.9;');
    expect(animScss).toContain('opacity: 0;');
    expect(animScss).toContain('transform: Scale(1.55);');
    expect(animScss).toContain('animation: sb-alert-halo-pulse var(--sb-halo-duration)');
    expect(animScss).toContain('@media (prefers-reduced-motion: reduce)');

    const warnDurMatch =
      /:where\(\.sb-warn-halo,\s*\.sb-crit-halo\)\s*\{[^}]*--sb-halo-duration:\s*([\d.]+)s/.exec(
        animScss
      );
    const critDurMatch = /^\.sb-crit-halo\s*\{[^}]*--sb-halo-duration:\s*([\d.]+)s/m.exec(animScss);
    expect(warnDurMatch?.[1]).toBe('2');
    expect(critDurMatch?.[1]).toBe('1');
  });

  it('configures content-visibility fallback on .sb-alert-item and .sb-motion-reduced rules', () => {
    const animScss = readFileSync(resolve('src/ui/styles/_animations.scss'), 'utf8');
    const topoScss = readFileSync(resolve('src/ui/styles/topology.scss'), 'utf8');

    expect(topoScss).toContain('content-visibility: auto;');
    expect(topoScss).toContain('contain-intrinsic-size: auto none auto 5.5rem;');
    expect(topoScss).toMatch(/\.sb-alert-item\s*\{[\s\S]*?flex-shrink:\s*0;/);
    const alertItemBlock =
      /\.sb-alert-item\s*\{[\s\S]*?@supports not \(content-visibility: auto\)\s*\{\s*contain:\s*layout style paint;/.exec(
        topoScss
      );
    expect(alertItemBlock).not.toBeNull();

    const alertsListHazard =
      /\.sb-alerts-list\s*\{[\s\S]*?\.sb-intruder-hazard-scroll\s*\{\s*animation:\s*none;\s*will-change:\s*auto;/.exec(
        topoScss
      );
    expect(alertsListHazard).not.toBeNull();

    expect(animScss).toContain('.sb-svg.sb-motion-reduced');
    expect(animScss).toMatch(
      /\.sb-svg\.sb-motion-reduced\s*\{[\s\S]*?:where\(\.sb-warn-halo,\s*\.sb-crit-halo\)\s*\{[^}]*animation:\s*none;[^}]*will-change:\s*auto;/
    );
    expect(animScss).toMatch(
      /\.sb-svg\.sb-motion-reduced\s*\{[\s\S]*?\.sb-intruder-hazard-scroll\s*\{[^}]*animation:\s*none;[^}]*will-change:\s*auto;/
    );
  });
});
