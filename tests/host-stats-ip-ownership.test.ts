import { describe, expect, it } from 'vite-plus/test';

import { loadSettings, type Settings } from '../src/server/config.ts';
import type { DbNodeIdentity } from '../src/server/db.ts';
import type { DhcpLeaseEntry } from '../src/server/dhcpClient.ts';
import type { PrinterDataEntry } from '../src/server/pollerPrinterCollector.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import type { MeshAp, MeshClient } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeSettings(overrides: Record<string, string> = {}): Settings {
  return loadSettings({
    ...TEST_AUTH_ENV,
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    BRIDGE_DB_PATH: ':memory:',
    LAN_CIDRS: '192.168.0.0/24,192.168.88.0/24',
    ROUTER_ENABLED: 'true',
    ROUTER_HOST: '192.168.0.1',
    ROUTER_SNMP_USER: 'mon',
    ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
    ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
    SWITCH_ENABLED: 'false',
    NVR_ENABLED: 'false',
    TPLINK_ENABLED: 'false',
    TPLINK_PASSWORD: 'test-tplink-pass',
    OUI_LOOKUP_ENABLED: 'false',
    ...overrides
  });
}

function makeRouter(
  id: string,
  ip: string,
  mac: string,
  arp: Array<{ if_index: number; ip: string; mac: string }> = [],
  fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }> = [],
  altIps?: string[]
): ManagedDevice {
  return {
    id,
    ip,
    ...(altIps ? { alt_ips: altIps } : {}),
    name: id,
    role: 'router',
    version: '3',
    sys_descr: 'RouterOS',
    macs: new Set([mac]),
    metrics: {
      interfaces: [
        {
          if_index: 2,
          name: 'bridge-lan',
          status: 'up',
          speed_mbps: 1000,
          in_octets: 0,
          out_octets: 0
        }
      ]
    },
    topo: { arp, fdb },
    last_ok_ts: 1000,
    miss_count: 0
  };
}

function makeAp(mac: string, ip: string, role = 'ap', parentMac?: string): MeshAp {
  return {
    mac,
    ip,
    name: `AP-${mac}`,
    model: 'Archer',
    role,
    ...(parentMac ? { parent_mac: parentMac } : {}),
    cpu_pct: null,
    mem_used_pct: null
  };
}

function makeWifiClient(mac: string, ip: string, apMac: string): MeshClient {
  return {
    mac,
    ip,
    hostname: `Client-${mac}`,
    ap_mac: apMac,
    band: '2.4G',
    rssi: -60,
    is_wired: false
  };
}

function runPayload(opts: {
  settings?: Settings;
  devices?: Map<string, ManagedDevice>;
  aps?: MeshAp[];
  clients?: MeshClient[];
  dhcpLeases?: Map<string, DhcpLeaseEntry>;
  nodeIdentities?: Map<string, DbNodeIdentity>;
  hostSnmpStats?: Map<string, Record<string, unknown>>;
  winHostData?: Map<string, Record<string, unknown>>;
  printerData?: Map<string, PrinterDataEntry>;
}) {
  return buildTopologyPayload({
    settings: opts.settings ?? makeSettings(),
    devices: opts.devices ?? new Map(),
    lldpById: new Map(),
    lastParents: new Map(),
    oui: new OuiResolver(null, ''),
    nvrData: null,
    nvrLastErr: null,
    wifiData: { aps: opts.aps ?? [], clients: opts.clients ?? [], stale: false },
    dhcpLeases: opts.dhcpLeases ?? new Map(),
    nodeIdentities: opts.nodeIdentities ?? new Map(),
    hostSnmpStats: opts.hostSnmpStats ?? new Map(),
    winHostData: opts.winHostData ?? new Map(),
    printerData: opts.printerData ?? new Map(),
    nowTs: 2000
  }).payload;
}

