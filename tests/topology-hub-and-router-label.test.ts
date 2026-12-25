// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import type { DbOfflineNode } from '../src/server/db.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { appendRetainedOfflineNodes } from '../src/server/topologyRetained.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { renderTopologyLink } from '../src/ui/rendererLinks.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeSvgGroup(): SVGGElement {
  return document.createElementNS('http://www.w3.org/2000/svg', 'g');
}

describe('Ghost hub exclusion in retained offline nodes', () => {
  it('ignores persisted ephemeral positional hub rows when assembling retained offline nodes', () => {
    const seen = new Set<string>(['sw:core', 'sw:aruba']);
    const nodes: TopologyNode[] = [
      { id: 'sw:core', name: 'DC-CORE-000973', type: 'switch', status: 'up' },
      { id: 'sw:aruba', name: 'ARUBA-001359', type: 'switch', status: 'up' }
    ];
    const links: TopologyLink[] = [
      { source: 'sw:core', target: 'sw:aruba', label: 'Ether 16', status: 'up' }
    ];
    const offlineNodes = new Map<string, DbOfflineNode>([
      [
        'hub:sw:core:if16',
        {
          node_id: 'hub:sw:core:if16',
          name: 'ARUBA-001359',
          node_type: 'hub',
          ip: null,
          mac: null,
          vendor: null,
          parent_id: 'sw:core',
          parent_label: 'Ether 16',
          last_band: null,
          last_online_ts: 1000,
          offline_since_ts: 1000
        }
      ],
      [
        'host:aa:bb:cc:dd:ee:ff',
        {
          node_id: 'host:aa:bb:cc:dd:ee:ff',
          name: 'PC-REAL',
          node_type: 'host',
          ip: '192.168.0.50',
          mac: 'aa:bb:cc:dd:ee:ff',
          vendor: 'Dell',
          parent_id: 'sw:core',
          parent_label: 'Ether 5',
          last_band: null,
          last_online_ts: 1000,
          offline_since_ts: 1000
        }
      ]
    ]);

    appendRetainedOfflineNodes(
      {
        settings: { offlineRetentionHours: 72 },
        offlineNodes,
        nowTs: 1100
      },
      seen,
      nodes,
      links,
      'sw:core'
    );

    expect(nodes.some((n) => n.id === 'hub:sw:core:if16')).toBe(false);
    expect(nodes.some((n) => n.id === 'host:aa:bb:cc:dd:ee:ff')).toBe(true);
  });
});

describe('Router child Ethernet port pill rendering', () => {
  it('draws the port label pill on links whose target is a child router', () => {
    const linkLayer = makeSvgGroup();
    const labelLayer = makeSvgGroup();
    const srcNode: TopologyNode = {
      id: 'sw:core',
      name: 'DC-CORE-000973',
      type: 'switch',
      status: 'up'
    };
    const tgtNode: TopologyNode = {
      id: 'router:tel',
      name: 'MED-TEL-001218',
      type: 'router',
      ip: '192.168.100.5',
      status: 'up'
    };
    const link: TopologyLink = {
      source: srcNode.id,
      target: tgtNode.id,
      label: 'Port1',
      status: 'up'
    };

    renderTopologyLink(
      linkLayer,
      labelLayer,
      link,
      { x: 0, y: 0 },
      { x: 200, y: 160 },
      srcNode,
      tgtNode
    );

    expect(labelLayer.textContent).toContain('Ether 1');
  });
});

describe('Router FDB access ports do not steal EasyMesh Wi-Fi clients', () => {
  it('places Wi-Fi clients under their AP instead of a router ether4-LAN hub', () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      LAN_CIDR: '192.168.88.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'true',
      TPLINK_HOST: 'http://192.168.88.3',
      TPLINK_PASSWORD: 'pw',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const apMac = '68:7F:F0:88:88:0C';
    const c1Mac = '0A:B3:39:19:27:89';
    const c2Mac = '2C:8C:68:03:00:7D';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'MikroTik-Franco',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS 7.25.3',
      macs: new Set(['08:55:31:34:13:46']),
      metrics: {
        uptime_sec: 1000,
        cpu_pct: 2,
        mem_used_pct: 36,
        interfaces: [
          {
            if_index: 6,
            name: 'ether4-LAN',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: 0,
            tx_mbps: 0
          }
        ]
      },
      topo: {
        arp: [
          { if_index: 6, ip: '192.168.88.3', mac: apMac },
          { if_index: 6, ip: '192.168.88.245', mac: c1Mac },
          { if_index: 6, ip: '192.168.88.252', mac: c2Mac }
        ],
        fdb: [
          { if_index: 6, bridge_port: 6, status: 3, mac: apMac },
          { if_index: 6, bridge_port: 6, status: 3, mac: c1Mac },
          { if_index: 6, bridge_port: 6, status: 3, mac: c2Mac }
        ],
        router_macs: ['08:55:31:34:13:46'],
        default_wan_if_indices: [3]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const { payload } = buildTopologyPayload({
      settings,
      devices: new Map([['router', router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, ''),
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            name: 'Archer BE400',
            model: 'Archer BE400',
            ip: '192.168.88.3',
            mac: apMac,
            cpu_pct: 12,
            mem_used_pct: 50,
            parent_mac: null,
            location: null,
            role: 'main_router',
            firmware_version: null,
            hardware_version: null,
            backhaul: null
          }
        ],
        clients: [
          {
            mac: c1Mac,
            ip: '192.168.88.245',
            hostname: 'POCO-F8-Ultra',
            band: '5G',
            rssi: -57,
            ap_mac: apMac,
            tx_rate_mbps: 1021,
            rx_rate_mbps: 1021,
            is_wired: false
          },
          {
            mac: c2Mac,
            ip: '192.168.88.252',
            hostname: 'NOTEBOOK-FRANCO',
            band: '5G',
            rssi: -58,
            ap_mac: apMac,
            tx_rate_mbps: 865,
            rx_rate_mbps: 865,
            is_wired: false
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      nowTs: 1000
    });

    expect(payload.nodes.some((n) => n.id === 'hub:router:if6')).toBe(false);
    const c1 = payload.nodes.find((n) => n.mac === c1Mac);
    const c2 = payload.nodes.find((n) => n.mac === c2Mac);
    expect(c1?.type).toBe('wifi_client');
    expect(c2?.type).toBe('wifi_client');
    const c1Link = payload.links.find((l) => l.target === c1?.id);
    expect(c1Link?.source).toBe(`ap:${apMac}`);
  });
});
