import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { parseDhcpLeases } from '../src/server/dhcpClient.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
import { mergeRouterNameEntries, parseArpComments } from '../src/server/routerArpComments.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';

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
  it('parses active static ARP comments and skips disabled, invalid, or uncommented rows', () => {
    const arp = parseArpComments([
      {
        address: '192.168.0.193',
        'mac-address': '58:DB:09:9E:4F:FE',
        comment: 'ADMIN | 0 | Caja | TURNOS | Totem',
        disabled: 'false',
        invalid: 'false'
      },
      {
        address: '192.168.0.194',
        'mac-address': '58:DB:09:9E:4F:FF',
        comment: 'Disabled entry',
        disabled: 'true',
        invalid: 'false'
      },
      {
        address: '192.168.0.195',
        'mac-address': '58:DB:09:9E:4F:00',
        comment: 'Invalid entry',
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
    expect(arp.size).toBe(1);
    expect(arp.get('58:DB:09:9E:4F:FE')).toEqual({
      ip: '192.168.0.193',
      hostname: null,
      comment: 'ADMIN | 0 | Caja | TURNOS | Totem',
      status: 'arp'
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
        comment: 'ARP Comment'
      },
      {
        address: '192.168.0.11',
        'mac-address': 'AA:BB:CC:DD:EE:02',
        comment: 'ARP Fill'
      },
      {
        address: '192.168.0.193',
        'mac-address': '58:DB:09:9E:4F:FE',
        comment: 'ADMIN | 0 | Caja | TURNOS | Totem'
      }
    ]);
    const merged = mergeRouterNameEntries(leases, arp);
    expect(merged.get('AA:BB:CC:DD:EE:01')?.comment).toBe('DHCP Comment');
    expect(merged.get('AA:BB:CC:DD:EE:02')?.comment).toBe('ARP Fill');
    expect(merged.get('AA:BB:CC:DD:EE:02')?.hostname).toBe('pc-2');
    expect(merged.get('58:DB:09:9E:4F:FE')?.comment).toBe('ADMIN | 0 | Caja | TURNOS | Totem');
  });

  it('applies name priority: custom > router > switch port label > device hostname > ip', () => {
    const mac = '58:DB:09:9E:4F:FE';
    const ip = '192.168.0.193';
    const router = makeRouter(mac, ip);
    const sw = makeSwitch(mac, 'SWITCH-TAG');
    const devices = new Map<string, ManagedDevice>([
      [router.id, router],
      [sw.id, sw]
    ]);
    const settings = loadSettings({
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
      winHostData: new Map(),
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
    expect(withRouter.payload.nodes.find((n) => n.id === `host:${mac}`)?.name).toBe(
      'ADMIN | 0 | Caja | TURNOS | Totem'
    );

    // 2. Without router entry, switch port label beats device Linux hostname
    const withSwitch = buildTopologyPayload(baseInput);
    expect(withSwitch.payload.nodes.find((n) => n.id === `host:${mac}`)?.name).toBe('SWITCH-TAG');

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
    expect(withDevice.payload.nodes.find((n) => n.id === `host:${mac}`)?.name).toBe(
      'dev-host-linux'
    );
  });
});
