import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { parseDhcpLeases } from '../src/server/dhcpClient.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
import {
  mergeMultiRouterNameEntries,
  mergeRouterNameEntries,
  parseArpComments
} from '../src/server/routerArpComments.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeSwitch(mac: string, portLabel: string): ManagedDevice {
  return {
    id: 'sw:test',
    ip: '192.168.1.196',
    name: 'TRAMITES-001376',
    role: 'switch',
    version: '2c',
    sys_descr: 'CSS326',
    macs: new Set(['00:11:22:33:44:55']),
    metrics: {
      ports: [
        {
          if_index: 15,
          port: 'ether15',
          label: portLabel,
          display: `Ether 15 (${portLabel})`,
          status: 'up',
          speed_mbps: 1000,
          in_octets: 0,
          out_octets: 0
        }
      ]
    },
    topo: {
      bridge_mac: '00:11:22:33:44:55',
      fdb: [{ mac, bridge_port: 15, if_index: 15, status: 3 }]
    },
    last_ok_ts: 1700000000,
    miss_count: 0
  };
}

function makeRouter(mac: string, ip: string): ManagedDevice {
  return {
    id: 'router',
    ip: '192.168.0.1',
    name: 'ADMINISTRACION',
    role: 'router',
    version: '3',
    sys_descr: 'CCR2116',
    macs: new Set(['d0:ea:11:36:68:73']),
    metrics: { interfaces: [] },
    topo: {
      router_macs: ['d0:ea:11:36:68:73'],
      arp: [{ if_index: 1, ip, mac }]
    },
    last_ok_ts: 1700000000,
    miss_count: 0
  };
}

