import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

describe('topology synthetic 1:1 parity with Python (192.168.88.210)', () => {
  it('resolves physical router FDB port (ether3) instead of bridge-local and marks Wi-Fi links status up', () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-key-123456',
      LAN_CIDRS: '192.168.88.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'true',
      TPLINK_HOST: 'http://192.168.88.3',
      TPLINK_PASSWORD: 'secret'
    });

    const router: ManagedDevice = {
      id: 'router',
      name: 'MikroTik-Franco',
      ip: '192.168.88.1',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS RB5009',
      macs: new Set(['08:55:31:34:13:46']),
      miss_count: 0,
      last_ok_ts: 1200,
      metrics: {
        cpu_pct: 1,
        mem_used_pct: 36,
        temp_c: 59,
        uptime_sec: 104400,
        interfaces: [
          {
            if_index: 1,
            name: 'ether1-ISP1-franco',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: 0.2,
            tx_mbps: 0.8
          },
          {
            if_index: 3,
            name: 'ether3',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: 1.5,
            tx_mbps: 2.1
          },
          {
            if_index: 10,
            name: 'bridge-local',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: 1.5,
            tx_mbps: 2.1
          }
        ],
        queues: [
          {
            name: 'Balance-ISP1-Franco',
            rx_mbps: 1.2,
            tx_mbps: 0.4,
            bytes_in: 1024,
            bytes_out: 2048,
            packets_in: 120,
            packets_out: 90,
            queues_in: 0,
            queues_out: 0
          }
        ]
      },
      topo: {
        arp: [{ if_index: 10, ip: '192.168.88.3', mac: '68:7F:F0:6B:3E:0C' }],
        fdb: [
          { mac: '68:7F:F0:6B:3E:0C', bridge_port: 10, if_index: 10, status: 3 },
          { mac: '68:7F:F0:6B:3E:0C', bridge_port: 3, if_index: 3, status: 3 }
        ]
      }
    };

    const { payload } = buildTopologyPayload({
      settings,
      devices: new Map([['router', router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null),
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            name: 'Archer BE400',
            model: 'Archer BE400',
            ip: '192.168.88.3',
            mac: '68:7F:F0:6B:3E:0C',
            cpu_pct: 14,
            mem_used_pct: 51,
            role: 'main_router',
            parent_mac: null
          },
          {
            name: 'Archer BE230',
            model: 'Archer BE230',
            ip: '192.168.88.4',
            mac: '68:7F:F0:21:8F:FC',
            cpu_pct: 7,
            mem_used_pct: 41,
            location: 'living_room',
            parent_mac: '68:7F:F0:6B:3E:0C',
            backhaul: {
              g5: { mbps: 1328, rssi: -64, level: 2 },
              g24: { mbps: 352, rssi: -50, level: 3 }
            }
          }
        ],
        clients: [
          {
            mac: 'B0:78:39:D2:A6:9A',
            ip: '192.168.88.6',
            hostname: 'Aire - Sala PC',
            band: '2.4G',
            rssi: -49,
            ap_mac: '68:7F:F0:6B:3E:0C',
            tx_rate_mbps: 65,
            rx_rate_mbps: 72.2
          },
          {
            mac: '08:B3:39:19:27:89',
            ip: '192.168.88.245',
            hostname: 'Celular Franco - Poco F8 Ultra',
            band: '5G',
            rssi: -55,
            ap_mac: '68:7F:F0:21:8F:FC',
            tx_rate_mbps: 1201,
            rx_rate_mbps: 1297
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      offlineNodes: new Map([
        [
          'dev:70:1A:B8:79:2B:6F',
          {
            node_id: 'dev:70:1A:B8:79:2B:6F',
            node_type: 'host',
            name: 'Celia-PC',
            ip: '192.168.88.240',
            mac: '70:1A:B8:79:2B:6F',
            vendor: 'Intel Corporate',
            parent_id: 'router',
            parent_label: null,
            last_band: null,
            offline_since_ts: 1000,
            last_online_ts: 900
          }
        ]
      ]),
      nowTs: 1200
    });

    const be400Link = payload.links.find((l) => l.target === 'ap:68:7F:F0:6B:3E:0C');
    expect(be400Link).toMatchObject({
      source: 'router',
      label: 'ether3',
      status: 'up'
    });

    const bhLink = payload.links.find((l) => l.band === 'backhaul');
    expect(bhLink).toMatchObject({
      source: 'ap:68:7F:F0:6B:3E:0C',
      target: 'ap:68:7F:F0:21:8F:FC',
      status: 'up'
    });

    const wifiLinks = payload.links.filter(
      (l) => payload.nodes.find((n) => n.id === l.target)?.type === 'wifi_client'
    );
    expect(wifiLinks).toHaveLength(2);
    for (const l of wifiLinks) {
      expect(l.status).toBe('up');
    }

    const routerNode = payload.nodes.find((n) => n.id === 'router');
    expect(routerNode?.type).toBe('router');
    if (routerNode?.type === 'router') {
      expect(routerNode.queues?.[0]?.name).toBe('Balance-ISP1-Franco');
    }

    const celia = payload.nodes.find((n) => n.id === 'dev:70:1A:B8:79:2B:6F');
    expect(celia).toMatchObject({
      status: 'down',
      source: 'offline_retained'
    });
  });
});
