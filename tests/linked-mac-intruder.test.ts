import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import {
  type DbNodeIdentity,
  type DbNodeOverride,
  type DbOfflineNode,
  MetricsDB
} from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { TplinkClientLike } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

const PRIMARY_MAC = '08:B3:39:19:27:89';
const SECONDARY_MAC = '08:B3:39:9C:27:89';
const PRIMARY_ID = `dev:${PRIMARY_MAC}`;
const SECONDARY_ID = `dev:${SECONDARY_MAC}`;
const AP_MAC = '10:27:F5:AA:BB:CC';

const FAKE_TPLINK: TplinkClientLike = {
  poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
  shutdown: async () => {}
};

const tempDirs: string[] = [];
const openDbs: MetricsDB[] = [];

function createTestSettings(dbPath = ':memory:') {
  return loadSettings({
    ...TEST_AUTH_ENV,
    SITE_NAME: 'Test',
    LAN_CIDRS: '192.168.88.0/24',
    ROUTER_HOST: '192.168.88.1',
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    BRIDGE_API_KEY: 'test-key-1234567890',
    DB_PATH: dbPath,
    OFFLINE_RETENTION_HOURS: '336'
  });
}

function createBridgeHarness(): {
  db: MetricsDB;
  state: BridgeState;
  settings: ReturnType<typeof createTestSettings>;
} {
  const dbPath = createTempDbPath();
  const settings = createTestSettings(dbPath);
  const db = new MetricsDB(dbPath, settings.retentionDays);
  db.open();
  openDbs.push(db);
  const state = new BridgeState(settings, db, {} as SnmpClient, FAKE_TPLINK);
  state.setLocalArpReader(() => []);
  return { db, state, settings };
}

function seedUnlinkedSecondaryState(db: MetricsDB, state: BridgeState, nowTs: number): void {
  state.devices.set('router', {
    ...createRouterDevice(nowTs),
    topo: {
      arp: [
        { if_index: 2, ip: '192.168.88.245', mac: PRIMARY_MAC },
        { if_index: 2, ip: '192.168.88.247', mac: SECONDARY_MAC }
      ],
      fdb: [{ mac: SECONDARY_MAC, bridge_port: 2, if_index: 2, status: 3 }]
    }
  });
  state.wifiData = createWifiFixture(nowTs);
  db.setNodeState('router', true, 'normal', nowTs);
  db.setRouterDetectIntruders('router', true, nowTs);
  db.setNodeState(`ap:${AP_MAC}`, true, 'normal', nowTs);
  db.setNodeState(PRIMARY_ID, true, 'normal', nowTs);
  state.reloadPersistedState();
  state.rebuildTopology(nowTs, []);
  expect(state.topologyPayload.nodes.some((n) => n.id === SECONDARY_ID)).toBe(true);
}

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-linked-mac-'));
  tempDirs.push(dir);
  return join(dir, 'metrics.db');
}

function createRouterOverride(nowTs: number): DbNodeOverride {
  return {
    node_id: 'router',
    display_name: 'MikroTik-Franco',
    node_kind: null,
    icon_kind: 'router',
    hypervisor_name: null,
    notes: null,
    saved: true,
    alert_mode: 'normal',
    detect_intruders: true,
    wol_enabled: false,
    ignore_label_drift: false,
    location_id: null,
    updated_at: nowTs
  };
}

function createPrimaryOverride(nowTs: number): DbNodeOverride {
  return {
    node_id: PRIMARY_ID,
    display_name: 'Celular Franco - Poco F8 Ultra',
    node_kind: null,
    icon_kind: 'phone',
    hypervisor_name: null,
    notes: null,
    saved: true,
    alert_mode: 'normal',
    detect_intruders: false,
    wol_enabled: false,
    ignore_label_drift: false,
    location_id: null,
    updated_at: nowTs
  };
}