describe('RouterOS static ARP comments and name priority', () => {
  it('parses all four (disabled, invalid) combinations and only marks disabled when !invalid', () => {
    const arp = parseArpComments([
      {
        address: '192.168.0.193',
        'mac-address': '58:DB:09:9E:4F:FE',
        comment: 'ADMIN | 0 | Caja | TURNOS | Totem',
        disabled: 'false',
        invalid: 'false'
      },
      {
        address: '192.168.0.151',
        'mac-address': '94:DD:F8:9A:63:01',
        comment: 'Real local block',
        disabled: 'true',
        invalid: 'false'
      },
      {
        address: '192.168.1.151',
        'mac-address': '94:DD:F8:9A:63:BF',
        comment: 'ADMIN | 0 | Cajeros | Brother HL-L6415DW | CEVT-001317',
        disabled: 'true',
        invalid: 'true'
      },
      {
        address: '192.168.1.163',
        'mac-address': '2C:C8:1B:54:C8:ED',
        comment: 'DC-02 comment on wrong subnet',
        disabled: 'false',
        invalid: 'true'
      },
      {
        address: '192.168.0.196',
        'mac-address': '58:DB:09:9E:4F:01',
        disabled: 'false',
        invalid: 'false'
      }
    ]);
    expect(arp.size).toBe(4);
    expect(arp.get('58:DB:09:9E:4F:FE')).toEqual({
      ip: '192.168.0.193',
      hostname: null,
      comment: 'ADMIN | 0 | Caja | TURNOS | Totem',
      status: 'arp'
    });
    expect(arp.get('94:DD:F8:9A:63:01')).toEqual({
      ip: '192.168.0.151',
      hostname: null,
      comment: 'Real local block',
      status: 'arp',
      disabled: true
    });
    expect(arp.get('94:DD:F8:9A:63:BF')).toEqual({
      ip: '192.168.1.151',
      hostname: null,
      comment: 'ADMIN | 0 | Cajeros | Brother HL-L6415DW | CEVT-001317',
      status: 'arp',
      invalid: true
    });
    expect(arp.get('2C:C8:1B:54:C8:ED')).toEqual({
      ip: '192.168.1.163',
      hostname: null,
      comment: 'DC-02 comment on wrong subnet',
      status: 'arp',
      invalid: true
    });
  });

  it('prefers valid entries from owning router over invalid entries from another router', () => {
    const routerA = parseArpComments([
      {
        address: '192.168.1.151',
        'mac-address': '94:DD:F8:9A:63:BF',
        comment: 'Out-of-subnet doc comment',
        disabled: 'true',
        invalid: 'true'
      }
    ]);
    const routerB = parseArpComments([
      {
        address: '192.168.1.151',
        'mac-address': '94:DD:F8:9A:63:BF',
        comment: 'Owning router real block',
        disabled: 'true',
        invalid: 'false'
      }
    ]);
    const merged = mergeMultiRouterNameEntries([routerA, routerB]);
    expect(merged.get('94:DD:F8:9A:63:BF')).toEqual({
      ip: '192.168.1.151',
      hostname: null,
      comment: 'Owning router real block',
      status: 'arp',
      disabled: true
    });
  });

  it('merges DHCP leases with ARP comments giving priority to DHCP comments', () => {
    const leases = parseDhcpLeases([
      {
        address: '192.168.0.10',
        'mac-address': 'AA:BB:CC:DD:EE:01',
        'host-name': 'pc-1',
        comment: 'DHCP Comment',
        status: 'bound'
      },
      {
        address: '192.168.0.11',
        'mac-address': 'AA:BB:CC:DD:EE:02',
        'host-name': 'pc-2',
        status: 'bound'
      }
    ]);
    const arp = parseArpComments([
      {
        address: '192.168.0.10',
        'mac-address': 'AA:BB:CC:DD:EE:01',
        comment: 'ARP Comment',
        disabled: 'true'
      },
      {
        address: '192.168.0.11',
        'mac-address': 'AA:BB:CC:DD:EE:02',
        comment: 'ARP Fill',
        disabled: 'true'
      },
      {
        address: '192.168.0.193',
        'mac-address': '58:DB:09:9E:4F:FE',
        comment: 'ADMIN | 0 | Caja | TURNOS | Totem'
      }
    ]);
    const merged = mergeRouterNameEntries(leases, arp);
    expect(merged.get('AA:BB:CC:DD:EE:01')?.comment).toBe('DHCP Comment');
    expect(merged.get('AA:BB:CC:DD:EE:01')?.disabled).toBe(true);
    expect(merged.get('AA:BB:CC:DD:EE:02')?.comment).toBe('ARP Fill');
    expect(merged.get('AA:BB:CC:DD:EE:02')?.hostname).toBe('pc-2');
    expect(merged.get('AA:BB:CC:DD:EE:02')?.disabled).toBe(true);
    expect(merged.get('58:DB:09:9E:4F:FE')?.comment).toBe('ADMIN | 0 | Caja | TURNOS | Totem');
    expect(merged.get('58:DB:09:9E:4F:FE')?.disabled).toBeUndefined();
  });

  it('propagates arp_disabled and falls back to lease.ip when host is only seen in FDB', () => {
    const mac = '94:DD:F8:9A:63:BF';
    const router = makeRouter('AA:BB:CC:DD:EE:99', '192.168.0.99');
    const sw = makeSwitch(mac, 'CEVT-001317');
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-arp-disabled-unit-test-1234',
      LAN_CIDR: '192.168.0.0/24,192.168.1.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map(),
      dhcpLeases: parseArpComments([
        {
          address: '192.168.1.151',
          'mac-address': mac,
          comment: 'ADMIN | 0 | Cajeros | Brother HL-L6415DW | CEVT-001317',
          disabled: 'true'
        }
      ]),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });
    const printer = res.payload.nodes.find((n) => n.id === `dev:${mac}`);
    expect(printer?.name).toBe('ADMIN | 0 | Cajeros | Brother HL-L6415DW | CEVT-001317');
    expect(printer?.ip).toBe('192.168.1.151');
    expect(printer?.arp_disabled).toBe(true);
  });

  it('applies name priority: custom > lease.comment > device hostname > lease.hostname > switch port label > ip', () => {
    const mac = '58:DB:09:9E:4F:FE';
    const ip = '192.168.0.193';
    const router = makeRouter(mac, ip);
    const sw = makeSwitch(mac, 'SWITCH-TAG');
    const devices = new Map<string, ManagedDevice>([
      [router.id, router],
      [sw.id, sw]
    ]);
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-arp-names-unit-test-123456',
      LAN_CIDR: '192.168.0.0/24,192.168.1.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const baseInput = {
      settings,
      devices,
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map([[ip, { sys_descr: 'Linux dev-host-linux 6.1 x86_64' }]]),
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    };

    // 1. Router ARP comment beats switch tag and device Linux hostname
    const withRouter = buildTopologyPayload({
      ...baseInput,
      dhcpLeases: parseArpComments([
        {
          address: ip,
          'mac-address': mac,
          comment: 'ADMIN | 0 | Caja | TURNOS | Totem'
        }
      ])
    });
    expect(withRouter.payload.nodes.find((n) => n.id === `dev:${mac}`)?.name).toBe(
      'ADMIN | 0 | Caja | TURNOS | Totem'
    );

    // 2. Without router entry, device Linux hostname beats switch port label
    const withSwitch = buildTopologyPayload(baseInput);
    expect(withSwitch.payload.nodes.find((n) => n.id === `dev:${mac}`)?.name).toBe(
      'dev-host-linux'
    );

    // 3. Without router or switch port label, device Linux hostname wins over IP
    const swNoLabel = makeSwitch(mac, '');
    swNoLabel.metrics = {
      ports: [
        {
          if_index: 15,
          port: 'ether15',
          label: '',
          display: 'Ether 15',
          status: 'up',
          speed_mbps: 1000,
          in_octets: 0,
          out_octets: 0
        }
      ]
    };
    const withDevice = buildTopologyPayload({
      ...baseInput,
      devices: new Map([
        [router.id, router],
        [swNoLabel.id, swNoLabel]
      ])
    });
    expect(withDevice.payload.nodes.find((n) => n.id === `dev:${mac}`)?.name).toBe(
      'dev-host-linux'
    );
  });

  it('applies router-first naming to router, switch, ap, and wifi_client nodes', () => {
    const router = makeRouter('AA:BB:CC:DD:EE:99', '192.168.0.99');
    const sw = makeSwitch('AA:BB:CC:DD:EE:88', 'TAG');
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-all-node-types-unit-test-123',
      LAN_CIDR: '192.168.0.0/24,192.168.1.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            name: 'AP-RAW',
            model: 'Archer BE400',
            ip: '192.168.0.50',
            mac: '11:22:33:44:55:66',
            cpu_pct: null,
            mem_used_pct: null
          }
        ],
        clients: [
          {
            hostname: 'WIFI-RAW',
            ip: '192.168.0.51',
            mac: '11:22:33:44:55:77',
            ap_mac: '11:22:33:44:55:66',
            band: '5G',
            rssi: -60
          }
        ],
        stale: false
      },
      hostSnmpStats: new Map(),
      dhcpLeases: parseArpComments([
        {
          address: '192.168.0.1',
          'mac-address': 'D0:EA:11:36:68:73',
          comment: 'RTR-FROM-ROUTER'
        },
        {
          address: '192.168.1.196',
          'mac-address': '00:11:22:33:44:55',
          comment: 'SW-FROM-ROUTER',
          disabled: 'true',
          invalid: 'false'
        },
        {
          address: '192.168.0.50',
          'mac-address': '11:22:33:44:55:66',
          comment: 'AP-FROM-ROUTER'
        },
        {
          address: '192.168.0.51',
          'mac-address': '11:22:33:44:55:77',
          comment: 'CLIENT-FROM-ROUTER'
        }
      ]),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });
    expect(res.payload.nodes.find((n) => n.id === 'router')?.name).toBe('RTR-FROM-ROUTER');
    const swNode = res.payload.nodes.find((n) => n.id === sw.id);
    expect(swNode?.name).toBe('SW-FROM-ROUTER');
    expect(swNode?.arp_disabled).toBe(true);
    expect(res.payload.nodes.find((n) => n.type === 'ap')?.name).toBe('AP-FROM-ROUTER');
    expect(res.payload.nodes.find((n) => n.type === 'wifi_client')?.name).toBe(
      'CLIENT-FROM-ROUTER'
    );
  });
});
