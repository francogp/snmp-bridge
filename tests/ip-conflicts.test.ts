import { describe, expect, it } from 'vite-plus/test';

import {
  IP_MAC_HISTORY_WINDOW_SEC,
  type DhcpConflictEntry,
  type IpMacObservation,
  detectIpConflicts
} from '../src/shared/ipConflicts.ts';
import type { TopologyNode } from '../src/shared/types.ts';

function makeHost(
  id: string,
  name: string,
  ip: string,
  mac: string,
  source = 'fdb+arp'
): TopologyNode {
  return { id, type: 'host', name, ip, mac, source, status: 'up' };
}

describe('detectIpConflicts', () => {
  it('detects active_arp_clash between two distinct live canonical nodes', () => {
    const a = makeHost('dev:AA:AA:AA:AA:AA:01', 'PC-A', '192.168.88.50', 'AA:AA:AA:AA:AA:01');
    const b = makeHost('dev:BA:BB:BB:BB:BB:02', 'PC-B', '192.168.88.50', 'BA:BB:BB:BB:BB:02');
    const res = detectIpConflicts({
      nowTs: 1000,
      macsByScopeIp: new Map([
        ['lan|192.168.88.50', new Set(['AA:AA:AA:AA:AA:01', 'BA:BB:BB:BB:BB:02'])]
      ]),
      ipMacHistory: new Map(),
      dhcpConflicts: [],
      nodesById: new Map([
        [a.id, a],
        [b.id, b]
      ]),
      resolveCanonicalNodeId: (mac) => `dev:${mac}`
    });
    expect(res.get(a.id)).toEqual([
      {
        ip: '192.168.88.50',
        peer_id: b.id,
        peer_name: 'PC-B',
        peer_mac: 'BA:BB:BB:BB:BB:02',
        reason: 'active_arp_clash'
      }
    ]);
    expect(res.get(b.id)).toEqual([
      {
        ip: '192.168.88.50',
        peer_id: a.id,
        peer_name: 'PC-A',
        peer_mac: 'AA:AA:AA:AA:AA:01',
        reason: 'active_arp_clash'
      }
    ]);
  });

  it('ignores multi-NIC/MLO MACs belonging to the same canonical node and virtual/offline nodes', () => {
    const a = makeHost('dev:AA:AA:AA:AA:AA:01', 'PC-A', '192.168.88.50', 'AA:AA:AA:AA:AA:01');
    const off = makeHost(
      'dev:BB:BB:BB:BB:BB:02',
      'PC-B',
      '192.168.88.50',
      'BB:BB:BB:BB:BB:02',
      'offline_retained'
    );
    const res = detectIpConflicts({
      nowTs: 1000,
      macsByScopeIp: new Map([
        [
          'lan|192.168.88.50',
          new Set([
            'AA:AA:AA:AA:AA:01',
            'AA:AA:AA:AA:AA:02',
            '00:00:5E:00:01:01',
            'BB:BB:BB:BB:BB:02'
          ])
        ]
      ]),
      ipMacHistory: new Map(),
      dhcpConflicts: [],
      nodesById: new Map([
        [a.id, a],
        [off.id, off]
      ]),
      resolveCanonicalNodeId: (mac) =>
        mac.startsWith('AA:AA:AA:AA:AA:') ? 'dev:AA:AA:AA:AA:AA:01' : `dev:${mac}`
    });
    expect(res.size).toBe(0);
  });

  it('detects arp_flip_flop at 899s boundary and expires at 901s', () => {
    const a = makeHost('dev:AA:AA:AA:AA:AA:01', 'PC-A', '192.168.88.60', 'AA:AA:AA:AA:AA:01');
    const b = makeHost('dev:BA:BB:BB:BB:BB:02', 'PC-B', '192.168.88.60', 'BA:BB:BB:BB:BB:02');
    const hist: IpMacObservation[] = [
      { mac: 'AA:AA:AA:AA:AA:01', ts: 1000, scope: 'lan' },
      { mac: 'BA:BB:BB:BB:BB:02', ts: 1100, scope: 'lan' },
      { mac: 'AA:AA:AA:AA:AA:01', ts: 1200, scope: 'lan' }
    ];
    const nodesById = new Map([
      [a.id, a],
      [b.id, b]
    ]);
    const inside = detectIpConflicts({
      nowTs: 1000 + IP_MAC_HISTORY_WINDOW_SEC - 1, // 899s after first obs
      macsByScopeIp: new Map(),
      ipMacHistory: new Map([['lan|192.168.88.60', hist]]),
      dhcpConflicts: [],
      nodesById,
      resolveCanonicalNodeId: (mac) => `dev:${mac}`
    });
    expect(inside.get(a.id)?.[0]?.reason).toBe('arp_flip_flop');

    const outside = detectIpConflicts({
      nowTs: 1000 + IP_MAC_HISTORY_WINDOW_SEC + 1, // 901s after first obs -> only B->A remains
      macsByScopeIp: new Map(),
      ipMacHistory: new Map([['lan|192.168.88.60', hist]]),
      dhcpConflicts: [],
      nodesById,
      resolveCanonicalNodeId: (mac) => `dev:${mac}`
    });
    expect(outside.size).toBe(0);
  });

  it('detects dhcp_conflict including null mac and coexists with active_arp_clash', () => {
    const a = makeHost('dev:AA:AA:AA:AA:AA:01', 'PC-A', '192.168.88.70', 'AA:AA:AA:AA:AA:01');
    const b = makeHost('dev:BA:BB:BB:BB:BB:02', 'PC-B', '192.168.88.70', 'BA:BB:BB:BB:BB:02');
    const dhcpConflicts: DhcpConflictEntry[] = [
      { ip: '192.168.88.70', mac: null, status: 'conflict', scope: 'lan' }
    ];
    const res = detectIpConflicts({
      nowTs: 1000,
      macsByScopeIp: new Map([
        ['lan|192.168.88.70', new Set(['AA:AA:AA:AA:AA:01', 'BA:BB:BB:BB:BB:02'])]
      ]),
      ipMacHistory: new Map(),
      dhcpConflicts,
      nodesById: new Map([
        [a.id, a],
        [b.id, b]
      ]),
      resolveCanonicalNodeId: (mac) => `dev:${mac}`
    });
    const reasonsA = res.get(a.id)?.map((c) => c.reason) ?? [];
    expect(reasonsA).toContain('active_arp_clash');
    expect(reasonsA).toContain('dhcp_conflict');
  });

  it('picks deterministic peers when >2 MACs claim the same IP and respects scope isolation', () => {
    const a = makeHost('dev:AA:AA:AA:AA:AA:01', 'PC-A', '192.168.88.80', 'AA:AA:AA:AA:AA:01');
    const b = makeHost('dev:BA:BB:BB:BB:BB:02', 'PC-B', '192.168.88.80', 'BA:BB:BB:BB:BB:02');
    const c = makeHost('dev:CC:CC:CC:CC:CC:03', 'PC-C', '192.168.88.80', 'CC:CC:CC:CC:CC:03');
    const res = detectIpConflicts({
      nowTs: 1000,
      macsByScopeIp: new Map([
        [
          'r1|192.168.88.80',
          new Set(['CC:CC:CC:CC:CC:03', 'AA:AA:AA:AA:AA:01', 'BA:BB:BB:BB:BB:02'])
        ],
        ['r2|192.168.88.90', new Set(['AA:AA:AA:AA:AA:01'])]
      ]),
      ipMacHistory: new Map(),
      dhcpConflicts: [],
      nodesById: new Map([
        [a.id, a],
        [b.id, b],
        [c.id, c]
      ]),
      resolveCanonicalNodeId: (mac) => `dev:${mac}`
    });
    expect(res.get(a.id)?.[0]?.peer_id).toBe(b.id);
    expect(res.get(c.id)?.[0]?.peer_id).toBe(a.id);
  });

  it('does not leak dhcp_conflict across scopes when multiple routers exist', () => {
    const a = makeHost('dev:AA:AA:AA:AA:AA:01', 'PC-VLAN1', '192.168.88.70', 'AA:AA:AA:AA:AA:01');
    const res = detectIpConflicts({
      nowTs: 1000,
      macsByScopeIp: new Map([
        ['r1|192.168.88.10', new Set(['BA:BB:BB:BB:BB:02'])],
        ['r2|192.168.88.70', new Set(['AA:AA:AA:AA:AA:01'])]
      ]),
      ipMacHistory: new Map(),
      dhcpConflicts: [{ ip: '192.168.88.70', mac: null, status: 'conflict', scope: 'r1' }],
      nodesById: new Map([[a.id, a]]),
      resolveCanonicalNodeId: (mac) => `dev:${mac}`
    });
    expect(res.size).toBe(0);
  });
});

