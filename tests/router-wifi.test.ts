import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { parseRouterWifiClients } from '../src/server/routerWifi.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

describe('RouterOS Wi-Fi registration table signal enrichment', () => {
  it('parses RouterOS Wi-Fi clients with band and dBm signal', () => {
    const map = parseRouterWifiClients([
      {
        interface: 'WIFI-2Ghtz',
        ssid: 'Sala-PC',
        'mac-address': 'a2:17:1b:de:4c:3f',
        'dhcp-address': '192.168.88.26',
        'dhcp-hostname': 'Redmi-Note-14-Pro-5G',
        signal: '-59',
        band: '2ghz-ax'
      },
      {
        interface: 'WIFI-5Ghtz',
        'mac-address': 'AA:BB:CC:DD:EE:11',
        signal: -64,
        band: '5ghz-ax'
      },
      { invalid: true }
    ]);

    expect(map.get('A2:17:1B:DE:4C:3F')).toEqual({
      mac: 'A2:17:1B:DE:4C:3F',
      ip: '192.168.88.26',
      hostname: 'Redmi-Note-14-Pro-5G',
      iface: 'WIFI-2Ghtz',
      ssid: 'Sala-PC',
      band: '2.4G',
      rssi: -59
    });
    expect(map.get('AA:BB:CC:DD:EE:11')?.band).toBe('5G');
    expect(map.get('AA:BB:CC:DD:EE:11')?.rssi).toBe(-64);
    expect(map.size).toBe(2);
  });

  it('attaches band, rssi, and formatted signal label to clients on router Wi-Fi', () => {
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
      OUI_LOOKUP_ENABLED: 'false'
    });
    const clientMac = 'A2:17:1B:DE:4C:3F';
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
            if_index: 12,
            name: 'WIFI-2Ghtz',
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
        arp: [{ if_index: 12, ip: '192.168.88.26', mac: clientMac }],
        fdb: [{ if_index: 12, bridge_port: 12, status: 3, mac: clientMac }],
        router_macs: ['08:55:31:34:13:46'],
        default_wan_if_indices: [3]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const routerWifiClients = parseRouterWifiClients([
      {
        interface: 'WIFI-2Ghtz',
        ssid: 'Sala-PC',
        'mac-address': clientMac,
        'dhcp-address': '192.168.88.26',
        'dhcp-hostname': 'Redmi-Note-14-Pro-5G',
        signal: '-59',
        band: '2ghz-ax'
      }
    ]);

    const { payload } = buildTopologyPayload({
      settings,
      devices: new Map([['router', router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, ''),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      routerWifiClients,
      nowTs: 1000
    });

    const node = payload.nodes.find((n) => n.mac === clientMac);
    const link = payload.links.find((l) => l.target === node?.id);
    expect(node?.type).toBe('host');
    if (node?.type === 'host') {
      expect(node.band).toBe('2.4G');
      expect(node.rssi).toBe(-59);
    }
    expect(link?.band).toBe('2.4G');
    expect(link?.rssi).toBe(-59);
    expect(link?.label).toBe('2.4G -59dBm');
  });

  it('attaches win_exporter and snmpv3 telemetry to mesh wifi_client nodes', () => {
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
      OUI_LOOKUP_ENABLED: 'false'
    });
    const laptopMac = '2C:9C:58:22:D0:7D';
    const snmpWifiMac = 'AA:BB:CC:DD:EE:22';
    const { payload } = buildTopologyPayload({
      settings,
      devices: new Map(),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, ''),
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            mac: '11:22:33:44:55:66',
            ip: '192.168.88.20',
            name: 'AP-Main',
            model: 'Deco BE65',
            cpu_pct: null,
            mem_used_pct: null
          }
        ],
        clients: [
          {
            mac: laptopMac,
            ip: '192.168.88.252',
            hostname: 'NOTEBOOK-FRANCO',
            ap_mac: '11:22:33:44:55:66',
            band: '5G',
            rssi: -55,
            is_wired: false
          },
          {
            mac: snmpWifiMac,
            ip: '192.168.88.253',
            hostname: 'LINUX-WIFI',
            ap_mac: '11:22:33:44:55:66',
            band: '5G',
            rssi: -62,
            is_wired: false
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      winHostData: new Map([
        [
          '192.168.88.252',
          {
            cpu_pct: 14.5,
            mem_used_pct: 60.3,
            temp_c: 72.0,
            hdd_temp_c: 41.0,
            fan_rpm: 3100,
            uptime_sec: 12345,
            storage: [{ name: 'C:', total_gb: 952.7, free_gb: 566.0, used_pct: 40.6 }],
            storage_used_pct: 40.6,
            sys_descr: 'Windows 11 Education (10.0.26300)',
            serial_number: 'SN-NOTE-001'
          }
        ]
      ]),
      hostSnmpStats: new Map([
        [
          '192.168.88.253',
          {
            cpu_pct: 8.2,
            mem_used_pct: 44.1,
            temp_c: 51.0,
            uptime_sec: 54321,
            sys_descr: 'Linux wifi-box 6.8'
          }
        ]
      ]),
      nowTs: 1000
    });

    const laptop = payload.nodes.find((n) => n.mac === laptopMac);
    expect(laptop?.type).toBe('wifi_client');
    expect(laptop?.source).toBe('wifi+win_exporter');
    expect(laptop?.cpu_pct).toBe(14.5);
    expect(laptop?.mem_used_pct).toBe(60.3);
    expect(laptop?.temp_c).toBe(72);
    expect(laptop?.hdd_temp_c).toBe(41);
    expect(laptop?.fan_rpm).toBe(3100);
    expect(laptop?.uptime_sec).toBe(12345);
    expect(laptop?.storage_used_pct).toBe(40.6);
    expect(laptop?.storage).toHaveLength(1);
    expect(laptop?.sys_descr).toBe('Windows 11 Education (10.0.26300)');
    expect(laptop?.serial_number).toBe('SN-NOTE-001');

    const linuxWifi = payload.nodes.find((n) => n.mac === snmpWifiMac);
    expect(linuxWifi?.type).toBe('wifi_client');
    expect(linuxWifi?.source).toBe('wifi+snmpv3');
    expect(linuxWifi?.cpu_pct).toBe(8.2);
    expect(linuxWifi?.mem_used_pct).toBe(44.1);
    expect(linuxWifi?.temp_c).toBe(51);
    expect(linuxWifi?.uptime_sec).toBe(54321);
    expect(linuxWifi?.sys_descr).toBe('Linux wifi-box 6.8');
  });
});