describe('host stats IP ownership and NAT isolation matrix (14 cases)', () => {
  const SERVER_MAC = '00:E0:4C:4B:73:1C';
  const POCO_5G_MAC = '08:B3:39:19:27:89';
  const POCO_2G_MAC = '08:B3:39:9C:27:89';
  const NAT_AP_MAC = '40:3F:8C:A1:08:94';
  const SAT_AP_MAC = '40:3F:8C:A1:08:99';
  const BRIDGE_AP_MAC = '11:22:33:44:55:66';

  it('Case 1: blocks stats on NAT-isolated Archer AX50 client colliding with LAN server CEVT-001301', () => {
    const router = makeRouter('router', '192.168.0.1', 'D0:EA:11:36:64:9E', [
      { if_index: 2, ip: '192.168.0.232', mac: SERVER_MAC }
    ]);
    const payload = runPayload({
      settings: makeSettings({ TPLINK_ENABLED: 'true', TPLINK_HOST: 'http://181.98.22.153' }),
      devices: new Map([[router.id, router]]),
      aps: [makeAp(NAT_AP_MAC, '192.168.0.1', 'main_router')],
      clients: [makeWifiClient(POCO_2G_MAC, '192.168.0.232', NAT_AP_MAC)],
      hostSnmpStats: new Map([
        ['192.168.0.232', { cpu_pct: 6, mem_used_pct: 42, sys_descr: 'Linux monitoreo-1301' }]
      ])
    });

    const poco = payload.nodes.find((n) => n.mac === POCO_2G_MAC);
    expect(poco?.type).toBe('wifi_client');
    expect(poco?.cpu_pct).toBeUndefined();
    expect(poco?.sys_descr).toBeUndefined();
    expect(poco?.source).toBeUndefined();

    const server = payload.nodes.find((n) => n.mac === SERVER_MAC);
    expect(server?.cpu_pct).toBe(6);
    expect(server?.sys_descr).toBe('Linux monitoreo-1301');
  });

  it('Case 2: blocks stats on NAT-isolated main_router client even when LAN ARP is empty', () => {
    const payload = runPayload({
      settings: makeSettings({ TPLINK_ENABLED: 'true', TPLINK_HOST: 'http://181.98.22.153' }),
      aps: [makeAp(NAT_AP_MAC, '192.168.0.1', 'main_router')],
      clients: [makeWifiClient(POCO_2G_MAC, '192.168.0.232', NAT_AP_MAC)],
      hostSnmpStats: new Map([['192.168.0.232', { cpu_pct: 12, sys_descr: 'Linux cached' }]])
    });

    const poco = payload.nodes.find((n) => n.mac === POCO_2G_MAC);
    expect(poco?.cpu_pct).toBeUndefined();
    expect(poco?.sys_descr).toBeUndefined();
  });

  it('Case 3: propagates NAT isolation to Mesh satellite APs via parent_mac (and is cycle-safe)', () => {
    const payload = runPayload({
      settings: makeSettings({ TPLINK_ENABLED: 'true', TPLINK_HOST: 'http://181.98.22.153' }),
      aps: [
        makeAp(NAT_AP_MAC, '192.168.0.1', 'main_router'),
        makeAp(SAT_AP_MAC, '192.168.0.2', 'satellite', NAT_AP_MAC),
        // Cycle test: two unrelated APs referencing each other must not loop
        makeAp('AA:AA:AA:00:00:01', '192.168.88.10', 'ap', 'AA:AA:AA:00:00:02'),
        makeAp('AA:AA:AA:00:00:02', '192.168.88.11', 'ap', 'AA:AA:AA:00:00:01')
      ],
      clients: [makeWifiClient(POCO_2G_MAC, '192.168.0.232', SAT_AP_MAC)],
      winHostData: new Map([['192.168.0.232', { cpu_pct: 33, sys_descr: 'Windows Server' }]])
    });

    const poco = payload.nodes.find((n) => n.mac === POCO_2G_MAC);
    expect(poco?.cpu_pct).toBeUndefined();
    expect(poco?.sys_descr).toBeUndefined();
  });

  it('Case 4: blocks stats on non-main_router AP when LAN ARP maps that IP to another node', () => {
    const router = makeRouter('router', '192.168.0.1', 'D0:EA:11:36:64:9E', [
      { if_index: 2, ip: '192.168.0.232', mac: SERVER_MAC }
    ]);
    const payload = runPayload({
      devices: new Map([[router.id, router]]),
      aps: [makeAp(BRIDGE_AP_MAC, '192.168.0.5', 'ap')],
      clients: [makeWifiClient(POCO_2G_MAC, '192.168.0.232', BRIDGE_AP_MAC)],
      hostSnmpStats: new Map([['192.168.0.232', { cpu_pct: 25, sys_descr: 'Linux server' }]])
    });

    const poco = payload.nodes.find((n) => n.mac === POCO_2G_MAC);
    expect(poco?.cpu_pct).toBeUndefined();
    expect(poco?.sys_descr).toBeUndefined();
  });

  it('Case 5: blocks stats when LAN ARP is empty but active DHCP lease belongs to another node', () => {
    const payload = runPayload({
      aps: [makeAp(BRIDGE_AP_MAC, '192.168.0.5', 'ap')],
      clients: [makeWifiClient(POCO_2G_MAC, '192.168.0.232', BRIDGE_AP_MAC)],
      dhcpLeases: new Map([
        [
          SERVER_MAC,
          {
            ip: '192.168.0.232',
            hostname: 'srv',
            comment: null,
            status: 'bound',
            disabled: false,
            invalid: false
          }
        ]
      ]),
      hostSnmpStats: new Map([['192.168.0.232', { cpu_pct: 40 }]])
    });

    const poco = payload.nodes.find((n) => n.mac === POCO_2G_MAC);
    expect(poco?.cpu_pct).toBeUndefined();
  });

  it('Case 6: blocks stats when client IP matches a managed device IP or alt_ips', () => {
    const router = makeRouter(
      'router',
      '192.168.0.1',
      'D0:EA:11:36:64:9E',
      [],
      [],
      ['192.168.50.1']
    );
    const payload = runPayload({
      devices: new Map([[router.id, router]]),
      aps: [makeAp(BRIDGE_AP_MAC, '192.168.0.5', 'ap')],
      clients: [
        makeWifiClient('08:B3:39:00:00:01', '192.168.0.1', BRIDGE_AP_MAC),
        makeWifiClient('08:B3:39:00:00:02', '192.168.50.1', BRIDGE_AP_MAC)
      ],
      hostSnmpStats: new Map([
        ['192.168.0.1', { cpu_pct: 55 }],
        ['192.168.50.1', { cpu_pct: 66 }]
      ])
    });

    expect(payload.nodes.find((n) => n.mac === '08:B3:39:00:00:01')?.cpu_pct).toBeUndefined();
    expect(payload.nodes.find((n) => n.mac === '08:B3:39:00:00:02')?.cpu_pct).toBeUndefined();
  });

  it('Case 7: attaches stats for a Bridge AP client when LAN ARP confirms the same MAC', () => {
    const clientMac = '2C:9C:58:22:D0:7D';
    const router = makeRouter('router', '192.168.88.1', 'D0:EA:11:36:64:9E', [
      { if_index: 2, ip: '192.168.88.252', mac: clientMac }
    ]);
    const payload = runPayload({
      devices: new Map([[router.id, router]]),
      aps: [makeAp(BRIDGE_AP_MAC, '192.168.88.20', 'ap')],
      clients: [makeWifiClient(clientMac, '192.168.88.252', BRIDGE_AP_MAC)],
      winHostData: new Map([['192.168.88.252', { cpu_pct: 14.5, sys_descr: 'Windows 11' }]])
    });

    const laptop = payload.nodes.find((n) => n.mac === clientMac);
    expect(laptop?.source).toBe('wifi+win_exporter');
    expect(laptop?.cpu_pct).toBe(14.5);
  });

  it('Case 8: attaches stats for a Bridge AP client when LAN ARP and DHCP are empty', () => {
    const clientMac = '2C:9C:58:22:D0:7D';
    const payload = runPayload({
      aps: [makeAp(BRIDGE_AP_MAC, '192.168.88.20', 'ap')],
      clients: [makeWifiClient(clientMac, '192.168.88.252', BRIDGE_AP_MAC)],
      winHostData: new Map([['192.168.88.252', { cpu_pct: 18 }]])
    });

    const laptop = payload.nodes.find((n) => n.mac === clientMac);
    expect(laptop?.source).toBe('wifi+win_exporter');
    expect(laptop?.cpu_pct).toBe(18);
  });

  it('Case 9: attaches stats when TP-Link main_router IS the primary LAN router (tplinkCtrlIp === ap.ip)', () => {
    const clientMac = '2C:9C:58:22:D0:7D';
    const payload = runPayload({
      settings: makeSettings({ TPLINK_ENABLED: 'true', TPLINK_HOST: 'http://192.168.0.1' }),
      aps: [makeAp(NAT_AP_MAC, '192.168.0.1', 'main_router')],
      clients: [makeWifiClient(clientMac, '192.168.0.50', NAT_AP_MAC)],
      winHostData: new Map([['192.168.0.50', { cpu_pct: 21 }]])
    });

    const laptop = payload.nodes.find((n) => n.mac === clientMac);
    expect(laptop?.source).toBe('wifi+win_exporter');
    expect(laptop?.cpu_pct).toBe(21);
  });

  it('Case 10: attaches stats on Bridge AP when MLO/linked MAC matches ARP owner via nodeIdentities', () => {
    const primaryMac = '2C:9C:58:22:D0:7D';
    const secondaryMac = '2C:9C:58:99:D0:7D';
    const router = makeRouter('router', '192.168.88.1', 'D0:EA:11:36:64:9E', [
      { if_index: 2, ip: '192.168.88.252', mac: primaryMac }
    ]);
    const payload = runPayload({
      devices: new Map([[router.id, router]]),
      aps: [makeAp(BRIDGE_AP_MAC, '192.168.88.20', 'ap')],
      clients: [makeWifiClient(secondaryMac, '192.168.88.252', BRIDGE_AP_MAC)],
      nodeIdentities: new Map([
        [
          `mac:${primaryMac}`,
          {
            id_type: 'mac',
            id_value: primaryMac,
            node_id: `dev:${primaryMac}`,
            source: 'manual',
            updated_at: 1
          }
        ],
        [
          `mac:${secondaryMac}`,
          {
            id_type: 'mac',
            id_value: secondaryMac,
            node_id: `dev:${primaryMac}`,
            source: 'manual',
            updated_at: 1
          }
        ]
      ]),
      winHostData: new Map([['192.168.88.252', { cpu_pct: 19 }]])
    });

    const node = payload.nodes.find((n) => n.id === `dev:${primaryMac}`);
    expect(node?.source).toContain('win_exporter');
    expect(node?.cpu_pct).toBe(19);
  });

  it('Case 11: prevents manually linked secondary MAC behind NAT from polluting primary node via mergeFallbackMetrics', () => {
    const router = makeRouter('router', '192.168.0.1', 'D0:EA:11:36:64:9E', [
      { if_index: 2, ip: '192.168.0.232', mac: SERVER_MAC }
    ]);
    const payload = runPayload({
      settings: makeSettings({ TPLINK_ENABLED: 'true', TPLINK_HOST: 'http://181.98.22.153' }),
      devices: new Map([[router.id, router]]),
      aps: [makeAp(NAT_AP_MAC, '192.168.0.1', 'main_router')],
      clients: [
        makeWifiClient(POCO_5G_MAC, '192.168.0.127', NAT_AP_MAC),
        makeWifiClient(POCO_2G_MAC, '192.168.0.232', NAT_AP_MAC)
      ],
      nodeIdentities: new Map([
        [
          `mac:${POCO_5G_MAC}`,
          {
            id_type: 'mac',
            id_value: POCO_5G_MAC,
            node_id: `dev:${POCO_5G_MAC}`,
            source: 'manual',
            updated_at: 1
          }
        ],
        [
          `mac:${POCO_2G_MAC}`,
          {
            id_type: 'mac',
            id_value: POCO_2G_MAC,
            node_id: `dev:${POCO_5G_MAC}`,
            source: 'manual',
            updated_at: 1
          }
        ]
      ]),
      hostSnmpStats: new Map([
        ['192.168.0.232', { cpu_pct: 6, mem_used_pct: 42, sys_descr: 'Linux monitoreo-1301' }]
      ])
    });

    const poco = payload.nodes.find((n) => n.id === `dev:${POCO_5G_MAC}`);
    expect(poco).toBeDefined();
    expect(poco?.cpu_pct).toBeUndefined();
    expect(poco?.sys_descr).toBeUndefined();
  });

  it('Case 12: blocks wired/FDB host from stealing stats via stale DHCP lease when ARP assigns IP to another MAC', () => {
    const wiredMac = 'AA:BB:CC:00:00:10';
    const realOwnerMac = 'AA:BB:CC:00:00:20';
    const router = makeRouter(
      'router',
      '192.168.0.1',
      'D0:EA:11:36:64:9E',
      [{ if_index: 2, ip: '192.168.0.50', mac: realOwnerMac }],
      [{ mac: wiredMac, bridge_port: 2, if_index: 2, status: 3 }]
    );
    const payload = runPayload({
      devices: new Map([[router.id, router]]),
      dhcpLeases: new Map([
        [
          wiredMac,
          {
            ip: '192.168.0.50',
            hostname: 'old-pc',
            comment: null,
            status: 'bound',
            disabled: false,
            invalid: false
          }
        ]
      ]),
      winHostData: new Map([['192.168.0.50', { cpu_pct: 77, sys_descr: 'Windows RealOwner' }]])
    });

    const wired = payload.nodes.find((n) => n.mac === wiredMac);
    expect(wired?.cpu_pct).toBeUndefined();
    expect(wired?.sys_descr).toBeUndefined();
  });

  it('Case 13: preserves ESXi dual-NIC stats and hypervisor promotion when two MACs share one IP in ARP', () => {
    const hvMac1 = 'AC:16:2D:8A:F3:61';
    const hvMac2 = 'AC:16:2D:8A:F3:62';
    const vmMac = '00:50:56:86:A1:27';
    const router = makeRouter(
      'router',
      '192.168.0.1',
      'D0:EA:11:36:64:9E',
      [
        { if_index: 2, ip: '192.168.0.221', mac: hvMac1 },
        { if_index: 2, ip: '192.168.0.221', mac: hvMac2 }
      ],
      [
        { mac: hvMac1, bridge_port: 2, if_index: 2, status: 3 },
        { mac: vmMac, bridge_port: 2, if_index: 2, status: 3 }
      ]
    );
    const payload = runPayload({
      devices: new Map([[router.id, router]]),
      hostSnmpStats: new Map([
        ['192.168.0.221', { cpu_pct: 12, storage: [{ name: 'vmfs1', used_pct: 50 }] }]
      ])
    });

    const hv = payload.nodes.find((n) => n.mac === hvMac1);
    expect(hv?.is_hypervisor).toBe(true);
    expect(hv?.cpu_pct).toBe(12);
  });

  it('Case 14: blocks mac-less printer enrichment from attaching onto a NAT-isolated Wi-Fi client', () => {
    const printerEntry: PrinterDataEntry = {
      ip: '192.168.0.232',
      mac: null,
      serial: 'PRN-001',
      last_ok_ts: 2000,
      miss_count: 0,
      error: null,
      telemetry: {
        snmp_version: '2c',
        ip: '192.168.0.232',
        sys_descr: 'Brother NC-8400h',
        sys_object_id: null,
        sys_name: null,
        location: null,
        uptime_sec: 1000,
        model: 'Brother HL-L2350DW',
        serial_number: 'PRN-001',
        printer_name: null,
        hr_status: 'idle',
        error_flags: [],
        display_text: null,
        total_pages: 100,
        power_on_pages: null,
        supplies: [],
        input_trays: [],
        output_trays: [],
        covers: [],
        alerts: [],
        languages: [],
        net_rx_bytes: null,
        net_tx_bytes: null,
        polled_at: 2000,
        brother: null
      }
    };
    const payload = runPayload({
      settings: makeSettings({ TPLINK_ENABLED: 'true', TPLINK_HOST: 'http://181.98.22.153' }),
      aps: [makeAp(NAT_AP_MAC, '192.168.0.1', 'main_router')],
      clients: [makeWifiClient(POCO_2G_MAC, '192.168.0.232', NAT_AP_MAC)],
      printerData: new Map([['192.168.0.232', printerEntry]])
    });

    const poco = payload.nodes.find((n) => n.mac === POCO_2G_MAC);
    expect(poco?.printer).toBeUndefined();
    expect(poco?.model).toBeUndefined();
  });

  it('Case 15: retains SNMP stats via stats.macs when a multi-IP host secondary IP ages out of ARP (honeypot)', () => {
    const honeypotMac = 'E4:5F:01:3E:99:28';
    const router = makeRouter(
      'router',
      '192.168.0.1',
      'D0:EA:11:36:64:9E',
      // Only primary IP is in ARP; secondary 192.168.1.253 aged out
      [{ if_index: 2, ip: '192.168.0.253', mac: honeypotMac }],
      [{ mac: honeypotMac, bridge_port: 2, if_index: 2, status: 3 }]
    );
    const payload = runPayload({
      settings: makeSettings({ LAN_CIDRS: '192.168.0.0/24,192.168.1.0/24' }),
      devices: new Map([[router.id, router]]),
      hostSnmpStats: new Map([
        [
          '192.168.1.253',
          {
            sys_descr: 'Linux honeypot.cevt.ar 6.1',
            cpu_pct: 1,
            mem_used_pct: 5,
            macs: [honeypotMac]
          }
        ]
      ])
    });

    const honeypot = payload.nodes.find((n) => n.mac === honeypotMac);
    expect(honeypot?.ip).toBe('192.168.1.253');
    expect(honeypot?.all_ips).toContain('192.168.1.253');
    expect(honeypot?.all_ips).toContain('192.168.0.253');
    expect(honeypot?.cpu_pct).toBe(1);
    expect(honeypot?.mem_used_pct).toBe(5);
    expect(honeypot?.sys_descr).toBe('Linux honeypot.cevt.ar 6.1');
  });

  it('Case 16: blocks stats.macs fallback when the IP is owned by another canonical node in ARP', () => {
    const honeypotMac = 'E4:5F:01:3E:99:28';
    const otherMac = 'AA:BB:CC:DD:EE:01';
    const router = makeRouter(
      'router',
      '192.168.0.1',
      'D0:EA:11:36:64:9E',
      [
        { if_index: 2, ip: '192.168.0.253', mac: honeypotMac },
        { if_index: 2, ip: '192.168.1.253', mac: otherMac }
      ],
      [{ mac: honeypotMac, bridge_port: 2, if_index: 2, status: 3 }]
    );
    const payload = runPayload({
      settings: makeSettings({ LAN_CIDRS: '192.168.0.0/24,192.168.1.0/24' }),
      devices: new Map([[router.id, router]]),
      hostSnmpStats: new Map([
        [
          '192.168.1.253',
          {
            sys_descr: 'Linux other-host',
            cpu_pct: 42,
            macs: [honeypotMac]
          }
        ]
      ])
    });

    const honeypot = payload.nodes.find((n) => n.mac === honeypotMac);
    expect(honeypot?.cpu_pct).toBeNull();
    expect(honeypot?.sys_descr).toBeUndefined();
  });

  it('Case 17: supports winHostData stats.macs fallback and ignores IPs outside LAN_CIDRS', () => {
    const winMac = 'E4:5F:01:AA:BB:CC';
    const router = makeRouter(
      'router',
      '192.168.0.1',
      'D0:EA:11:36:64:9E',
      [{ if_index: 2, ip: '192.168.0.240', mac: winMac }],
      [{ mac: winMac, bridge_port: 2, if_index: 2, status: 3 }]
    );
    const payload = runPayload({
      settings: makeSettings({ LAN_CIDRS: '192.168.0.0/24,192.168.1.0/24' }),
      devices: new Map([[router.id, router]]),
      winHostData: new Map([
        ['192.168.1.240', { sys_descr: 'Windows WinHost', cpu_pct: 17, macs: [winMac] }],
        ['10.99.99.10', { sys_descr: 'Outside LAN', cpu_pct: 99, macs: [winMac] }]
      ])
    });

    const host = payload.nodes.find((n) => n.mac === winMac);
    expect(host?.ip).toBe('192.168.1.240');
    expect(host?.cpu_pct).toBe(17);
    expect(host?.all_ips).toContain('192.168.1.240');
    expect(host?.all_ips).toContain('192.168.0.240');
    expect(host?.all_ips).not.toContain('10.99.99.10');
  });
});
