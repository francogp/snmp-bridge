import { describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings, type Settings } from '../src/server/config.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import type { MeshAp, MeshClient } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

interface MockTplinkClient {
  authorize: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  getFirmware: ReturnType<typeof vi.fn>;
  getMeshNodes: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
}

const mockClientsByHost = new Map<string, () => MockTplinkClient>();

vi.mock('../src/server/tplinkProvider.ts', () => ({
  createTplinkHttpClient: vi.fn(async (hostUrl: string) => {
    const factory = mockClientsByHost.get(hostUrl);
    if (!factory) {
      throw new Error(`Unexpected hostUrl: ${hostUrl}`);
    }
    return factory();
  })
}));

import { TplinkClient } from '../src/server/tplinkClient.ts';

function buildMultiHostSettings(rawTplinkHost?: string): Settings {
  return loadSettings({
    ...TEST_AUTH_ENV,
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    BRIDGE_DB_PATH: ':memory:',
    LAN_CIDRS: '192.168.0.0/24,181.98.22.144/28',
    ROUTER_ENABLED: 'true',
    ROUTER_HOST: '192.168.0.1',
    ROUTER_SNMP_USER: 'mon',
    ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
    ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
    SWITCH_ENABLED: 'false',
    NVR_ENABLED: 'false',
    TPLINK_ENABLED: 'true',
    TPLINK_HOST: rawTplinkHost ?? 'https://181.98.22.153:8443,http://192.168.0.239',
    TPLINK_PASSWORD: 'test-tplink-password',
    OUI_LOOKUP_ENABLED: 'false'
  });
}

function makeWorkingMockClient(opts: {
  model: string;
  mac: string;
  lanIp: string;
  clientMac: string;
  clientIp: string;
  extraClients?: ReadonlyArray<{
    readonly macaddr: string;
    readonly ipaddr: string;
    readonly hostname: string;
    readonly conn_type: string;
    readonly signal: number;
  }>;
}): MockTplinkClient {
  return {
    authorize: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => ({
      cpu_usage: 0.18,
      mem_usage: 0.47,
      access_devices_wireless_host: [
        {
          macaddr: opts.clientMac,
          ipaddr: opts.clientIp,
          hostname: `host-${opts.clientMac.slice(-2)}`,
          conn_type: '5G',
          signal: -55
        },
        ...(opts.extraClients ?? [])
      ]
    })),
    getFirmware: vi.fn(async () => ({
      model: opts.model,
      firmware_version: '1.1.3',
      hardware_version: '1.0'
    })),
    getMeshNodes: vi.fn(async () => [
      {
        mac: opts.mac,
        ip: opts.lanIp,
        name: opts.model,
        role: 'main_router'
      }
    ]),
    logout: vi.fn(async () => undefined)
  };
}