function createNodeOverrides(nowTs: number): Map<string, DbNodeOverride> {
  return new Map([
    ['router', createRouterOverride(nowTs)],
    [
      `ap:${AP_MAC}`,
      {
        ...createPrimaryOverride(nowTs),
        node_id: `ap:${AP_MAC}`,
        display_name: 'AP Living',
        icon_kind: 'ap'
      }
    ],
    [PRIMARY_ID, createPrimaryOverride(nowTs)]
  ]);
}

function createWifiFixture(nowTs: number) {
  return {
    aps: [
      {
        mac: AP_MAC,
        ip: '192.168.88.3',
        name: 'AP Living',
        model: '',
        cpu_pct: null,
        mem_used_pct: null
      }
    ],
    clients: [
      {
        mac: PRIMARY_MAC,
        ip: '192.168.88.245',
        hostname: 'POCO-F8-Ultra',
        ap_mac: AP_MAC,
        band: '5G' as const,
        rssi: -51,
        is_wired: false
      }
    ],
    stale: false,
    error: null,
    last_ok_ts: nowTs
  };
}

function createManualIdentity(nowTs: number): DbNodeIdentity {
  return {
    id_type: 'mac',
    id_value: SECONDARY_MAC,
    node_id: PRIMARY_ID,
    source: 'manual',
    updated_at: nowTs
  };
}

function createSecondaryOfflineRow(nowTs: number): DbOfflineNode {
  return {
    node_id: SECONDARY_ID,
    name: 'POCO-F8-Ultra',
    node_type: 'host',
    ip: '192.168.88.247',
    mac: SECONDARY_MAC,
    vendor: 'Xiaomi Communications Co',
    parent_id: 'router',
    parent_label: 'Caché ARP',
    last_band: null,
    last_online_ts: nowTs - 60,
    offline_since_ts: nowTs - 30
  };
}

