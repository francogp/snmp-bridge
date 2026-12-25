// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { parseRouterWifiClients } from '../src/server/routerWifi.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { filterGhostDuplicates, parseMeshTopology } from '../src/server/tplinkParsers.ts';
import { macLaaKey } from '../src/shared/mac.ts';
import type { MeshClient, TopologyNode } from '../src/shared/types.ts';
import { buildNodeFields } from '../src/ui/detailFields.ts';
import { renderTopologyLink } from '../src/ui/rendererLinks.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

describe('macLaaKey', () => {
  it('maps Poco F8 Ultra primary and MLO LAA sibling to the same /40 base key', () => {
    const primary = macLaaKey('08:B3:39:19:27:89');
    const sibling = macLaaKey('0A:B3:39:19:27:09');
    expect(primary).toEqual({ isLaa: false, key: '8:B3:39:19:27' });
    expect(sibling).toEqual({ isLaa: true, key: '8:B3:39:19:27' });
  });

  it('returns null for malformed MACs', () => {
    expect(macLaaKey('bad')).toBeNull();
  });
});

describe('RouterOS mld-link-addresses', () => {
  it('parses mld-link-addresses from comma-separated strings and arrays', () => {
    const parsed = parseRouterWifiClients([
      {
        'mac-address': '08:B3:39:19:27:89',
        'dhcp-address': '192.168.88.245',
        interface: 'mld1',
        band: '5ghz-be',
        signal: -62,
        'mld-link-addresses': '08:b3:39:19:27:89, 0a:b3:39:19:27:09, invalid'
      },
      {
        'mac-address': 'AA:BB:CC:DD:EE:01',
        interface: 'wifi1',
        band: '6ghz-be',
        signal: -55,
        'mld-link-addresses': ['12:34:56:78:9A:BC', 'AA:BB:CC:DD:EE:01']
      }
    ]);

    expect(parsed.get('08:B3:39:19:27:89')?.link_macs).toEqual(['0A:B3:39:19:27:09']);
    expect(parsed.get('AA:BB:CC:DD:EE:01')?.link_macs).toEqual(['12:34:56:78:9A:BC']);
  });
});

describe('TP-Link MLO parsing & ghost linked_macs preservation', () => {
  it('preserves filtered LAA ghost MACs inside primary client linked_macs', () => {
    const clients = new Map<string, MeshClient>([
      [
        '08:B3:39:19:27:89',
        {
          mac: '08:B3:39:19:27:89',
          ip: '192.168.88.245',
          hostname: 'Poco-F8-Ultra',
          band: '5G',
          rssi: -68,
          is_wired: false
        }
      ],
      [
        '0A:B3:39:19:27:09',
        {
          mac: '0A:B3:39:19:27:09',
          ip: null,
          hostname: 'network device',
          band: 'wired',
          rssi: 0,
          is_wired: true
        }
      ]
    ]);
    const filtered = filterGhostDuplicates(clients);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.mac).toBe('08:B3:39:19:27:89');
    expect(filtered[0]?.linked_macs).toEqual(['0A:B3:39:19:27:09']);
  });

  it('uses txrateMlo/rxrateMlo and avoids wired band when deviceTag is mlo', () => {
    const parsed = parseMeshTopology({
      data: {
        mesh_sclient_list: [
          {
            mac: '68:7F:F0:21:8F:FC',
            mesh_nclient_list: [
              {
                mac: '08:B3:39:19:27:89',
                ip: '192.168.88.245',
                name: 'Poco',
                deviceTag: 'mlo',
                txrateMlo: 1441,
                rxrateMlo: 1200,
                signal_strength: -65
              }
            ]
          }
        ]
      }
    });
    const client = parsed.clientsByMac.get('08:B3:39:19:27:89');
    expect(client?.band).toBe('unknown');
    expect(client?.is_wired).toBe(false);
    expect(client?.tx_rate_mbps).toBe(1441);
    expect(client?.rx_rate_mbps).toBe(1200);
  });
});

