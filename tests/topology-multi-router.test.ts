import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
import { createMacFlapTrackerState } from '../src/server/securityAnomalyDetector.ts';
import { buildTopologyPayload, type TopologyBuildInput } from '../src/server/topologyBuilder.ts';
import { inferMultiDeviceTree, type TreeDeviceInput } from '../src/server/topologyTree.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeRouterDevice(
  id: string,
  ip: string,
  name: string,
  macs: string[],
  wanIfIndex: number,
  wanIfName: string,
  arp: Array<{ if_index: number; ip: string; mac: string }> = []
): ManagedDevice {
  return {
    id,
    ip,
    name,
    role: 'router',
    version: '3',
    sys_descr: 'RouterOS',
    macs: new Set(macs),
    metrics: {
      interfaces: [
        {
          if_index: wanIfIndex,
          name: wanIfName,
          status: 'up',
          speed_mbps: 1000,
          in_octets: 0,
          out_octets: 0
        }
      ]
    },
    topo: {
      default_wan_if_indices: [wanIfIndex],
      arp
    },
    last_ok_ts: 1000,
    miss_count: 0
  };
}

function makeSwitch(
  id: string,
  ip: string,
  name: string,
  mac: string,
  ports: Array<{ if_index: number; display: string; speed_mbps: number }>,
  fdb: Array<{ mac: string; if_index: number }>
): TreeDeviceInput {
  return {
    id,
    ip,
    name,
    macs: new Set([mac]),
    metrics: { ports },
    topo: { fdb }
  };
}