function createRouterDevice(nowTs: number) {
  return {
    id: 'router',
    ip: '192.168.88.1',
    name: 'MikroTik',
    role: 'router' as const,
    version: '3' as const,
    sys_descr: 'RouterOS',
    macs: new Set(['08:55:31:34:13:46']),
    metrics: {
      interfaces: [
        {
          if_index: 2,
          name: 'bridge',
          status: 'up' as const,
          speed_mbps: 1000,
          in_octets: null,
          out_octets: null
        }
      ]
    },
    topo: {
      arp: [
        { if_index: 2, ip: '192.168.88.245', mac: PRIMARY_MAC },
        { if_index: 2, ip: '192.168.88.247', mac: SECONDARY_MAC }
      ]
    },
    last_ok_ts: nowTs,
    miss_count: 0
  };
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('linked secondary MAC ghost intruder regression', () => {
  it('suppresses stale secondary offline_nodes row when primary is online Wi-Fi', () => {
    const nowTs = 2000;
    const settings = createTestSettings();
    const res = buildTopologyPayload({
      settings,
      devices: new Map([['router', createRouterDevice(nowTs)]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, '', 7, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: createWifiFixture(nowTs),
      dhcpLeases: new Map(),
      nodeOverrides: createNodeOverrides(nowTs),
      nodeIdentities: new Map([[`mac:${SECONDARY_MAC}`, createManualIdentity(nowTs)]]),
      offlineNodes: new Map([[SECONDARY_ID, createSecondaryOfflineRow(nowTs)]]),
      nowTs
    });

    expect(res.payload.nodes.find((n) => n.id === SECONDARY_ID)).toBeUndefined();
    expect(res.payload.nodes.filter((n) => n.is_intruder)).toEqual([]);
    const primary = res.payload.nodes.find((n) => n.id === PRIMARY_ID);
    expect(primary?.manual_linked_macs).toEqual([SECONDARY_MAC]);
    expect(primary?.ip_mac_pairs).toEqual([
      { ip: '192.168.88.245', mac: PRIMARY_MAC },
      { ip: '192.168.88.247', mac: SECONDARY_MAC }
    ]);
  });

  it('suppresses secondary offline_nodes row when BOTH primary and secondary are offline', () => {
    const nowTs = 2000;
    const settings = createTestSettings();
    const primaryOffline: DbOfflineNode = {
      node_id: PRIMARY_ID,
      name: 'POCO-F8-Ultra',
      node_type: 'wifi_client',
      ip: '192.168.88.245',
      mac: PRIMARY_MAC,
      vendor: 'Xiaomi Communications Co',
      parent_id: 'router',
      parent_label: '5G',
      last_band: '5G',
      last_online_ts: nowTs - 120,
      offline_since_ts: nowTs - 60
    };
    const res = buildTopologyPayload({
      settings,
      devices: new Map([['router', { ...createRouterDevice(nowTs), topo: { arp: [] } }]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, '', 7, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeOverrides: createNodeOverrides(nowTs),
      nodeIdentities: new Map([[`mac:${SECONDARY_MAC}`, createManualIdentity(nowTs)]]),
      offlineNodes: new Map([
        [PRIMARY_ID, primaryOffline],
        [SECONDARY_ID, createSecondaryOfflineRow(nowTs)]
      ]),
      nowTs
    });

    const primary = res.payload.nodes.find((n) => n.id === PRIMARY_ID);
    expect(primary).toBeDefined();
    expect(primary?.saved).toBe(true);
    expect(primary?.is_intruder).toBeFalsy();
    expect(res.payload.nodes.find((n) => n.id === SECONDARY_ID)).toBeUndefined();
    expect(res.payload.nodes.filter((n) => n.is_intruder)).toEqual([]);
  });

  it('evicts secondary from lastKnownNodes and never re-records offline_nodes after linkNodeIdentity()', () => {
    const { db, state } = createBridgeHarness();
    const nowTs = 2000;

    // First rebuild populates lastKnownNodes for both PRIMARY_ID and SECONDARY_ID
    seedUnlinkedSecondaryState(db, state, nowTs);

    // Link secondary MAC to primary and rebuild again (simulating next poll)
    state.linkNodeIdentity(PRIMARY_ID, SECONDARY_MAC);
    state.rebuildTopology(nowTs + 1, []);

    expect(db.getOfflineNodes().has(SECONDARY_ID)).toBe(false);
    expect(state.topologyPayload.nodes.some((n) => n.id === SECONDARY_ID)).toBe(false);
    expect(state.topologyPayload.nodes.filter((n) => n.is_intruder)).toEqual([]);
  });

  it('prunes pre-existing stale offline_nodes row for linked secondary MAC on reloadPersistedState()', () => {
    const { db, state } = createBridgeHarness();
    const nowTs = 2000;

    db.linkNodeIdentityWithMerge(PRIMARY_ID, SECONDARY_MAC, nowTs);
    db.recordOfflineNode(createSecondaryOfflineRow(nowTs));
    expect(db.getOfflineNodes().has(SECONDARY_ID)).toBe(true);

    state.reloadPersistedState();

    expect(db.getOfflineNodes().has(SECONDARY_ID)).toBe(false);
  });

  it('filters stale linked secondary ghost node out of restored runtime snapshot on boot', () => {
    const { db, state: seedState, settings } = createBridgeHarness();
    const nowTs = 2000;

    // Seed snapshot before linking so it still contains the unlinked secondary intruder.
    seedUnlinkedSecondaryState(db, seedState, nowTs);
    seedState.flushSnapshot();

    // Link secondary MAC in SQLite without rewriting the snapshot (simulates pre-upgrade DB).
    db.linkNodeIdentityWithMerge(PRIMARY_ID, SECONDARY_MAC, nowTs);

    const state = new BridgeState(settings, db, {} as SnmpClient, FAKE_TPLINK);
    state.setLocalArpReader(() => []);
    state.reloadPersistedState();
    expect(state.loadSnapshotFromDb()).toBe(true);
    expect(state.topologyPayload.nodes.some((n) => n.id === SECONDARY_ID)).toBe(false);
    expect(state.topologyPayload.nodes.filter((n) => n.is_intruder)).toEqual([]);
    expect(state.topologyPayload.links.some((l) => l.target === SECONDARY_ID)).toBe(false);
  });
});
