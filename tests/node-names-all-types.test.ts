import { describe, expect, it } from 'vite-plus/test';

import type { DbNodeOverride, DbOfflineNode, DbPortAnchor } from '../src/server/db.ts';
import type { DhcpLeaseEntry } from '../src/server/dhcpClient.ts';
import type { NvrPayload } from '../src/server/nvrClient.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { loadTestSettings } from './helpers/testAuth.ts';

const BASE_ENV = {
  AUTH_ADMIN_USER: 'testadmin',
  AUTH_ADMIN_PASS: 'test-pass-123456',
  SITE_NAME: 'Homelab',
  BRIDGE_API_KEY: 'test-key-for-node-names-all-types-123456',
  LAN_CIDR: '192.168.88.0/24',
  NVR_HOST: '192.168.88.34',
  ROUTER_ENABLED: 'false',
  SWITCH_ENABLED: 'false',
  TPLINK_ENABLED: 'false',
  NVR_ENABLED: 'false',
  WIN_EXPORTER_ENABLED: 'false',
  ROUTER_REST_ENABLED: 'false',
  SNMP_DISCOVERY_ENABLED: 'false'
};

describe('Node display names across all topology node types', () => {
  it('populates host_name/router_comment and never falls back to IP or raw id for nvr, camera, wan, hub, and anchored_wol', () => {
    const settings = {
      ...loadTestSettings(BASE_ENV),
      nvrEnabled: true,
      nvrTargets: [
        {
          host: 'https://192.168.88.34',
          hostKey: '192.168.88.34',
          user: 'admin',
          pass: 'pass',
          verifyTls: false,
          timeoutSec: 5
        }
      ]
    };
    const nvrMac = '54:8C:81:3C:A8:FB';
    const wolMac = '24:5E:BE:41:1C:DE';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'MikroTik-Franco',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      last_ok_ts: 1_700_000_000,
      miss_count: 0,
      macs: new Set(['08:55:31:34:13:46']),
      metrics: {
        cpu_pct: 5,
        mem_used_pct: 30,
        temp_c: 45,
        fan_rpm: null,
        uptime_sec: 1000,
        interfaces: [
          {
            if_index: 1,
            name: 'ether1-ISP1-franco',
            alias: 'ISP1 Franco',
            status: 'up',
            rx_mbps: 1,
            tx_mbps: 2,
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '08:55:31:34:13:46',
        default_wan_if_indices: [1],
        arp: [{ if_index: 2, ip: '192.168.88.34', mac: nvrMac }],
        fdb: []
      }
    };
    const sw: ManagedDevice = {
      id: 'switch',
      ip: '192.168.88.2',
      name: 'Switch Mikrotik',
      role: 'switch',
      version: '3',
      sys_descr: 'SwOS',
      last_ok_ts: 1_700_000_000,
      miss_count: 0,
      macs: new Set(['48:8F:5A:F6:AB:F4']),
      metrics: {
        uptime_sec: 1000,
        temp_c: 40,
        fan_rpm: null,
        ports: [
          {
            if_index: 3,
            port: 'Port3',
            label: 'Port3',
            display: 'Port3 (Lab Hub)',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            port: 'Port4',
            label: 'Port4',
            display: 'Port4',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '48:8F:5A:F6:AB:F4',
        arp: [],
        fdb: [
          { if_index: 3, bridge_port: 3, status: 3, mac: 'AA:BB:CC:00:00:01' },
          { if_index: 3, bridge_port: 3, status: 3, mac: 'AA:BB:CC:00:00:02' }
        ]
      }
    };
    const nvrData: NvrPayload = {
      device_name: 'NVR-HIK-CASA',
      model: 'DS-7608NXI-K2/8P',
      firmware_version: 'V4.84.000',
      mac: nvrMac,
      serial_number: 'DS-7608NXI-01',
      mem_used_pct: 66,
      memory_used_mb: 1320,
      memory_avail_mb: 680,
      uptime_sec: 5000,
      cameras_online: 1,
      cameras_total: 1,
      hdd: { status: 'ok', temp_c: 38, capacity_mb: 4_000_000, free_mb: 1_000_000, drives: [] },
      cameras: [
        {
          id: '1',
          label: 'D1',
          name: 'Frente Calle',
          ip: '192.168.254.2',
          protocol: 'HIKVISION',
          port: 8000,
          online: true
        }
      ]
    };
    const dhcpLeases = new Map<string, DhcpLeaseEntry>([
      [
        nvrMac,
        {
          ip: '192.168.88.34',
          hostname: 'nvr-dhcp-host',
          comment: 'Camaras NVR',
          status: 'bound'
        }
      ]
    ]);
    const portAnchors = new Map<string, DbPortAnchor>([
      [
        wolMac,
        {
          mac: wolMac,
          switch_id: 'switch',
          if_index: 4,
          port_label: 'Port4',
          last_fdb_ts: 1_699_999_900,
          last_speed_mbps: 1000,
          updated_at: 1_699_999_900
        }
      ]
    ]);
    const offlineNodes = new Map<string, DbOfflineNode>([
      [
        `dev:${wolMac}`,
        {
          node_id: `dev:${wolMac}`,
          node_type: 'host',
          name: 'NAS Franco',
          ip: '192.168.88.200',
          mac: wolMac,
          vendor: 'QNAP',
          parent_id: 'switch',
          parent_label: 'Port4',
          last_band: null,
          last_online_ts: 1_699_999_900,
          offline_since_ts: 1_699_999_900
        }
      ]
    ]);
    const nodeOverrides = new Map<string, DbNodeOverride>([
      [
        `dev:${wolMac}`,
        {
          node_id: `dev:${wolMac}`,
          display_name: null,
          node_kind: null,
          icon_kind: null,
          hypervisor_name: null,
          notes: null,
          location_id: null,
          saved: true,
          alert_mode: 'normal',
          detect_intruders: false,
          wol_enabled: true,
          ignore_label_drift: false,
          updated_at: 100
        }
      ]
    ]);

    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrResults: new Map([['192.168.88.34', { data: nvrData, lastErr: null }]]),
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases,
      nodeOverrides,
      portAnchors,
      offlineNodes,
      localArpRows: [],
      nowTs: 1_700_000_000
    });

    const routerNode = res.payload.nodes.find((n) => n.type === 'router');
    expect(routerNode?.name).toBe('MikroTik-Franco');
    expect(routerNode?.host_name).toBe('MikroTik-Franco');
    expect(routerNode?.type === 'router' ? routerNode.details?.interfaces?.[0]?.alias : null).toBe(
      'ISP1 Franco'
    );

    const switchNode = res.payload.nodes.find((n) => n.type === 'switch');
    expect(switchNode?.name).toBe('Switch Mikrotik');
    expect(switchNode?.host_name).toBe('Switch Mikrotik');

    const nvrNode = res.payload.nodes.find((n) => n.type === 'nvr');
    expect(nvrNode?.name).toBe('Camaras NVR');
    expect(nvrNode?.router_comment).toBe('Camaras NVR');
    expect(nvrNode?.host_name).toBe('NVR-HIK-CASA');

    const camNode = res.payload.nodes.find((n) => n.type === 'camera');
    expect(camNode?.name).toBe('D1 Frente Calle');
    expect(camNode?.host_name).toBe('D1 Frente Calle');

    const wanNode = res.payload.nodes.find((n) => n.type === 'wan');
    expect(wanNode?.name).toBe('ether1-ISP1-franco');
    expect(wanNode?.host_name).toBe('ether1-ISP1-franco');

    const hubNode = res.payload.nodes.find((n) => n.type === 'hub');
    expect(hubNode?.name).toBe('Port3 (Lab Hub)');
    expect(hubNode?.host_name).toBe('Port3 (Lab Hub)');

    const wolNode = res.payload.nodes.find((n) => n.id === `dev:${wolMac}`);
    expect(wolNode?.name).toBe('NAS Franco');
    expect(wolNode?.host_name).toBe('NAS Franco');

    // Explicit host override on NVR resolves to NVR-HIK-CASA
    const resHost = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrResults: new Map([['192.168.88.34', { data: nvrData, lastErr: null }]]),
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases,
      nodeOverrides: new Map([
        [
          'nvr:main',
          {
            node_id: 'nvr:main',
            display_name: null,
            name_source: 'host',
            node_kind: null,
            icon_kind: null,
            hypervisor_name: null,
            notes: null,
            location_id: null,
            saved: true,
            alert_mode: 'normal',
            detect_intruders: false,
            wol_enabled: false,
            ignore_label_drift: false,
            updated_at: 100
          }
        ]
      ]),
      localArpRows: [],
      nowTs: 1_700_000_000
    });
    expect(resHost.payload.nodes.find((n) => n.type === 'nvr')?.name).toBe('NVR-HIK-CASA');

    // Explicit custom_name on NVR resolves to "Mi NVR"
    const resCustom = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrResults: new Map([['192.168.88.34', { data: nvrData, lastErr: null }]]),
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases,
      nodeOverrides: new Map([
        [
          'nvr:main',
          {
            node_id: 'nvr:main',
            display_name: 'Mi NVR',
            node_kind: null,
            icon_kind: null,
            hypervisor_name: null,
            notes: null,
            location_id: null,
            saved: true,
            alert_mode: 'normal',
            detect_intruders: false,
            wol_enabled: false,
            ignore_label_drift: false,
            updated_at: 100
          }
        ]
      ]),
      localArpRows: [],
      nowTs: 1_700_000_000
    });
    expect(resCustom.payload.nodes.find((n) => n.type === 'nvr')?.name).toBe('Mi NVR');
  });

  it('applies global nameOrder permutations consistently across ap, wifi_client, host, and offline_retained', () => {
    const settings = {
      ...loadTestSettings(BASE_ENV),
      nvrEnabled: true,
      nvrTargets: [
        {
          host: 'https://192.168.88.34',
          hostKey: '192.168.88.34',
          user: 'admin',
          pass: 'pass',
          verifyTls: false,
          timeoutSec: 5
        }
      ]
    };
    const apMac = '68:7F:F0:00:00:10';
    const wifiMac = 'B0:78:39:D2:A6:9A';
    const hostMac = '24:5E:BE:41:1C:11';
    const offMac = '24:5E:BE:41:1C:22';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'MikroTik-Franco',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      last_ok_ts: 1_700_000_000,
      miss_count: 0,
      macs: new Set(['08:55:31:34:13:46']),
      metrics: {
        cpu_pct: 5,
        mem_used_pct: 30,
        temp_c: 45,
        fan_rpm: null,
        uptime_sec: 1000,
        interfaces: []
      },
      topo: {
        bridge_mac: '08:55:31:34:13:46',
        default_wan_if_indices: [],
        arp: [{ if_index: 2, ip: '192.168.88.50', mac: hostMac }],
        fdb: []
      }
    };
    const dhcpLeases = new Map<string, DhcpLeaseEntry>([
      [
        apMac,
        { ip: '192.168.88.3', hostname: 'deco-host', comment: 'AP Router Label', status: 'bound' }
      ],
      [
        wifiMac,
        { ip: '192.168.88.6', hostname: 'ac-host', comment: 'Aire Router', status: 'bound' }
      ],
      [hostMac, { ip: '192.168.88.50', hostname: 'pc-host', comment: 'PC Router', status: 'bound' }]
    ]);
    const overrides = new Map<string, DbNodeOverride>([
      [
        `ap:${apMac}`,
        {
          node_id: `ap:${apMac}`,
          display_name: 'AP Custom',
          node_kind: null,
          icon_kind: null,
          hypervisor_name: null,
          notes: null,
          location_id: null,
          saved: true,
          alert_mode: 'normal',
          detect_intruders: false,
          wol_enabled: false,
          ignore_label_drift: false,
          updated_at: 100
        }
      ],
      [
        `dev:${wifiMac}`,
        {
          node_id: `dev:${wifiMac}`,
          display_name: 'Aire Custom',
          node_kind: null,
          icon_kind: null,
          hypervisor_name: null,
          notes: null,
          location_id: null,
          saved: true,
          alert_mode: 'normal',
          detect_intruders: false,
          wol_enabled: false,
          ignore_label_drift: false,
          updated_at: 100
        }
      ],
      [
        `dev:${hostMac}`,
        {
          node_id: `dev:${hostMac}`,
          display_name: 'PC Custom',
          node_kind: null,
          icon_kind: null,
          hypervisor_name: null,
          notes: null,
          location_id: null,
          saved: true,
          alert_mode: 'normal',
          detect_intruders: false,
          wol_enabled: false,
          ignore_label_drift: false,
          updated_at: 100
        }
      ],
      [
        `dev:${offMac}`,
        {
          node_id: `dev:${offMac}`,
          display_name: 'Offline Custom',
          node_kind: null,
          icon_kind: null,
          hypervisor_name: null,
          notes: null,
          location_id: null,
          saved: true,
          alert_mode: 'normal',
          detect_intruders: false,
          wol_enabled: false,
          ignore_label_drift: false,
          updated_at: 100
        }
      ]
    ]);
    const offlineNodes = new Map<string, DbOfflineNode>([
      [
        `dev:${offMac}`,
        {
          node_id: `dev:${offMac}`,
          node_type: 'host',
          name: 'Offline Host',
          ip: '192.168.88.99',
          mac: offMac,
          vendor: 'Dell',
          parent_id: 'router',
          parent_label: 'ether2',
          last_band: null,
          last_online_ts: 1_699_999_900,
          offline_since_ts: 1_699_999_900
        }
      ]
    ]);

    const runWithOrder = (nameOrder: readonly ('custom' | 'router' | 'host')[]) =>
      buildTopologyPayload({
        settings,
        devices: new Map([[router.id, router]]),
        lldpById: new Map(),
        lastParents: new Map(),
        oui: { lookup: () => null } as unknown as OuiResolver,
        nvrResults: new Map(),
        wifiData: {
          aps: [
            {
              mac: apMac,
              ip: '192.168.88.3',
              name: 'Deco Living',
              model: 'Deco M5',
              cpu_pct: 10,
              mem_used_pct: 40,
              role: 'master'
            }
          ],
          clients: [
            {
              mac: wifiMac,
              ip: '192.168.88.6',
              hostname: 'net_ac_A69A',
              ap_mac: apMac,
              band: '2.4G',
              rssi: -45,
              tx_rate_mbps: 11
            }
          ],
          stale: false
        },
        dhcpLeases,
        nodeOverrides: overrides,
        offlineNodes,
        nameOrder,
        localArpRows: [],
        nowTs: 1_700_000_000
      }).payload.nodes;

    const customFirst = runWithOrder(['custom', 'router', 'host']);
    expect(customFirst.find((n) => n.mac === apMac)?.name).toBe('AP Custom');
    expect(customFirst.find((n) => n.mac === wifiMac)?.name).toBe('Aire Custom');
    expect(customFirst.find((n) => n.mac === hostMac)?.name).toBe('PC Custom');
    expect(customFirst.find((n) => n.mac === offMac)?.name).toBe('Offline Custom');

    const routerFirst = runWithOrder(['router', 'host', 'custom']);
    expect(routerFirst.find((n) => n.mac === apMac)?.name).toBe('AP Router Label');
    expect(routerFirst.find((n) => n.mac === wifiMac)?.name).toBe('Aire Router');
    expect(routerFirst.find((n) => n.mac === hostMac)?.name).toBe('PC Router');

    const hostFirst = runWithOrder(['host', 'custom', 'router']);
    expect(hostFirst.find((n) => n.mac === apMac)?.name).toBe('Deco Living');
    expect(hostFirst.find((n) => n.mac === wifiMac)?.name).toBe('net_ac_A69A');
    expect(hostFirst.find((n) => n.mac === hostMac)?.name).toBe('pc-host');
    expect(hostFirst.find((n) => n.mac === offMac)?.name).toBe('Offline Host');
  });
});