describe('IP conflict UI icon & chip layout', () => {
  it('keeps ipConflict icon SVG path unique across FA_ALERT_ICONS', async () => {
    const { ALERT_ICON_KEYS, FA_ALERT_ICONS } = await import('../src/ui/deviceIcons.ts');
    expect(ALERT_ICON_KEYS).toContain('ipConflict');
    const paths = new Map<string, string>();
    for (const key of ALERT_ICON_KEYS) {
      const def = FA_ALERT_ICONS[key];
      expect(paths.has(def.path), `Duplicate SVG path for ${key} and ${paths.get(def.path)}`).toBe(
        false
      );
      paths.set(def.path, key);
    }
  });

  it('orders ip_conflict category right after intruder and renders ip_mac_pairs in chips', async () => {
    const { ALERT_CATEGORY_META } = await import('../src/shared/alertRegistry.ts');
    const { getNodeAlerts } = await import('../src/shared/nodeAlerts.ts');
    const { computeMultiIpChipLayout } = await import('../src/ui/nodeIpChips.ts');
    const keys = [...ALERT_CATEGORY_META.keys()];
    expect(keys.indexOf('intruder')).toBe(0);
    expect(keys.indexOf('ip_conflict')).toBe(1);

    const conflictNode: TopologyNode = {
      id: 'dev:08:B3:39:19:27:89',
      type: 'wifi_client',
      name: 'Poco F8 Ultra',
      ip: '192.168.88.245',
      mac: '08:B3:39:19:27:89',
      ip_mac_pairs: [
        { ip: '192.168.88.245', mac: '08:B3:39:19:27:89' },
        { ip: '192.168.88.247', mac: '08:B3:39:9C:27:89' }
      ],
      ip_conflicts: [
        {
          ip: '192.168.88.245',
          peer_id: 'dev:AA:AA:AA:AA:AA:01',
          peer_name: 'PC-A',
          peer_mac: 'AA:AA:AA:AA:AA:01',
          reason: 'active_arp_clash'
        }
      ]
    };
    const alerts = getNodeAlerts(conflictNode);
    expect(alerts[0]?.icon).toBe('ipConflict');
    expect(alerts[0]?.level).toBe('crit');
    expect(alerts[0]?.category).toBe('ip_conflict');
    expect(alerts[0]?.label).toContain('Conflicto IP 192.168.88.245 vs PC-A');

    const chips = computeMultiIpChipLayout(conflictNode);
    expect(chips?.rows).toEqual([
      { ip: '192.168.88.245', mac: '08:B3:39:19:27:89' },
      { ip: '192.168.88.247', mac: '08:B3:39:9C:27:89' }
    ]);
  });
});