describe('inferMultiDeviceTree dynamic multi-router hierarchy', () => {
  it('infers CEVT cascade: Internet-ITT -> Switch-ITT -> {Desarrollo-IT, Web-Servers, OFI-CEVT-001361 -> DC-CORE-000973}', () => {
    const internetItt = makeRouterDevice(
      'router:192.168.88.1',
      '192.168.88.1',
      'Internet-ITT',
      ['48:8F:5A:B6:04:BF'],
      1,
      'sfpplus2-ISP-iptel',
      [{ if_index: 1, ip: '190.11.141.241', mac: '6C:3B:6B:E2:3F:E8' }]
    );
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E', 'D0:EA:11:36:68:73'],
      1,
      'SFP-1-WAN',
      [{ if_index: 1, ip: '181.98.22.146', mac: '48:8F:5A:B6:04:BF' }]
    );
    const switchItt = makeSwitch(
      'switch:192.168.88.3',
      '192.168.88.3',
      'Switch-ITT',
      '74:4D:28:37:FA:D7',
      [
        { if_index: 7, display: 'Port7', speed_mbps: 10000 },
        { if_index: 1, display: 'SFP1', speed_mbps: 1000 },
        { if_index: 2, display: 'SFP2', speed_mbps: 1000 },
        { if_index: 3, display: 'SFP3', speed_mbps: 1000 }
      ],
      [
        { mac: '48:8F:5A:B6:04:BF', if_index: 7 },
        { mac: 'D0:EA:11:36:68:73', if_index: 1 },
        { mac: '78:9A:18:2C:8D:6A', if_index: 2 },
        { mac: '2C:C8:1B:C5:D6:05', if_index: 3 }
      ]
    );
    const devIt = makeSwitch(
      'switch:192.168.88.2',
      '192.168.88.2',
      'Desarrollo-IT',
      '78:9A:18:2C:8D:6A',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 1000 }],
      []
    );
    const webSrv = makeSwitch(
      'switch:192.168.88.4',
      '192.168.88.4',
      'Web-Servers',
      '2C:C8:1B:C5:D6:05',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 1000 }],
      []
    );
    const dcCore = makeSwitch(
      'switch',
      '192.168.1.171',
      'DC-CORE-000973',
      '18:FD:74:16:2D:06',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      [{ mac: 'D0:EA:11:36:64:9E', if_index: 1 }]
    );

    const { parentMap, depthMap } = inferMultiDeviceTree(
      [internetItt, ofiCevt],
      [switchItt, devIt, webSrv, dcCore],
      new Map(),
      new Map()
    );

    expect(depthMap.get('router:192.168.88.1')).toBe(0);
    expect(depthMap.get('switch:192.168.88.3')).toBe(1);
    expect(depthMap.get('router')).toBe(2);
    expect(depthMap.get('switch:192.168.88.2')).toBe(2);
    expect(depthMap.get('switch:192.168.88.4')).toBe(2);
    expect(depthMap.get('switch')).toBe(3);

    expect(parentMap.get('switch:192.168.88.3')?.[0]).toBe('router:192.168.88.1');
    expect(parentMap.get('router')?.[0]).toBe('switch:192.168.88.3');
    expect(parentMap.get('router')?.[1]).toBe('SFP1');
    expect(parentMap.get('switch:192.168.88.2')?.[0]).toBe('switch:192.168.88.3');
    expect(parentMap.get('switch:192.168.88.4')?.[0]).toBe('switch:192.168.88.3');
    expect(parentMap.get('switch')?.[0]).toBe('router');
  });

  it('keeps a single router at depth 0 (Homelab)', () => {
    const r = makeRouterDevice(
      'router',
      '192.168.88.1',
      'MikroTik',
      ['AA:BB:CC:00:00:01'],
      1,
      'WAN'
    );
    const { parentMap, depthMap } = inferMultiDeviceTree([r], [], new Map(), new Map());
    expect(depthMap.get('router')).toBe(0);
    expect(parentMap.has('router')).toBe(false);
  });

  it('keeps routers in a mutual or 3-hop WAN ARP cycle as roots without looping', () => {
    const a = makeRouterDevice('rA', '10.0.0.1', 'A', ['AA:00:00:00:00:01'], 1, 'WAN', [
      { if_index: 1, ip: '10.0.0.2', mac: 'AA:00:00:00:00:02' }
    ]);
    const b = makeRouterDevice('rB', '10.0.0.2', 'B', ['AA:00:00:00:00:02'], 1, 'WAN', [
      { if_index: 1, ip: '10.0.0.1', mac: 'AA:00:00:00:00:01' }
    ]);
    const mutual = inferMultiDeviceTree([a, b], [], new Map(), new Map());
    expect(mutual.depthMap.get('rA')).toBe(0);
    expect(mutual.depthMap.get('rB')).toBe(0);
    expect(mutual.parentMap.size).toBe(0);

    const c1 = makeRouterDevice('c1', '10.0.1.1', 'C1', ['CC:00:00:00:00:01'], 1, 'WAN', [
      { if_index: 1, ip: '10.0.1.2', mac: 'CC:00:00:00:00:02' }
    ]);
    const c2 = makeRouterDevice('c2', '10.0.1.2', 'C2', ['CC:00:00:00:00:02'], 1, 'WAN', [
      { if_index: 1, ip: '10.0.1.3', mac: 'CC:00:00:00:00:03' }
    ]);
    const c3 = makeRouterDevice('c3', '10.0.1.3', 'C3', ['CC:00:00:00:00:03'], 1, 'WAN', [
      { if_index: 1, ip: '10.0.1.1', mac: 'CC:00:00:00:00:01' }
    ]);
    const threeHop = inferMultiDeviceTree([c1, c2, c3], [], new Map(), new Map());
    expect(threeHop.depthMap.get('c1')).toBe(0);
    expect(threeHop.depthMap.get('c2')).toBe(0);
    expect(threeHop.depthMap.get('c3')).toBe(0);
    expect(threeHop.parentMap.size).toBe(0);
  });

  it('falls back to dashed wan_arp link without persisting it into lastParents', () => {
    const internetItt = makeRouterDevice(
      'router:192.168.88.1',
      '192.168.88.1',
      'Internet-ITT',
      ['48:8F:5A:B6:04:BF'],
      1,
      'sfpplus2-ISP-iptel'
    );
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN',
      [{ if_index: 1, ip: '181.98.22.146', mac: '48:8F:5A:B6:04:BF' }]
    );

    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: ':memory:',
      LAN_CIDR: '192.168.0.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.0.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const lastParents = new Map<string, readonly [string, string | null, string | null]>();
    const input: TopologyBuildInput = {
      settings,
      devices: new Map<string, ManagedDevice>([
        [internetItt.id, internetItt],
        [ofiCevt.id, ofiCevt]
      ]),
      lldpById: new Map(),
      lastParents,
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      localArpRows: [],
      freshLocalArpRows: [],
      nodeOverrides: new Map(),
      nodeIdentities: new Map(),
      portAnchors: new Map(),
      offlineNodes: new Map(),
      lastKnownNodes: new Map(),
      lastKnownLinks: new Map(),
      lastOnlineTs: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1000
    };
    const { payload } = buildTopologyPayload(input);
    const fallbackLink = payload.links.find(
      (l: TopologyLink) => l.target === 'router' && l.source === 'router:192.168.88.1'
    );
    expect(fallbackLink).toMatchObject({
      source: 'router:192.168.88.1',
      target: 'router',
      label: 'SFP-1-WAN',
      status: 'arp',
      synthetic: true
    });
    expect(payload.nodes.some((n: TopologyNode) => n.id === 'wan:router:SFP-1-WAN')).toBe(true);
    expect(lastParents.has('router')).toBe(false);
  });

  it('expands a downstream router LAN switch tree layer by layer instead of flattening onto the router', () => {
    const internetItt = makeRouterDevice(
      'router:192.168.88.1',
      '192.168.88.1',
      'Internet-ITT',
      ['48:8F:5A:B6:04:BF'],
      2,
      'ISP-1'
    );
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN',
      [{ if_index: 1, ip: '181.98.22.146', mac: '48:8F:5A:B6:04:BF' }]
    );
    const switchItt = makeSwitch(
      'switch:192.168.88.3',
      '192.168.88.3',
      'Switch-ITT',
      'AA:AA:AA:00:00:03',
      [
        { if_index: 7, display: 'Port7', speed_mbps: 10000 },
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 }
      ],
      [
        { if_index: 7, mac: '48:8F:5A:B6:04:BF' },
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' }
      ]
    );
    const dcCore = makeSwitch(
      'switch:192.168.1.171',
      '192.168.1.171',
      'DC-CORE-000973',
      '18:FD:74:16:2D:06',
      [
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 9, display: 'SFP9', speed_mbps: 10000 }
      ],
      [
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 9, mac: '04:F4:1C:A3:F9:FA' },
        { if_index: 9, mac: '04:F4:1C:A3:F9:11' },
        { if_index: 9, mac: '04:F4:1C:A3:F9:12' }
      ]
    );
    const troncPb = makeSwitch(
      'switch:192.168.1.195',
      '192.168.1.195',
      'TRONC-PB-001375',
      '04:F4:1C:A3:F9:FA',
      [
        { if_index: 17, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 16, display: 'Port16', speed_mbps: 1000 },
        { if_index: 1, display: 'Port1', speed_mbps: 1000 }
      ],
      [
        { if_index: 17, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 16, mac: '04:F4:1C:A3:F9:11' },
        { if_index: 1, mac: '04:F4:1C:A3:F9:12' }
      ]
    );
    const tramites = makeSwitch(
      'switch:192.168.1.196',
      '192.168.1.196',
      'TRAMITES-001376',
      '04:F4:1C:A3:F9:11',
      [{ if_index: 1, display: 'Port1', speed_mbps: 1000 }],
      [{ if_index: 1, mac: 'D0:EA:11:36:64:9E' }]
    );
    const cajeros = makeSwitch(
      'switch:192.168.1.197',
      '192.168.1.197',
      'CAJEROS-001377',
      '04:F4:1C:A3:F9:12',
      [{ if_index: 1, display: 'Port1', speed_mbps: 1000 }],
      [{ if_index: 1, mac: 'D0:EA:11:36:64:9E' }]
    );

    const { parentMap, depthMap } = inferMultiDeviceTree(
      [internetItt, ofiCevt],
      [switchItt, dcCore, troncPb, tramites, cajeros],
      new Map(),
      new Map()
    );

    expect(parentMap.get(dcCore.id)?.[0]).toBe(ofiCevt.id);
    expect(parentMap.get(troncPb.id)?.[0]).toBe(dcCore.id);
    expect(parentMap.get(tramites.id)?.[0]).toBe(troncPb.id);
    expect(parentMap.get(cajeros.id)?.[0]).toBe(troncPb.id);
    expect(depthMap.get(dcCore.id)).toBe(3);
    expect(depthMap.get(troncPb.id)).toBe(4);
    expect(depthMap.get(tramites.id)).toBe(5);
    expect(depthMap.get(cajeros.id)).toBe(5);
  });

  it('prevents a labeled uplink port from hijacking a sibling switch when the router MAC ages out (Case 1)', () => {
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN'
    );
    const dcCore = makeSwitch(
      'switch',
      '192.168.1.171',
      'DC-CORE-000973',
      '18:FD:74:16:2D:06',
      [
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 9, display: 'SFP9 (TRONC-PB-001375)', speed_mbps: 10000 },
        { if_index: 10, display: 'SFP10 (PISO2-000571)', speed_mbps: 10000 }
      ],
      [
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 9, mac: '04:F4:1C:A3:F9:FA' },
        { if_index: 9, mac: '04:F4:1C:A3:F9:FB' },
        { if_index: 10, mac: 'AA:BB:CC:00:05:71' },
        { if_index: 10, mac: 'AA:BB:CC:00:11:91' }
      ]
    );
    const siblingPb = makeSwitch(
      'switch:192.168.1.199',
      '192.168.1.199',
      'SIBLING-PB-001399',
      '04:F4:1C:A3:F9:FB',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      []
    );
    const troncPb = makeSwitch(
      'switch:192.168.1.195',
      '192.168.1.195',
      'TRONC-PB-001375',
      '04:F4:1C:A3:F9:FA',
      [{ if_index: 17, display: 'SFP1', speed_mbps: 10000 }],
      [{ if_index: 17, mac: 'D0:EA:11:36:64:9E' }]
    );
    const piso2 = makeSwitch(
      'switch:192.168.1.172',
      '192.168.1.172',
      'PISO2-000571',
      'AA:BB:CC:00:05:71',
      [
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 2, display: 'Port2 (USUARIOS-001191)', speed_mbps: 1000 }
      ],
      [
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 2, mac: 'AA:BB:CC:00:11:91' }
      ]
    );
    // Router MAC aged out on Port1 (PISO2-000571), but TRONC-PB-001375 is still seen there (dlCount = 1 < 2 on DC-CORE SFP9).
    const usuarios = makeSwitch(
      'switch:192.168.1.168',
      '192.168.1.168',
      'USUARIOS-001191',
      'AA:BB:CC:00:11:91',
      [{ if_index: 1, display: 'Port1 (PISO2-000571)', speed_mbps: 1000 }],
      [{ if_index: 1, mac: '04:F4:1C:A3:F9:FA' }]
    );

    const { parentMap } = inferMultiDeviceTree(
      [ofiCevt],
      [dcCore, piso2, usuarios, troncPb, siblingPb],
      new Map(),
      new Map()
    );

    expect(parentMap.get(piso2.id)?.[0]).toBe(dcCore.id);
    expect(parentMap.get(usuarios.id)?.[0]).toBe(piso2.id);
    expect(parentMap.get(troncPb.id)?.[0]).toBe(dcCore.id);
    expect(parentMap.get(troncPb.id)?.[1]).toBe('SFP9 (TRONC-PB-001375)');
  });

  it('blocks an unlabeled uplink port from hijacking a sibling switch when an ancestor MAC is in its FDB (Case 2)', () => {
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN'
    );
    const dcCore = makeSwitch(
      'switch',
      '192.168.1.171',
      'DC-CORE-000973',
      '18:FD:74:16:2D:06',
      [
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 9, display: 'SFP9', speed_mbps: 10000 },
        { if_index: 10, display: 'SFP10', speed_mbps: 10000 }
      ],
      [
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 9, mac: '04:F4:1C:A3:F9:FA' },
        { if_index: 9, mac: 'AA:BB:CC:00:99:99' },
        { if_index: 9, mac: 'AA:BB:CC:00:99:98' },
        { if_index: 10, mac: 'AA:BB:CC:00:05:71' },
        { if_index: 10, mac: 'AA:BB:CC:00:11:91' }
      ]
    );
    const piso2 = makeSwitch(
      'switch:192.168.1.172',
      '192.168.1.172',
      'PISO2-000571',
      'AA:BB:CC:00:05:71',
      [
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 2, display: 'Port2', speed_mbps: 1000 }
      ],
      [
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 2, mac: 'AA:BB:CC:00:11:91' }
      ]
    );
    // Unlabeled port sees ancestor PISO2 MAC AND TRONC-PB MAC (no router MAC); ordered before TRONC-PB.
    const usuarios = makeSwitch(
      'switch:192.168.1.168',
      '192.168.1.168',
      'USUARIOS-001191',
      'AA:BB:CC:00:11:91',
      [{ if_index: 1, display: 'ether1', speed_mbps: 1000 }],
      [
        { if_index: 1, mac: 'AA:BB:CC:00:05:71' },
        { if_index: 1, mac: '04:F4:1C:A3:F9:FA' }
      ]
    );
    const troncPb = makeSwitch(
      'switch:192.168.1.195',
      '192.168.1.195',
      'TRONC-PB-001375',
      '04:F4:1C:A3:F9:FA',
      [{ if_index: 17, display: 'SFP1', speed_mbps: 10000 }],
      [{ if_index: 17, mac: 'D0:EA:11:36:64:9E' }]
    );
    const siblingPb = makeSwitch(
      'switch:192.168.1.199',
      '192.168.1.199',
      'SIBLING-PB-001399',
      'AA:BB:CC:00:99:99',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      []
    );
    const siblingPb2 = makeSwitch(
      'switch:192.168.1.198',
      '192.168.1.198',
      'SIBLING-PB-001398',
      'AA:BB:CC:00:99:98',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      []
    );

    const { parentMap } = inferMultiDeviceTree(
      [ofiCevt],
      [dcCore, piso2, usuarios, troncPb, siblingPb, siblingPb2],
      new Map(),
      new Map()
    );

    expect(parentMap.get(piso2.id)?.[0]).toBe(dcCore.id);
    expect(parentMap.get(usuarios.id)?.[0]).toBe(piso2.id);
    expect(parentMap.get(troncPb.id)?.[0]).toBe(dcCore.id);
  });

  it('preserves indirect child fallback on labeled port when intermediate switch is down (Case 3)', () => {
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN'
    );
    const dcCore = makeSwitch(
      'switch',
      '192.168.1.171',
      'DC-CORE-000973',
      '18:FD:74:16:2D:06',
      [
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 },
        { if_index: 2, display: 'SFP2 (DC-01-000545)', speed_mbps: 10000 }
      ],
      [
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 2, mac: 'AA:BB:CC:00:05:71' }
      ]
    );
    // Intermediate switch DC-01 is down / has empty FDB.
    const dc01 = makeSwitch(
      'switch:192.168.1.170',
      '192.168.1.170',
      'DC-01-000545',
      'AA:BB:CC:00:05:45',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      []
    );
    const piso2 = makeSwitch(
      'switch:192.168.1.172',
      '192.168.1.172',
      'PISO2-000571',
      'AA:BB:CC:00:05:71',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      [{ if_index: 1, mac: 'D0:EA:11:36:64:9E' }]
    );

    const { parentMap } = inferMultiDeviceTree(
      [ofiCevt],
      [dcCore, dc01, piso2],
      new Map(),
      new Map()
    );

    expect(parentMap.get(dcCore.id)?.[0]).toBe(ofiCevt.id);
    expect(parentMap.get(piso2.id)?.[0]).toBe(dcCore.id);
    expect(parentMap.get(piso2.id)?.[1]).toBe('SFP2 (DC-01-000545)');
  });

  it('prefers an unlabeled router-uplink port over a port labeled with another managed switch (Case 4)', () => {
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN'
    );
    const dcCore = makeSwitch(
      'switch',
      '192.168.1.171',
      'DC-CORE-000973',
      '18:FD:74:16:2D:06',
      [
        { if_index: 11, display: 'SFP11 (NODO-LAB-000720)', speed_mbps: 10000 },
        { if_index: 1, display: 'SFP1', speed_mbps: 10000 }
      ],
      [
        { if_index: 11, mac: 'D0:EA:11:36:64:9E' },
        { if_index: 1, mac: 'D0:EA:11:36:64:9E' }
      ]
    );
    const nodoLab = makeSwitch(
      'switch:192.168.1.180',
      '192.168.1.180',
      'NODO-LAB-000720',
      'AA:BB:CC:00:07:20',
      [{ if_index: 1, display: 'SFP1', speed_mbps: 10000 }],
      []
    );

    const { parentMap } = inferMultiDeviceTree([ofiCevt], [dcCore, nodoLab], new Map(), new Map());

    expect(parentMap.get(dcCore.id)?.[0]).toBe(ofiCevt.id);
    expect(parentMap.get(dcCore.id)?.[1]).toBe('SFP1');
  });

  it('does not emit a synthetic ghost hub on a port labeled with another managed switch (Case 5)', () => {
    const ofiCevt = makeRouterDevice(
      'router',
      '192.168.0.1',
      'OFI-CEVT-001361',
      ['D0:EA:11:36:64:9E'],
      1,
      'SFP-1-WAN'
    );
    const piso2: ManagedDevice = {
      id: 'switch:192.168.1.172',
      ip: '192.168.1.172',
      name: 'PISO2-000571',
      role: 'switch',
      version: '3',
      sys_descr: 'SwitchOS',
      macs: new Set(['AA:BB:CC:00:05:71']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'sfp1',
            label: 'sfp1',
            display: 'SFP1',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: 'AA:BB:CC:00:05:71',
        fdb: [{ if_index: 1, mac: 'D0:EA:11:36:64:9E', bridge_port: 1, status: 3 }]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const usuarios: ManagedDevice = {
      id: 'switch:192.168.1.168',
      ip: '192.168.1.168',
      name: 'USUARIOS-001191',
      role: 'switch',
      version: '3',
      sys_descr: 'SwitchOS',
      macs: new Set(['AA:BB:CC:00:11:91']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'ether1',
            label: 'Port1 (PISO2-000571)',
            display: 'Port1 (PISO2-000571)',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: 'AA:BB:CC:00:11:91',
        fdb: [
          { if_index: 1, mac: '10:00:00:00:00:01', bridge_port: 1, status: 3 },
          { if_index: 1, mac: '10:00:00:00:00:02', bridge_port: 1, status: 3 },
          { if_index: 1, mac: '10:00:00:00:00:03', bridge_port: 1, status: 3 },
          { if_index: 1, mac: '10:00:00:00:00:04', bridge_port: 1, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };

    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: ':memory:',
      LAN_CIDR: '192.168.0.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.0.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const input: TopologyBuildInput = {
      settings,
      devices: new Map<string, ManagedDevice>([
        [ofiCevt.id, ofiCevt],
        [piso2.id, piso2],
        [usuarios.id, usuarios]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      localArpRows: [],
      freshLocalArpRows: [],
      nodeOverrides: new Map(),
      nodeIdentities: new Map(),
      portAnchors: new Map(),
      offlineNodes: new Map(),
      lastKnownNodes: new Map(),
      lastKnownLinks: new Map(),
      lastOnlineTs: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1000
    };

    const { payload } = buildTopologyPayload(input);
    expect(payload.nodes.some((n) => n.id === 'hub:switch:192.168.1.168:if1')).toBe(false);
    expect(payload.links.some((l) => l.source === 'switch:192.168.1.168')).toBe(false);
  });

  it('retains last known MAC on stale switches via device macs or router ARP fallback', () => {
    const router = makeRouterDevice(
      'router',
      '192.168.88.1',
      'Internet-ITT',
      ['48:8F:5A:B6:04:BF'],
      1,
      'sfp-wan',
      [{ if_index: 2, ip: '192.168.88.6', mac: 'AA:BB:CC:DD:EE:FF' }]
    );
    const staleWithMacs: ManagedDevice = {
      id: 'switch:192.168.100.7',
      ip: '192.168.100.7',
      name: 'Telefonia',
      role: 'switch',
      version: '2c',
      sys_descr: 'CSS610-8G-2S+ SwOS v2.21',
      macs: new Set(['F4:1E:57:E8:7C:54']),
      metrics: null,
      topo: null,
      last_ok_ts: 900,
      miss_count: 3
    };
    const staleWithArpOnly: ManagedDevice = {
      id: 'switch:192.168.88.6',
      ip: '192.168.88.6',
      name: 'Telefonia-ARP',
      role: 'switch',
      version: '2c',
      sys_descr: 'CSS610-8G-2S+ SwOS v2.21',
      macs: new Set(),
      metrics: null,
      topo: null,
      last_ok_ts: 900,
      miss_count: 3
    };

    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: ':memory:',
      LAN_CIDR: '192.168.88.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const input: TopologyBuildInput = {
      settings,
      devices: new Map<string, ManagedDevice>([
        [router.id, router],
        [staleWithMacs.id, staleWithMacs],
        [staleWithArpOnly.id, staleWithArpOnly]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      localArpRows: [],
      freshLocalArpRows: [],
      nodeOverrides: new Map(),
      nodeIdentities: new Map(),
      portAnchors: new Map(),
      offlineNodes: new Map(),
      lastKnownNodes: new Map(),
      lastKnownLinks: new Map(),
      lastOnlineTs: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1000
    };

    const { payload } = buildTopologyPayload(input);
    const nodeA = payload.nodes.find((n) => n.id === staleWithMacs.id);
    const nodeB = payload.nodes.find((n) => n.id === staleWithArpOnly.id);
    expect(nodeA?.status).toBe('stale');
    expect(nodeA?.mac).toBe('F4:1E:57:E8:7C:54');
    expect(nodeB?.status).toBe('stale');
    expect(nodeB?.mac).toBe('AA:BB:CC:DD:EE:FF');
  });

  it('excludes is_uplink ports (switch and router) from detectMacSpoofAnomalies() while keeping dual access-port spoof alerts', () => {
    const hostMac = 'D8:5E:D3:D5:E5:D4';
    const spoofedMac = 'AA:BB:CC:11:22:33';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.1.1',
      name: 'RTR-CORE',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['D0:EA:11:36:64:9E']),
      metrics: {
        interfaces: [
          {
            if_index: 1,
            name: 'ether1-wan',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 2,
            name: 'sfp1-downlink',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        default_wan_if_indices: [1],
        arp: [],
        // Managed child switch MAC omitted so iterActiveAccessPorts does NOT skip sfp1-downlink
        fdb: [{ mac: hostMac, bridge_port: 2, if_index: 2, status: 3 }]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const parentSw: ManagedDevice = {
      id: 'switch:192.168.1.10',
      ip: '192.168.1.10',
      name: 'LAB-TEL-001217',
      role: 'switch',
      version: '2c',
      sys_descr: 'CSS610',
      macs: new Set(['11:22:33:44:55:01']),
      metrics: {
        ports: [
          {
            if_index: 10,
            port: 'SFP+2',
            label: 'SFP+2',
            display: 'SFP+2',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 5,
            port: 'Port5',
            label: 'Port5',
            display: 'Port5',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [],
        // hostMac appears on uplink SFP+2 without child switch MAC; spoofedMac appears on access Port5
        fdb: [
          { mac: hostMac, bridge_port: 10, if_index: 10, status: 3 },
          { mac: spoofedMac, bridge_port: 5, if_index: 5, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const childSw: ManagedDevice = {
      id: 'switch:192.168.1.11',
      ip: '192.168.1.11',
      name: 'DC-02-000546',
      role: 'switch',
      version: '2c',
      sys_descr: 'CSS610',
      macs: new Set(['11:22:33:44:55:02']),
      metrics: {
        ports: [
          {
            if_index: 5,
            port: 'Port5',
            label: 'Port5',
            display: 'Port5',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 6,
            port: 'Port6',
            label: 'Port6',
            display: 'Port6',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [],
        fdb: [
          { mac: hostMac, bridge_port: 5, if_index: 5, status: 3 },
          { mac: spoofedMac, bridge_port: 6, if_index: 6, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: ':memory:',
      LAN_CIDR: '192.168.1.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.1.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const lastParents = new Map<string, readonly [string, string | null, string | null]>([
      [parentSw.id, [router.id, 'sfp1-downlink', null]],
      [childSw.id, [parentSw.id, 'SFP+2', null]]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map<string, ManagedDevice>([
        [router.id, router],
        [parentSw.id, parentSw],
        [childSw.id, childSw]
      ]),
      lldpById: new Map(),
      lastParents,
      macFlapState: createMacFlapTrackerState(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeIdentities: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1000
    });

    const routerNode = res.payload.nodes.find((n) => n.id === router.id);
    const parentSwNode = res.payload.nodes.find((n) => n.id === parentSw.id);
    expect(
      routerNode?.type === 'router'
        ? routerNode.details?.interfaces?.find((it) => it.name === 'sfp1-downlink')?.is_uplink
        : undefined
    ).toBe(true);
    expect(
      parentSwNode?.type === 'switch'
        ? parentSwNode.details?.ports?.find((p) => p.port === 'SFP+2')?.is_uplink
        : undefined
    ).toBe(true);

    const hostAnoms = res.securityAnomalies.filter((a) => a.mac === hostMac);
    expect(hostAnoms).toEqual([]);
    const spoofAnoms = res.securityAnomalies.filter((a) => a.mac === spoofedMac);
    expect(spoofAnoms).toHaveLength(1);
    expect(spoofAnoms[0]?.kind).toBe('mac_spoof_simultaneous');
  });

  it('keeps router and switch deviceName instead of LLDP childPort (e.g. bridge/ether7)', () => {
    const rootRouter = makeRouterDevice(
      'router',
      '192.168.1.1',
      'OFI-CEVT-001361',
      ['00:11:22:33:44:01'],
      1,
      'SFP-1-WAN'
    );
    const parentSw: ManagedDevice = {
      id: 'switch:192.168.1.130',
      ip: '192.168.1.130',
      name: 'PLANTA-001008',
      role: 'switch',
      version: '3',
      sys_descr: 'CBS250',
      macs: new Set(['00:11:22:33:44:02']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'GigabitEthernet1',
            display: 'GigabitEthernet1',
            label: '',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            port: 'GigabitEthernet4',
            display: 'GigabitEthernet4',
            label: '',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 5,
            port: 'GigabitEthernet5',
            display: 'GigabitEthernet5',
            label: '',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        fdb: [
          { mac: '00:11:22:33:44:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '48:A9:8A:C8:AD:72', bridge_port: 4, if_index: 4, status: 3 },
          { mac: '00:11:22:33:44:03', bridge_port: 5, if_index: 5, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const telRouter: ManagedDevice = {
      ...makeRouterDevice(
        'router:192.168.100.3',
        '192.168.100.3',
        'TEL-001383',
        ['48:A9:8A:C8:AD:72'],
        7,
        'ether7'
      ),
      topo: { default_wan_if_indices: [], arp: [] }
    };
    const edgeSw: ManagedDevice = {
      id: 'switch:192.168.1.131',
      ip: '192.168.1.131',
      name: 'SW-EDGE-000100',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(['00:11:22:33:44:03']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'sfp1',
            display: 'sfp1',
            label: '',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: { fdb: [] },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: ':memory:',
      LAN_CIDR: '192.168.1.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.1.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const lldpById = new Map([
      [
        parentSw.id,
        [
          {
            local_port_num: 4,
            local_port: 'GigabitEthernet4',
            rem_chassis_mac: '48:A9:8A:C8:AD:72',
            rem_sys_name: 'TEL-001383',
            rem_port_id: 'bridge/ether7'
          },
          {
            local_port_num: 5,
            local_port: 'GigabitEthernet5',
            rem_chassis_mac: '00:11:22:33:44:03',
            rem_sys_name: 'SW-EDGE-000100',
            rem_port_id: 'sfp1'
          }
        ]
      ]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map<string, ManagedDevice>([
        [rootRouter.id, rootRouter],
        [parentSw.id, parentSw],
        [telRouter.id, telRouter],
        [edgeSw.id, edgeSw]
      ]),
      lldpById,
      lastParents: new Map(),
      macFlapState: createMacFlapTrackerState(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeIdentities: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1000
    });

    const telNode = res.payload.nodes.find((n) => n.id === telRouter.id);
    const edgeNode = res.payload.nodes.find((n) => n.id === edgeSw.id);
    expect(telNode?.name).toBe('TEL-001383');
    expect(telNode?.host_name).toBe('TEL-001383');
    expect(edgeNode?.name).toBe('SW-EDGE-000100');
    expect(edgeNode?.host_name).toBe('SW-EDGE-000100');

    const telLink = res.payload.links.find(
      (l) => l.source === parentSw.id && l.target === telRouter.id
    );
    const edgeLink = res.payload.links.find(
      (l) => l.source === parentSw.id && l.target === edgeSw.id
    );
    expect(telLink?.label).toBe('GigabitEthernet4');
    expect(edgeLink?.label).toBe('GigabitEthernet5');
  });
});
