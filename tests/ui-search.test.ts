// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { centerViewBoxOnPoint, findMatchingNodeIds } from '../src/ui/nodeSearch.ts';
import { createSearchPanel } from '../src/ui/searchPanel.ts';

function makeNodes(): TopologyNode[] {
  return [
    {
      id: 'router',
      name: 'MikroTik-Franco',
      type: 'router',
      ip: '192.168.88.1',
      mac: '08:55:31:14:13:46',
      vendor: 'Routerboard.com',
      status: 'up',
      source: 'snmp'
    },
    {
      id: 'wifi:poco',
      name: 'Celular Franco - Poco F8 Ultra',
      real_name: 'Poco-F8',
      type: 'wifi_client',
      ip: '192.168.88.245',
      all_ips: ['192.168.88.245', '10.0.0.15'],
      mac: '08:B3:39:19:27:89',
      linked_macs: ['0A:B3:39:19:27:09'],
      vendor: 'Xiaomi Communications',
      band: '5G',
      status: 'up',
      source: 'tplink'
    },
    {
      id: 'host:vm',
      name: 'Docker Host',
      type: 'host',
      ip: '192.168.88.210',
      mac: '38:05:25:36:C1:2E',
      hypervisor_name: 'ESXi-DC-01',
      vm_notes: 'vDS / vmnic1',
      status: 'up',
      source: 'snmp',
      wol_enabled: true
    },
    {
      id: 'host:offline',
      name: 'Luz WiZ Colors 13W',
      type: 'host',
      ip: '192.168.88.7',
      mac: 'CC:40:85:AB:01:90',
      vendor: 'WiZ',
      status: 'down',
      source: 'offline_retained'
    }
  ];
}

describe('nodeSearch', () => {
  it('returns empty list for blank or unmatched query', () => {
    const nodes = makeNodes();
    const links = new Map<string, TopologyLink>();
    expect(findMatchingNodeIds(nodes, links, '')).toEqual([]);
    expect(findMatchingNodeIds(nodes, links, '   ')).toEqual([]);
    expect(findMatchingNodeIds(nodes, links, 'does-not-exist-xyz')).toEqual([]);
  });

  it('matches Spanish localized labels with and without diacritics alongside raw technical tokens', () => {
    const nodes = makeNodes();
    const links = new Map<string, TopologyLink>([
      ['host:vm', { source: 'router', target: 'host:vm', label: 'wired', status: 'up' }]
    ]);
    expect(findMatchingNodeIds(nodes, links, 'desconectado')).toEqual(['host:offline']);
    expect(findMatchingNodeIds(nodes, links, 'retenido')).toEqual(['host:offline']);
    expect(findMatchingNodeIds(nodes, links, 'en linea')).toContain('router');
    expect(findMatchingNodeIds(nodes, links, 'en línea')).toContain('router');
    expect(findMatchingNodeIds(nodes, links, 'cableado')).toEqual(['host:vm']);
    expect(findMatchingNodeIds(nodes, links, 'down')).toEqual(['host:offline']);
  });

  it('matches only nodes with wol_enabled when searching wol or wake-on-lan', () => {
    const nodes = makeNodes();
    const links = new Map<string, TopologyLink>();
    expect(findMatchingNodeIds(nodes, links, 'wol')).toEqual(['host:vm']);
    expect(findMatchingNodeIds(nodes, links, 'wake-on-lan')).toEqual(['host:vm']);
  });

  it('matches by IP, all_ips, MAC, linked_macs (MLO), name, vendor, band, hypervisor, and link label', () => {
    const nodes = makeNodes();
    const links = new Map<string, TopologyLink>([
      ['host:vm', { source: 'router', target: 'host:vm', label: 'Ether 8', status: 'up' }]
    ]);

    expect(findMatchingNodeIds(nodes, links, '192.168.88.1')).toEqual(['router']);
    expect(findMatchingNodeIds(nodes, links, '10.0.0.15')).toEqual(['wifi:poco']);
    expect(findMatchingNodeIds(nodes, links, '0a:b3:39:19:27:09')).toEqual(['wifi:poco']);
    expect(findMatchingNodeIds(nodes, links, 'xiaomi')).toEqual(['wifi:poco']);
    expect(findMatchingNodeIds(nodes, links, '5g')).toEqual(['wifi:poco']);
    expect(findMatchingNodeIds(nodes, links, 'esxi-dc-01')).toEqual(['host:vm']);
    expect(findMatchingNodeIds(nodes, links, 'vmnic1')).toEqual(['host:vm']);
    expect(findMatchingNodeIds(nodes, links, 'ether 8')).toEqual(['host:vm']);
    expect(findMatchingNodeIds(nodes, links, 'franco')).toEqual(['router', 'wifi:poco']);
    expect(findMatchingNodeIds(nodes, links, 'wiz')).toEqual(['host:offline']);
  });

  it('centers viewBox on target coordinates without altering zoom dimensions', () => {
    const vb = { x: -120, y: 40, w: 640, h: 360 };
    const next = centerViewBoxOnPoint(vb, 500, 220);
    expect(next).toEqual({ x: 180, y: 40, w: 640, h: 360 });
    expect(next.w).toBe(vb.w);
    expect(next.h).toBe(vb.h);
    expect(next.x + next.w / 2).toBe(500);
    expect(next.y + next.h / 2).toBe(220);
  });
});

describe('createSearchPanel', () => {
  afterEach(() => {
    document.body.textContent = '';
  });

  it('updates counter, disables buttons when empty, and handles prev/next/keyboard shortcuts', () => {
    const onQueryChange = vi.fn();
    const onNavigate = vi.fn();
    const panel = createSearchPanel({ onQueryChange, onNavigate });
    document.body.appendChild(panel.element);

    const input = panel.element.querySelector('.sb-search-input') as HTMLInputElement;
    const count = panel.element.querySelector('.sb-search-count') as HTMLElement;
    const prevBtn = panel.element.querySelector('.sb-search-prev') as HTMLButtonElement;
    const nextBtn = panel.element.querySelector('.sb-search-next') as HTMLButtonElement;
    const clearBtn = panel.element.querySelector('.sb-search-clear') as HTMLButtonElement;

    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    expect(count.textContent).toBe('');

    input.value = '192.168.88';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onQueryChange).toHaveBeenLastCalledWith('192.168.88');

    panel.setMatchState(0, 3);
    expect(count.textContent).toBe('1/3');
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    nextBtn.click();
    prevBtn.click();
    expect(onNavigate).toHaveBeenNthCalledWith(1, 1);
    expect(onNavigate).toHaveBeenNthCalledWith(2, -1);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })
    );
    expect(onNavigate).toHaveBeenNthCalledWith(3, 1);
    expect(onNavigate).toHaveBeenNthCalledWith(4, -1);

    panel.setMatchState(-1, 0);
    expect(count.textContent).toBe('0/0');
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(true);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(input.value).toBe('');
    expect(onQueryChange).toHaveBeenLastCalledWith('');

    input.value = 'nas';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    clearBtn.click();
    expect(input.value).toBe('');
    expect(onQueryChange).toHaveBeenLastCalledWith('');

    panel.destroy();
  });
});