describe('multi-host TPLINK_HOST support', () => {
  it('normalizes comma-separated TPLINK_HOST into tplinkHosts', () => {
    const settings = buildMultiHostSettings(
      ' https://181.98.22.153:8443/ , http://192.168.0.239/// , https://181.98.22.153:8443 '
    );
    expect(settings.tplinkHosts).toEqual(['https://181.98.22.153:8443', 'http://192.168.0.239']);

    expect(() => buildMultiHostSettings(' , , ')).toThrow(
      'TPLINK_ENABLED=true requires TPLINK_HOST, TPLINK_PASSWORD'
    );
  });

  it('polls multiple controllers concurrently, deduplicates shared MACs, isolates partial failures (with/without cache), and handles total failure + shutdown', async () => {
    mockClientsByHost.clear();
    const h1 = 'https://181.98.22.153:8443';
    const h2 = 'http://192.168.0.239';
    let failH2 = false;
    let failH1 = false;

    const c1 = makeWorkingMockClient({
      model: 'Archer AX50',
      mac: '40:3F:8C:A1:0B:94',
      lanIp: '192.168.0.1',
      clientMac: 'AA:BB:CC:00:00:11',
      clientIp: '192.168.0.111',
      extraClients: [
        {
          macaddr: 'AA:BB:CC:00:00:99',
          ipaddr: '192.168.0.199',
          hostname: '',
          conn_type: '2.4G',
          signal: -70
        }
      ]
    });
    const c2 = makeWorkingMockClient({
      model: 'Archer AX23',
      mac: '40:ED:00:EB:DB:E9',
      lanIp: '192.168.0.239',
      clientMac: 'AA:BB:CC:00:00:22',
      clientIp: '192.168.0.122',
      extraClients: [
        {
          macaddr: 'AA:BB:CC:00:00:99',
          ipaddr: '192.168.0.199',
          hostname: 'roaming-phone',
          conn_type: '5G',
          signal: -48
        }
      ]
    });

    mockClientsByHost.set(h1, () => {
      if (failH1) throw new Error('h1 timeout');
      return c1;
    });
    mockClientsByHost.set(h2, () => {
      if (failH2) throw new Error('h2 unreachable');
      return c2;
    });

    const client = new TplinkClient(buildMultiHostSettings());

    // 1. All OK + cross-controller MAC deduplication (keeps strongest RSSI + richer hostname)
    const r1 = await client.poll();
    expect(r1.stale).toBe(false);
    expect(r1.error).toBeNull();
    expect(r1.last_ok_ts).toBeTypeOf('number');
    expect(r1.aps).toHaveLength(2);
    expect(r1.aps.find((a) => a.mac === '40:3F:8C:A1:0B:94')?.controller_ip).toBe('181.98.22.153');
    expect(r1.aps.find((a) => a.mac === '40:ED:00:EB:DB:E9')?.controller_ip).toBe('192.168.0.239');
    expect(r1.clients).toHaveLength(3);
    const mergedClient = r1.clients.find((c) => c.mac === 'AA:BB:CC:00:00:99');
    expect(mergedClient?.hostname).toBe('roaming-phone');
    expect(mergedClient?.rssi).toBe(-48);

    // 2. Partial failure WITH cache: h2 fails, cached snapshot for h2 preserved, stale=false
    failH2 = true;
    const r2 = await client.poll();
    expect(r2.stale).toBe(false);
    expect(r2.error).toContain('http://192.168.0.239: h2 unreachable');
    expect(r2.aps).toHaveLength(2);
    expect(r2.clients).toHaveLength(3);

    // 3. Partial failure WITHOUT cache on a cold TplinkClient: only healthy controller returned, stale=false
    const partialColdClient = new TplinkClient(buildMultiHostSettings());
    const rPartialCold = await partialColdClient.poll();
    expect(rPartialCold.stale).toBe(false);
    expect(rPartialCold.error).toBe('http://192.168.0.239: h2 unreachable');
    expect(rPartialCold.aps).toHaveLength(1);
    expect(rPartialCold.aps[0]?.controller_ip).toBe('181.98.22.153');
    expect(rPartialCold.clients).toHaveLength(2);
    expect(rPartialCold.last_ok_ts).toBeTypeOf('number');

    // 4. Total failure WITH prior cache: returns cached entries with stale=true
    failH1 = true;
    const r3 = await client.poll();
    expect(r3.stale).toBe(true);
    expect(r3.error).toContain('https://181.98.22.153:8443: h1 timeout');
    expect(r3.error).toContain('http://192.168.0.239: h2 unreachable');
    expect(r3.aps).toHaveLength(2);
    expect(r3.last_ok_ts).toBe(r2.last_ok_ts);

    // 5. Total failure WITHOUT cache on a fresh TplinkClient
    const coldClient = new TplinkClient(buildMultiHostSettings());
    const rCold = await coldClient.poll();
    expect(rCold).toEqual({
      aps: [],
      clients: [],
      stale: true,
      error: 'https://181.98.22.153:8443: h1 timeout; http://192.168.0.239: h2 unreachable',
      last_ok_ts: null
    });

    // 6. shutdown() logs out active clients concurrently
    failH1 = false;
    failH2 = false;
    let releaseAuth!: () => void;
    let notifyAuthEntered!: () => void;
    const authEntered = new Promise<void>((res) => {
      notifyAuthEntered = res;
    });
    const slowClient = makeWorkingMockClient({
      model: 'Archer AX23',
      mac: '40:ED:00:EB:DB:E9',
      lanIp: '192.168.0.239',
      clientMac: 'AA:BB:CC:00:00:22',
      clientIp: '192.168.0.122'
    });
    slowClient.authorize = vi.fn(() => {
      notifyAuthEntered();
      return new Promise<void>((res) => {
        releaseAuth = res;
      });
    });
    mockClientsByHost.set(h2, () => slowClient);

    const pendingPoll = client.poll();
    await authEntered;
    await client.shutdown();
    expect(slowClient.logout).toHaveBeenCalledTimes(1);
    releaseAuth();
    await pendingPoll;
  });

  it('resolves per-controller WAN MAC via controller_ip and isolates only NAT main_router APs', () => {
    const settings = buildMultiHostSettings();
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['D0:EA:11:36:64:9E']),
      metrics: {
        interfaces: [
          {
            if_index: 2,
            name: 'ether2-ax50',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            name: 'ether4-ax23',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [
          { if_index: 2, ip: '181.98.22.153', mac: '40:3F:8C:A1:0B:95' },
          { if_index: 4, ip: '192.168.0.239', mac: '40:ED:00:EB:DB:E9' },
          { if_index: 4, ip: '192.168.0.150', mac: '10:FF:E0:E3:69:01' }
        ],
        fdb: [
          { mac: '40:3F:8C:A1:0B:95', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '40:ED:00:EB:DB:E9', bridge_port: 4, if_index: 4, status: 3 },
          { mac: '10:FF:E0:E3:69:01', bridge_port: 4, if_index: 4, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };

    const aps: MeshAp[] = [
      {
        mac: '40:3F:8C:A1:0B:94',
        ip: '192.168.0.1',
        controller_ip: '181.98.22.153',
        name: 'Archer AX50',
        model: 'Archer AX50',
        role: 'main_router',
        cpu_pct: 20,
        mem_used_pct: 40
      },
      {
        mac: '40:ED:00:EB:DB:E9',
        ip: '192.168.0.239',
        controller_ip: '192.168.0.239',
        name: 'Archer AX23',
        model: 'Archer AX23',
        role: 'main_router',
        cpu_pct: 18,
        mem_used_pct: 47
      }
    ];
    const clients: MeshClient[] = [
      {
        mac: 'AA:BB:CC:11:22:33',
        ip: '192.168.0.150',
        hostname: 'nat-clash-phone',
        band: '5G',
        rssi: -55,
        ap_mac: '40:3F:8C:A1:0B:94'
      },
      {
        mac: 'AA:BB:CC:44:55:66',
        ip: '192.168.0.160',
        hostname: 'ax23-direct-client',
        band: '5G',
        rssi: -50,
        ap_mac: '40:ED:00:EB:DB:E9'
      }
    ];

    const { payload } = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, ''),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps, clients, stale: false },
      dhcpLeases: new Map(),
      nodeIdentities: new Map(),
      hostSnmpStats: new Map(),
      winHostData: new Map([
        ['192.168.0.150', { cpu_pct: 33, mem_used_pct: 66, uptime_sec: 500, sys_descr: 'Win11' }]
      ]),
      printerData: new Map(),
      nowTs: 1000
    });

    const natClientNode = payload.nodes.find((n) => n.mac === 'AA:BB:CC:11:22:33');
    expect(natClientNode?.cpu_pct).toBeUndefined();

    const ax50Link = payload.links.find((l) => l.target === 'ap:40:3F:8C:A1:0B:94');
    expect(ax50Link?.label).toBe('ether2-ax50');

    const ax23Link = payload.links.find((l) => l.target === 'ap:40:ED:00:EB:DB:E9');
    expect(ax23Link?.label).toBe('ether4-ax23');
  });

  it('prevents APs from jumping to router trunk ports (FDB or ARP) and preserves active lastKnownLinks switch', () => {
    const settings = buildMultiHostSettings();
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['D0:EA:11:36:64:9E']),
      metrics: {
        interfaces: [
          {
            if_index: 2,
            name: 'SFP-2-LAN',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            name: 'ether4-direct-ap',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [
          { if_index: 2, ip: '192.168.0.239', mac: '40:ED:00:EB:DB:E9' },
          { if_index: 4, ip: '192.168.0.240', mac: '40:ED:00:EB:DB:F0' }
        ],
        fdb: [
          { mac: 'AA:BB:CC:DD:EE:01', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '40:ED:00:EB:DB:E9', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '40:ED:00:EB:DB:F0', bridge_port: 4, if_index: 4, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const accessSwitch: ManagedDevice = {
      id: 'switch:192.168.1.168',
      ip: '192.168.1.168',
      name: 'USUARIOS-001191',
      role: 'switch',
      version: '2c',
      sys_descr: 'CSS610',
      macs: new Set(['AA:BB:CC:DD:EE:01']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'SFP1',
            label: 'SFP1',
            display: 'SFP1',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            port: 'Port4',
            label: 'Port4',
            display: 'Port4 (WIFI-001032)',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [],
        // AP MAC temporarily aged out of switch FDB
        fdb: [{ mac: 'D0:EA:11:36:64:9E', bridge_port: 1, if_index: 1, status: 3 }]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const aps: MeshAp[] = [
      {
        mac: '40:ED:00:EB:DB:E9',
        ip: '192.168.0.239',
        controller_ip: '192.168.0.239',
        name: 'Archer AX23',
        model: 'Archer AX23',
        role: 'main_router',
        cpu_pct: 3,
        mem_used_pct: 48
      },
      {
        mac: '40:ED:00:EB:DB:F0',
        ip: '192.168.0.240',
        controller_ip: '192.168.0.240',
        name: 'Direct AP',
        model: 'Archer AX23',
        role: 'main_router',
        cpu_pct: 3,
        mem_used_pct: 48
      }
    ];
    const lastKnownLinks = new Map([
      [
        'ap:40:ED:00:EB:DB:E9',
        {
          source: 'switch:192.168.1.168',
          target: 'ap:40:ED:00:EB:DB:E9',
          label: 'Port4 (WIFI-001032)',
          status: 'up' as const
        }
      ]
    ]);

    const devices = new Map<string, ManagedDevice>([
      [router.id, router],
      [accessSwitch.id, accessSwitch]
    ]);

    const { payload } = buildTopologyPayload({
      settings,
      devices,
      lldpById: new Map(),
      lastParents: new Map(),
      lastKnownLinks,
      oui: new OuiResolver(null, ''),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps, clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeIdentities: new Map(),
      hostSnmpStats: new Map(),
      winHostData: new Map(),
      printerData: new Map(),
      nowTs: 1000
    });

    const ax23Link = payload.links.find((l) => l.target === 'ap:40:ED:00:EB:DB:E9');
    expect(ax23Link?.source).toBe('switch:192.168.1.168');
    expect(ax23Link?.label).toBe('Port4 (WIFI-001032)');

    const directApLink = payload.links.find((l) => l.target === 'ap:40:ED:00:EB:DB:F0');
    expect(directApLink?.source).toBe('router');
    expect(directApLink?.label).toBe('ether4-direct-ap');

    // Also test ARP-only trunk fallback (absent from router.topo.fdb) + LAN-Bridge exclusion
    const arpOnlyRouter: ManagedDevice = {
      ...router,
      metrics: {
        interfaces: [
          ...(router.metrics?.interfaces ?? []),
          {
            if_index: 9,
            name: 'LAN-Bridge',
            status: 'up',
            speed_mbps: 0,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [
          { if_index: 9, ip: '192.168.0.239', mac: '40:ED:00:EB:DB:E9' },
          ...(router.topo?.arp ?? [])
        ],
        fdb: [{ mac: 'AA:BB:CC:DD:EE:01', bridge_port: 2, if_index: 2, status: 3 }]
      }
    };
    const { payload: arpPayload } = buildTopologyPayload({
      settings,
      devices: new Map<string, ManagedDevice>([
        [arpOnlyRouter.id, arpOnlyRouter],
        [accessSwitch.id, accessSwitch]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      lastKnownLinks,
      oui: new OuiResolver(null, ''),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [aps[0]!], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeIdentities: new Map(),
      hostSnmpStats: new Map(),
      winHostData: new Map(),
      printerData: new Map(),
      nowTs: 1001
    });
    const ax23ArpLink = arpPayload.links.find((l) => l.target === 'ap:40:ED:00:EB:DB:E9');
    expect(ax23ArpLink?.source).toBe('switch:192.168.1.168');
    expect(ax23ArpLink?.label).toBe('Port4 (WIFI-001032)');
  });
});
