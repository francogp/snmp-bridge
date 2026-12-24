import { describe, expect, it } from 'vite-plus/test';

import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { computeLayout } from '../src/ui/layout.ts';

function makeRouter(id: string, name: string): TopologyNode {
  return { id, name, type: 'router', status: 'up', ip: '192.168.0.1', mac: 'D0:EA:11:36:68:73' };
}

function makeSwitch(id: string, name: string, ip: string, mac: string): TopologyNode {
  return { id, name, type: 'switch', status: 'up', ip, mac };
}

function makeHost(id: string, name: string, ip: string | null, mac: string): TopologyNode {
  return { id, name, type: 'host', status: 'up', ip, mac };
}

function orderedIdsByX(
  nodes: readonly TopologyNode[],
  links: readonly TopologyLink[],
  targetIds: readonly string[]
): string[] {
  const layout = computeLayout(nodes, links, new Set(['router', 'hub']), true);
  return [...targetIds].sort((a, b) => {
    const posA = layout.positions[a];
    const posB = layout.positions[b];
    const dy = (posA?.y ?? 0) - (posB?.y ?? 0);
    if (dy !== 0) return dy;
    return (posA?.x ?? 0) - (posB?.x ?? 0);
  });
}

describe('Deterministic port-based horizontal layout ordering', () => {
  it('orders switches and hosts numerically by physical port (Ether < SFP / SFP+ / SFP28 < QSFP)', () => {
    const router = makeRouter('router', 'ADMIN');
    const swSfp11A = makeSwitch('sw:b', 'Z-LAB-001313', '192.168.1.216', '04:F4:1C:C5:D6:C7');
    const swSfp3 = makeSwitch('sw:a', 'ZZZ-DC-02', '192.168.1.163', '2C:C8:1B:54:C8:ED');
    const swSfp11B = makeSwitch('sw:c', 'AAA-NODO-LAB', '192.168.1.165', 'DC:2C:6E:A4:C6:CB');
    const swEth10 = makeSwitch('sw:d', 'ETH10-SW', '192.168.1.10', 'AA:BB:CC:DD:EE:10');
    const swEth2 = makeSwitch('sw:e', 'ETH2-SW', '192.168.1.2', 'AA:BB:CC:DD:EE:02');
    const swQsfp1 = makeSwitch('sw:f', 'QSFP1-SW', '192.168.1.50', 'AA:BB:CC:DD:EE:50');
    const swSfpPlus1 = makeSwitch('sw:g', 'SFPP1-SW', '192.168.1.40', 'AA:BB:CC:DD:EE:40');

    const nodes = [router, swSfp11A, swSfp3, swSfp11B, swEth10, swEth2, swQsfp1, swSfpPlus1];
    const links: TopologyLink[] = [
      { source: 'router', target: 'sw:b', label: 'SFP 11' },
      { source: 'router', target: 'sw:a', label: 'SFP 3' },
      { source: 'router', target: 'sw:c', label: 'SFP 11' },
      { source: 'router', target: 'sw:d', label: 'Ether 10' },
      { source: 'router', target: 'sw:e', label: 'Ether 2' },
      { source: 'router', target: 'sw:f', label: 'QSFP 1' },
      { source: 'router', target: 'sw:g', label: 'SFP+ 1' }
    ];

    expect(
      orderedIdsByX(nodes, links, ['sw:a', 'sw:b', 'sw:c', 'sw:d', 'sw:e', 'sw:f', 'sw:g'])
    ).toEqual([
      'sw:e', // Ether 2
      'sw:d', // Ether 10
      'sw:g', // SFP+ 1
      'sw:a', // SFP 3
      'sw:b', // SFP 11 (MAC 04:F4...)
      'sw:c', // SFP 11 (MAC DC:2C...)
      'sw:f' // QSFP 1
    ]);
  });

  it('orders unmanaged hub hosts stably by MAC even when names and IPs change', () => {
    const hub: TopologyNode = {
      id: 'hub',
      name: 'REC-PAGOS',
      type: 'hub',
      status: 'up'
    };
    const links: TopologyLink[] = [
      { source: 'hub', target: 'h1', label: null },
      { source: 'hub', target: 'h2', label: null },
      { source: 'hub', target: 'h3', label: null }
    ];

    const pass1 = orderedIdsByX(
      [
        hub,
        makeHost('h1', 'Zeta', '192.168.0.40', '18:C0:4D:7E:44:56'),
        makeHost('h2', 'Alpha', '192.168.0.27', 'A0:B3:CC:A1:8A:55'),
        makeHost('h3', 'Middle', '192.168.0.28', '18:C0:4D:7E:44:51')
      ],
      links,
      ['h1', 'h2', 'h3']
    );
    const pass2 = orderedIdsByX(
      [
        hub,
        makeHost('h1', 'AAA-Renamed', '192.168.0.99', '18:C0:4D:7E:44:56'),
        makeHost('h2', 'ZZZ-Renamed', null, 'A0:B3:CC:A1:8A:55'),
        makeHost('h3', 'BBB-Renamed', '192.168.0.10', '18:C0:4D:7E:44:51')
      ],
      links,
      ['h1', 'h2', 'h3']
    );

    expect(pass1).toEqual(['h3', 'h1', 'h2']);
    expect(pass2).toEqual(pass1);
  });

  it('orders Wi-Fi clients stably by band (2.4G < 5G < 6G) then MAC, never by fluctuating name', () => {
    const ap: TopologyNode = { id: 'hub', name: 'AP-OFICINA', type: 'ap', status: 'up' };
    const nodes: TopologyNode[] = [
      ap,
      { id: 'w1', name: 'AAA-6G', type: 'wifi_client', status: 'up', mac: '10:00:00:00:00:01' },
      { id: 'w2', name: 'ZZZ-24G', type: 'wifi_client', status: 'up', mac: 'F0:00:00:00:00:01' },
      { id: 'w3', name: 'MMM-5G-B', type: 'wifi_client', status: 'up', mac: 'AA:00:00:00:00:02' },
      { id: 'w4', name: 'BBB-5G-A', type: 'wifi_client', status: 'up', mac: 'AA:00:00:00:00:01' }
    ];
    const links: TopologyLink[] = [
      { source: 'hub', target: 'w1', band: '6G' },
      { source: 'hub', target: 'w2', band: '2.4G' },
      { source: 'hub', target: 'w3', band: '5G' },
      { source: 'hub', target: 'w4', band: '5G' }
    ];

    expect(orderedIdsByX(nodes, links, ['w1', 'w2', 'w3', 'w4'])).toEqual([
      'w2', // 2.4G
      'w4', // 5G, AA:..:01
      'w3', // 5G, AA:..:02
      'w1' // 6G
    ]);
  });

  it('places confirmed online hosts before ARP/offline hosts and supports collapsible ARP section keeping critical visible', () => {
    const router = makeRouter('router', 'MikroTik-Franco');
    const nodes: TopologyNode[] = [
      router,
      {
        id: 'h-arp-1',
        name: 'Notebook-Omar',
        type: 'host',
        status: 'arp',
        source: 'arp_fallback',
        ip: '192.168.88.36',
        mac: '00:45:E2:02:64:57'
      },
      {
        id: 'h-arp-2',
        name: 'Tablet-E-Ink',
        type: 'host',
        status: 'arp',
        source: 'arp_fallback',
        ip: '192.168.88.239',
        mac: '3C:DC:03:30:1E:9C'
      },
      {
        id: 'h-crit',
        name: 'Critical-Offline',
        type: 'host',
        status: 'down',
        source: 'critical_retained',
        alert_mode: 'critical',
        ip: '192.168.88.250',
        mac: 'AA:BB:CC:00:00:FA'
      },
      {
        id: 'h-live',
        name: 'Redmi-Note-14-Pro-5G',
        type: 'host',
        status: 'up',
        source: 'fdb+arp',
        ip: '192.168.88.26',
        mac: 'A2:17:1B:DE:4C:3F'
      }
    ];
    const links: TopologyLink[] = [
      { source: 'router', target: 'h-arp-1', status: 'up' },
      { source: 'router', target: 'h-arp-2', status: 'up' },
      { source: 'router', target: 'h-crit', status: 'down' },
      { source: 'router', target: 'h-live', label: 'WIFI-2Ghtz', status: 'up' }
    ];

    const expanded = computeLayout(nodes, links, new Set(['router']), true, new Set());
    expect(expanded.arpSections).toHaveLength(1);
    expect(expanded.arpSections[0]).toMatchObject({
      parentId: 'router',
      count: 2,
      collapsed: false
    });
    const liveY = expanded.positions['h-live']?.y ?? Infinity;
    const critY = expanded.positions['h-crit']?.y ?? Infinity;
    const arp1Y = expanded.positions['h-arp-1']?.y ?? -Infinity;
    const arp2Y = expanded.positions['h-arp-2']?.y ?? -Infinity;
    expect(liveY).toBeLessThan(arp1Y);
    expect(liveY).toBeLessThan(arp2Y);
    expect(critY).toBeLessThan(arp1Y);

    const collapsed = computeLayout(nodes, links, new Set(['router']), true, new Set(['router']));
    expect(collapsed.arpSections[0]).toMatchObject({
      parentId: 'router',
      count: 2,
      collapsed: true
    });
    expect(collapsed.positions['h-live']).toBeDefined();
    expect(collapsed.positions['h-crit']).toBeDefined();
    expect(collapsed.positions['h-arp-1']).toBeUndefined();
    expect(collapsed.positions['h-arp-2']).toBeUndefined();
  });
});