describe('buildTopologyPayload generic MLO/LAA correlation', () => {
  it('suppresses IP-less LAA FDB sibling and explicit RouterOS mld-link-addresses, keeping IP-bearing LAA MACs', () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'Homelab',
      BRIDGE_API_KEY: 'test-key-for-mlo-correlation-123456',
      LAN_CIDRS: '192.168.88.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false'
    });
    const router = {
      id: 'router',
      name: 'MikroTik-Franco',
      ip: '192.168.88.1',
      version: '3' as const,
      sys_descr: 'MikroTik',
      role: 'router' as const,
      macs: new Set(['00:11:22:33:44:55']),
      metrics: { cpu_pct: 5, mem_used_pct: 20, temp_c: 45, uptime_sec: 1000, interfaces: [] },
      ports: [
        {
          index: 4,
          port: 'ether4-LAN',
          display: 'Ether 4',
          status: 'up',
          speed_mbps: 1000,
          is_uplink: false,
          label: 'ether4-LAN'
        }
      ],
      topo: {
        arp: [
          { if_index: 4, ip: '192.168.88.245', mac: '08:B3:39:19:27:89' },
          { if_index: 4, ip: '192.168.88.246', mac: '0A:B3:39:19:27:99' },
          { if_index: 4, ip: '192.168.88.26', mac: 'A2:17:1B:DE:4C:3F' }
        ],
        fdb: [
          { mac: '0A:B3:39:19:27:09', if_index: 4, bridge_port: 4, status: 3 },
          { mac: '0A:B3:39:19:27:99', if_index: 4, bridge_port: 4, status: 3 },
          { mac: 'DE:AD:BE:EF:00:01', if_index: 4, bridge_port: 4, status: 3 }
        ]
      },
      miss_count: 0,
      last_ok_ts: 1000,
      default_route_known: true,
      default_wan_if_indices: new Set<number>()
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
            name: 'BE230',
            model: 'BE230',
            ip: '192.168.88.4',
            mac: '68:7F:F0:21:8F:FC',
            cpu_pct: 5,
            mem_used_pct: 40
          }
        ],
        clients: [
          {
            mac: '08:B3:39:19:27:89',
            ip: '192.168.88.245',
            hostname: 'Poco-F8-Ultra',
            band: '5G',
            rssi: -68,
            ap_mac: '68:7F:F0:21:8F:FC',
            is_wired: false
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      routerWifiClients: new Map([
        [
          'A2:17:1B:DE:4C:3F',
          {
            mac: 'A2:17:1B:DE:4C:3F',
            ip: '192.168.88.26',
            hostname: 'Redmi-Note-14-Pro-5G',
            iface: 'mld1',
            ssid: 'Sala-PC',
            band: '2.4G',
            rssi: -58,
            link_macs: ['DE:AD:BE:EF:00:01']
          }
        ]
      ]),
      nowTs: 1000
    });

    expect(payload.nodes.find((n) => n.mac === '0A:B3:39:19:27:09')).toBeUndefined();
    expect(payload.nodes.find((n) => n.mac === 'DE:AD:BE:EF:00:01')).toBeUndefined();
    // Separate device with its own IP sharing /40 LAA prefix MUST remain visible
    expect(payload.nodes.find((n) => n.mac === '0A:B3:39:19:27:99')).toBeDefined();

    const poco = payload.nodes.find((n) => n.mac === '08:B3:39:19:27:89');
    expect(poco?.linked_macs).toEqual(['0A:B3:39:19:27:09']);

    const redmi = payload.nodes.find((n) => n.mac === 'A2:17:1B:DE:4C:3F');
    expect(redmi?.linked_macs).toEqual(['DE:AD:BE:EF:00:01']);
  });
});

describe('UI hygiene for wired 0dBm and linked_macs detail field', () => {
  it('omits 0dBm signal reading on wired or zero-rssi links', () => {
    const linkLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const labelLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const ap: TopologyNode = { id: 'ap:1', name: 'AP', type: 'ap', status: 'up' };
    const client: TopologyNode = {
      id: 'wifi:1',
      name: 'Client',
      type: 'wifi_client',
      band: 'wired',
      rssi: 0,
      status: 'up'
    };
    renderTopologyLink(
      linkLayer,
      labelLayer,
      { source: 'ap:1', target: 'wifi:1', band: 'wired', rssi: 0, status: 'up' },
      { x: 0, y: 0 },
      { x: 0, y: 120 },
      ap,
      client
    );
    expect(labelLayer.textContent ?? '').not.toContain('0dBm');
    expect(labelLayer.textContent ?? '').toContain('Cableado');
  });

  it('shows linked_macs, last_seen_ts, and delete_at_ts in buildNodeFields', () => {
    const node: TopologyNode = {
      id: 'wifi:08:B3:39:19:27:89',
      name: 'Poco F8 Ultra',
      type: 'wifi_client',
      ip: '192.168.88.245',
      mac: '08:B3:39:19:27:89',
      linked_macs: ['0A:B3:39:19:27:09'],
      last_seen_ts: 1_766_530_000,
      delete_at_ts: 1_767_739_600,
      status: 'up'
    };
    const fields = buildNodeFields(node);
    expect(fields.find((f) => f.k === 'MACs vinculadas')?.v).toBe('0A:B3:39:19:27:09');
    expect(fields.find((f) => f.k === 'Última vez visto')?.v).toBeTruthy();
    expect(fields.find((f) => f.k === 'Eliminación programada')?.v).toBeTruthy();
  });
});
