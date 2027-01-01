import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MAX_AUTO_ANCHOR_AGE_SEC, MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import type { DbNodeOverride, DbPortAnchor } from '../src/server/db.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { resolveWolBroadcastAddr } from '../src/server/wolClient.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';
import { makeFakeOui } from './helpers/topologyArbitraries.ts';

describe('SQLite schema v4 -> v5 migration & port_anchors', () => {
  it('exposes SCHEMA_VERSION = 12 and MAX_AUTO_ANCHOR_AGE_SEC = 7 days', () => {
    expect(SCHEMA_VERSION).toBe(21);
    expect(MAX_AUTO_ANCHOR_AGE_SEC).toBe(7 * 86_400);
  });

  it('migrates v4 DB additively creating port_anchors and node_overrides.wol_enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v5-'));
    const dbPath = join(dir, 'metrics.db');
    try {
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE router_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
        CREATE TABLE interface_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL, status TEXT, speed_mbps REAL, rx_mbps REAL, tx_mbps REAL, PRIMARY KEY (device, if_name, ts));
        CREATE TABLE nvr_camera_state (camera_id TEXT PRIMARY KEY, name TEXT, ever_online INTEGER NOT NULL DEFAULT 0, last_online_ts INTEGER);
        CREATE TABLE device_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
        CREATE TABLE node_overrides (
          node_id TEXT PRIMARY KEY,
          display_name TEXT,
          node_kind TEXT,
          icon_kind TEXT,
          hypervisor_name TEXT,
          notes TEXT,
          saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
          alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored')),
          detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1)),
          updated_at INTEGER NOT NULL,
          CHECK (NOT (alert_mode = 'ignored' AND saved = 0)),
          CHECK (NOT (detect_intruders = 1 AND saved = 0))
        );
        CREATE TABLE node_identities (
          id_type TEXT NOT NULL CHECK (id_type IN ('mac', 'serial')),
          id_value TEXT NOT NULL,
          node_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('auto', 'manual')),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (id_type, id_value)
        );
        CREATE TABLE oui_cache (prefix TEXT PRIMARY KEY, vendor TEXT NOT NULL);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE offline_nodes (
          node_id TEXT PRIMARY KEY, name TEXT NOT NULL, node_type TEXT NOT NULL,
          ip TEXT, mac TEXT, vendor TEXT, parent_id TEXT, parent_label TEXT,
          last_band TEXT, last_online_ts INTEGER NOT NULL, offline_since_ts INTEGER NOT NULL
        );
        INSERT INTO meta VALUES ('schema_version', '4');
        INSERT INTO node_overrides VALUES ('dev:24:5E:BE:41:1C:DE', 'NAS Franco', NULL, 'nas', NULL, NULL, 1, 'critical', 0, 100);
      `);
      raw.close();

      const db = new MetricsDB(dbPath, 7);
      db.open();
      try {
        expect(db.getMeta('schema_version')).toBe('21');
        const ov = db.getNodeOverrides().get('dev:24:5E:BE:41:1C:DE');
        expect(ov?.saved).toBe(true);
        expect(ov?.wol_enabled).toBe(false);

        const updated = db.setNodeWolEnabled('dev:A0:36:BC:AC:E5:1A', true, 200);
        expect(updated.wol_enabled).toBe(true);
        expect(updated.saved).toBe(false);

        // Preserve wol_enabled when merging a secondary MAC override into target
        db.linkNodeIdentityWithMerge('dev:24:5E:BE:41:1C:DE', 'A0:36:BC:AC:E5:1A', 300);
        expect(db.getNodeOverrides().get('dev:24:5E:BE:41:1C:DE')?.wol_enabled).toBe(true);

        db.upsertPortAnchors([
          {
            mac: '24:5E:BE:41:1C:DE',
            switch_id: 'switch',
            if_index: 2,
            port_label: 'Ether 2',
            last_fdb_ts: 100,
            last_speed_mbps: 1000,
            updated_at: 100
          },
          {
            mac: 'A0:36:BC:AC:E5:1A',
            switch_id: 'switch',
            if_index: 5,
            port_label: 'Ether 5',
            last_fdb_ts: 100,
            last_speed_mbps: 100,
            updated_at: 100
          }
        ]);
        expect(db.getPortAnchors()).toHaveLength(2);
        const pruned = db.pruneStalePortAnchors(500, new Set(['24:5E:BE:41:1C:DE']));
        expect(pruned).toBe(1);
        expect(db.getPortAnchors().map((a) => a.mac)).toEqual(['24:5E:BE:41:1C:DE']);
      } finally {
        db.close();
      }
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release delays.
      }
    }
  });

  it('resolves directed WoL broadcast address from matching IPv4 LAN CIDR', () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'Test',
      LAN_CIDRS: '192.168.88.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      BRIDGE_API_KEY: 'test-key-1234567890'
    });
    expect(resolveWolBroadcastAddr('192.168.88.250', settings)).toBe('192.168.88.255');
    expect(resolveWolBroadcastAddr('10.0.0.5', settings)).toBe('255.255.255.255');
    expect(settings.wolCooldownSeconds).toBe(20);
  });
});

function makeTestSettings() {
  return loadSettings({
    ...TEST_AUTH_ENV,
    SITE_NAME: 'Test',
    LAN_CIDRS: '192.168.88.0/24',
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    BRIDGE_API_KEY: 'test-key-1234567890'
  });
}

describe('topologyBuilder auto port anchoring', () => {
  it('auto-anchors exclusive access ports, excludes AP ports, and freezes when wifiData.stale', () => {
    const sw: ManagedDevice = {
      id: 'switch',
      ip: '192.168.88.2',
      name: 'SW1',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(['AA:BB:CC:00:00:02']),
      last_ok_ts: 1000,
      miss_count: 0,
      metrics: {
        ports: [
          {
            if_index: 2,
            port: 'ether2',
            label: 'Ether 2',
            display: 'Ether 2',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            port: 'ether4',
            label: 'Ether 4',
            display: 'Ether 4',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: 'AA:BB:CC:00:00:02',
        fdb: [
          { mac: '24:5E:BE:41:1C:DE', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '6C:5A:B0:11:22:33', bridge_port: 4, if_index: 4, status: 3 }
        ]
      }
    };
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'R1',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['AA:BB:CC:00:00:01']),
      last_ok_ts: 1000,
      miss_count: 0,
      metrics: { interfaces: [] },
      topo: {
        arp: [{ if_index: 1, ip: '192.168.88.50', mac: '6C:5A:B0:11:22:33' }],
        fdb: []
      }
    };

    const res = buildTopologyPayload({
      settings: makeTestSettings(),
      devices: new Map([
        ['router', router],
        ['switch', sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: makeFakeOui(),
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            name: 'Deco',
            ip: '192.168.88.50',
            mac: null,
            model: 'X50',
            cpu_pct: null,
            mem_used_pct: null
          }
        ],
        clients: [],
        stale: false
      },
      dhcpLeases: new Map(),
      nowTs: 1000
    });
    expect(res.portAnchorMutations.upserts.map((a) => a.mac)).toEqual(['24:5E:BE:41:1C:DE']);
    expect(res.portAnchorMutations.upserts[0]?.port_label).toBe('Ether 2');

    // When wifiData.stale === true, mutations are frozen
    const staleRes = buildTopologyPayload({
      settings: makeTestSettings(),
      devices: new Map([
        ['router', router],
        ['switch', sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: makeFakeOui(),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: true },
      dhcpLeases: new Map(),
      nowTs: 1000
    });
    expect(staleRes.portAnchorMutations.upserts).toEqual([]);
  });

  it('keeps SNMPv3 host anchored and WoL standby host in primary group, and invalidates on Wi-Fi', () => {
    const sw: ManagedDevice = {
      id: 'switch',
      ip: '192.168.88.2',
      name: 'SW1',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(['AA:BB:CC:00:00:02']),
      last_ok_ts: 2000,
      miss_count: 0,
      metrics: {
        ports: [
          {
            if_index: 2,
            port: 'ether2',
            label: 'Ether 2',
            display: 'Ether 2',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 5,
            port: 'ether5',
            label: 'Ether 5',
            display: 'Ether 5',
            status: 'up',
            speed_mbps: 100,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: { bridge_mac: 'AA:BB:CC:00:00:02', fdb: [] }
    };
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'R1',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['AA:BB:CC:00:00:01']),
      last_ok_ts: 2000,
      miss_count: 0,
      metrics: { interfaces: [] },
      topo: {
        arp: [{ if_index: 1, ip: '192.168.88.200', mac: '24:5E:BE:41:1C:DE' }],
        fdb: []
      }
    };
    const anchors = new Map<string, DbPortAnchor>([
      [
        '24:5E:BE:41:1C:DE',
        {
          mac: '24:5E:BE:41:1C:DE',
          switch_id: 'switch',
          if_index: 2,
          port_label: 'Ether 2',
          last_fdb_ts: 1500,
          last_speed_mbps: 1000,
          updated_at: 1500
        }
      ],
      [
        'A0:36:BC:AC:E5:1A',
        {
          mac: 'A0:36:BC:AC:E5:1A',
          switch_id: 'switch',
          if_index: 5,
          port_label: 'Ether 5',
          last_fdb_ts: 1500,
          last_speed_mbps: 1000,
          updated_at: 1500
        }
      ]
    ]);
    const overrides = new Map<string, DbNodeOverride>([
      [
        'dev:A0:36:BC:AC:E5:1A',
        {
          node_id: 'dev:A0:36:BC:AC:E5:1A',
          display_name: 'Franco-PC',
          node_kind: null,
          icon_kind: 'pc',
          hypervisor_name: null,
          notes: null,
          saved: true,
          alert_mode: 'normal',
          detect_intruders: false,
          wol_enabled: true,
          ignore_label_drift: false,
          location_id: null,
          updated_at: 100
        }
      ]
    ]);

    const res = buildTopologyPayload({
      settings: makeTestSettings(),
      devices: new Map([
        ['router', router],
        ['switch', sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: makeFakeOui(),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      hostSnmpStats: new Map([['192.168.88.200', { cpu_pct: 42 }]]),
      portAnchors: anchors,
      nodeOverrides: overrides,
      nowTs: 2000
    });

    const nas = res.payload.nodes.find((n) => n.id === 'dev:24:5E:BE:41:1C:DE');
    expect(nas?.source).toBe('anchored+snmpv3');
    expect(nas?.status).toBe('up');
    expect(res.payload.links.find((l) => l.target === nas?.id)?.anchored).toBe(true);

    const pc = res.payload.nodes.find((n) => n.id === 'dev:A0:36:BC:AC:E5:1A');
    expect(pc?.source).toBe('anchored_wol');
    expect(pc?.wol_standby).toBe(true);
    expect(pc?.wol_enabled).toBe(true);
    expect(res.payload.links.find((l) => l.target === pc?.id)?.anchored).toBe(true);

    // Invalidates anchor if MAC shows up as active Wi-Fi client
    const wifiRes = buildTopologyPayload({
      settings: makeTestSettings(),
      devices: new Map([
        ['router', router],
        ['switch', sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: makeFakeOui(),
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [],
        clients: [
          {
            mac: 'A0:36:BC:AC:E5:1A',
            ip: '192.168.88.250',
            hostname: 'Franco-PC',
            ap_mac: null,
            band: '5G',
            rssi: -50,
            is_wired: false
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      portAnchors: anchors,
      nodeOverrides: overrides,
      nowTs: 2000
    });
    expect(wifiRes.portAnchorMutations.deletes).toContain('A0:36:BC:AC:E5:1A');

    // Does NOT invalidate anchor when the anchored MAC itself is still on the port alongside 1 VM
    const swWithHv: ManagedDevice = {
      ...sw,
      topo: {
        bridge_mac: 'AA:BB:CC:00:00:02',
        fdb: [
          { mac: '24:5E:BE:41:1C:DE', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '52:54:00:11:22:33', bridge_port: 2, if_index: 2, status: 3 }
        ]
      }
    };
    const hvRes = buildTopologyPayload({
      settings: makeTestSettings(),
      devices: new Map([
        ['router', router],
        ['switch', swWithHv]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: makeFakeOui(),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      portAnchors: anchors,
      nodeOverrides: overrides,
      nowTs: 2000
    });
    expect(hvRes.portAnchorMutations.deletes).not.toContain('24:5E:BE:41:1C:DE');
  });
});
