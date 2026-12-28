import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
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
});
