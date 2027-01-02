import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const servers: Server[] = [];
const openDbs: MetricsDB[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('server/poller BridgeState lifecycle', () => {
  it('runs discovery, metrics, topo, wifi, forceRefresh cooldown, and start/stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'poller-test-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const settings = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'true',
      SWITCH_HOST: '192.168.88.2',
      SWITCH_SNMP_COMMUNITY: 'pub',
      TPLINK_ENABLED: 'true',
      TPLINK_HOST: '192.168.88.3',
      TPLINK_PASSWORD: 'pw',
      NVR_ENABLED: 'false'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();

    const fakeSnmp = {
      collectRouterMetrics: vi.fn(async () => ({
        uptime_sec: 1000,
        cpu_pct: 10,
        mem_used_pct: 30,
        temp_c: 42,
        fan_rpm: 1200,
        interfaces: [
          {
            if_index: 1,
            name: 'ether1-WAN',
            status: 'up' as const,
            speed_mbps: 1000,
            in_octets: 1000,
            out_octets: 500
          }
        ]
      })),
      collectRouterTopo: vi.fn(async () => ({
        router_macs: ['AA:BB:CC:00:00:01'],
        arp: [{ if_index: 1, ip: '192.168.88.10', mac: 'AA:BB:CC:00:00:10' }],
        default_wan_if_indices: [1]
      })),
      collectSwitchMetrics: vi.fn(async () => ({
        uptime_sec: 2000,
        temp_c: 38,
        fan_rpm: null,
        ports: [
          {
            if_index: 1,
            port: 'Port1',
            label: 'Port1',
            display: 'Port1 (Up)',
            status: 'up' as const,
            speed_mbps: 1000,
            in_octets: 500,
            out_octets: 500
          }
        ]
      })),
      collectSwitchTopo: vi.fn(async () => ({
        bridge_mac: 'AA:BB:CC:00:00:02',
        fdb: [{ mac: 'AA:BB:CC:00:00:01', bridge_port: 1, if_index: 1, status: 3 }]
      })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeDevice: vi.fn(async () => null),
      probeHostSnmpv3: vi.fn(async () => null),
      clearHwInventoryCache: vi.fn()
    } as unknown as SnmpClient;

    const fakeTplink = {
      poll: vi.fn(async () => ({
        aps: [
          {
            name: 'AP1',
            model: 'AX55',
            mac: 'AA:BB:CC:00:00:03',
            ip: '192.168.88.3',
            cpu_pct: null,
            mem_used_pct: null
          }
        ],
        clients: [
          {
            mac: 'AA:BB:CC:00:00:99',
            ip: '192.168.88.99',
            hostname: null,
            band: '5G' as const,
            rssi: -60
          }
        ],
        stale: false,
        error: null,
        last_ok_ts: 1000
      })),
      shutdown: vi.fn(async () => {})
    };

    const state = new BridgeState(settings, db, fakeSnmp, fakeTplink);
    state.devices.set('router', {
      id: 'router',
      ip: '192.168.88.1',
      name: 'Router',
      role: 'router',
      version: '3',
      sys_descr: '',
      macs: new Set(),
      metrics: null,
      topo: null,
      last_ok_ts: null,
      miss_count: 0
    });
    state.devices.set('switch', {
      id: 'switch',
      ip: '192.168.88.2',
      name: 'Switch',
      role: 'switch',
      version: '2c',
      sys_descr: '',
      macs: new Set(),
      metrics: null,
      topo: null,
      last_ok_ts: null,
      miss_count: 0
    });

    const first = await state.forceRefresh();
    expect(first.refreshed).toBe(true);
    const second = await state.forceRefresh();
    expect(second.refreshed).toBe(false);
    expect(second.cooldown_remaining_sec).toBeGreaterThan(0);

    expect(state.getSwitchPortLabels().get('Port1')).toBe('Port1 (Up)');
    expect(state.detectedWanIfaces()).toContain('ether1-WAN');
    expect(state.getHealth().devices).toBe(2);
    expect(state.getRoutersPayload()).toBeTruthy();
    expect(state.getSwitchesPayload()).toBeTruthy();

    state.start();
    state.stop();
    db.close();
  });
});

describe('server/tplinkClient error path', () => {
  it('returns stale error when mock TP-Link endpoint is unreachable', async () => {
    const server = createServer((req, res) => {
      res.writeHead(500);
      res.end('{}');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const settings = {
      ...loadTestSettings({
        ...TEST_AUTH_ENV,
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false'
      }),
      tplinkEnabled: true,
      tplinkHosts: [`http://127.0.0.1:${String(port)}`],
      tplinkPassword: 'pw'
    };
    const client = new TplinkClient(settings);
    const res = await client.poll();
    expect(res.stale).toBe(true);
    expect(res.error).toBeTruthy();
    await client.shutdown();
  });
});

function createOfflineTestState(snmpOverride?: Partial<SnmpClient>) {
  const dir = mkdtempSync(join(tmpdir(), 'poller-offline-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.db'), 7);
  db.open();
  openDbs.push(db);
  const settings = loadTestSettings({
    ...TEST_AUTH_ENV,
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    BRIDGE_DB_PATH: join(dir, 'metrics.db'),
    ROUTER_ENABLED: 'true',
    ROUTER_HOST: '192.168.88.1',
    ROUTER_SNMP_USER: 'mon',
    ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
    ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
    SWITCH_ENABLED: 'true',
    SWITCH_HOST: '192.168.88.2',
    SWITCH_SNMP_COMMUNITY: 'pub',
    OFFLINE_RETENTION_HOURS: '72',
    SNMP_DISCOVERY_ENABLED: 'false',
    OUI_LOOKUP_ENABLED: 'false'
  });
  const fakeSnmp = (snmpOverride ?? {}) as SnmpClient;
  const fakeTplink = {
    poll: vi.fn(),
    shutdown: vi.fn(async () => {})
  };
  const state = new BridgeState(settings, db, fakeSnmp, fakeTplink);
  state.devices.set('router', {
    id: 'router',
    ip: '192.168.88.1',
    name: 'Router',
    role: 'router',
    version: '3',
    sys_descr: '',
    macs: new Set(['AA:BB:CC:00:00:01']),
    metrics: null,
    topo: {
      arp: [
        { if_index: 1, ip: '192.168.88.2', mac: 'AA:BB:CC:00:00:02' },
        { if_index: 1, ip: '192.168.88.50', mac: 'AA:BB:CC:00:00:50' }
      ],
      router_macs: ['AA:BB:CC:00:00:01'],
      default_wan_if_indices: []
    },
    last_ok_ts: 1000,
    miss_count: 0
  });
  state.devices.set('switch', {
    id: 'switch',
    ip: '192.168.88.2',
    name: 'Switch',
    role: 'switch',
    version: '2c',
    sys_descr: '',
    macs: new Set(['AA:BB:CC:00:00:02']),
    metrics: {
      ports: [
        {
          if_index: 1,
          port: 'Port1',
          label: 'Port1',
          display: 'Port1',
          status: 'up',
          speed_mbps: 1000,
          in_octets: 0,
          out_octets: 0
        },
        {
          if_index: 2,
          port: 'Port2',
          label: 'Port2',
          display: 'Port2',
          status: 'up',
          speed_mbps: 1000,
          in_octets: 0,
          out_octets: 0
        }
      ]
    },
    topo: {
      bridge_mac: 'AA:BB:CC:00:00:02',
      fdb: [{ mac: 'AA:BB:CC:00:00:50', bridge_port: 2, if_index: 2, status: 3 }]
    },
    last_ok_ts: 1000,
    miss_count: 0
  });
  return { state, db };
}

describe('server/poller offline transition semantics', () => {
  it('records real last_online_ts from previous poll when host disappears from parent', () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 600;

    state.rebuildTopology(t1);
    const hostNode = state.topologyPayload.nodes.find((n) => n.mac === 'AA:BB:CC:00:00:50');
    expect(hostNode).toBeTruthy();

    // Host disappears from switch FDB and router ARP at t2
    const router = state.devices.get('router');
    const sw = state.devices.get('switch');
    if (router?.topo)
      router.topo.arp = [{ if_index: 1, ip: '192.168.88.2', mac: 'AA:BB:CC:00:00:02' }];
    if (sw?.topo) sw.topo.fdb = [];

    state.rebuildTopology(t2);
    const off = db.getOfflineNodes().get(hostNode?.id ?? '');
    expect(off).toBeTruthy();
    expect(off?.last_online_ts).toBe(t1);
    expect(off?.offline_since_ts).toBe(t2);
  });

  it('does not clear offline_nodes when node reappears as stale, only when live connected', () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 300;
    const t3 = t2 + 300;
    const t4 = t3 + 300;

    state.rebuildTopology(t1);
    const sw = state.devices.get('switch');
    expect(sw).toBeTruthy();

    // Switch removed completely at t2 -> recorded in offline_nodes
    state.devices.delete('switch');
    state.rebuildTopology(t2);
    expect(db.getOfflineNodes().get('switch')?.offline_since_ts).toBe(t2);

    // Switch reappears at t3 but with status: 'stale' (miss_count >= 3) -> must stay in offline_nodes
    if (sw) {
      sw.miss_count = 5;
      state.devices.set('switch', sw);
    }
    state.rebuildTopology(t3);
    expect(db.getOfflineNodes().get('switch')?.offline_since_ts).toBe(t2);

    // Switch comes back live at t4 -> cleared from offline_nodes
    if (sw) sw.miss_count = 0;
    state.rebuildTopology(t4);
    expect(db.getOfflineNodes().has('switch')).toBe(false);
  });

  it('does not clear offline_nodes when a camera reappears with status down, clears when up', () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 300;
    const t3 = t2 + 300;
    const t4 = t3 + 300;
    const makeNvr = (online: boolean | null) => ({
      device_name: 'NVR-1',
      model: 'DS-7608',
      firmware_version: '4.0',
      uptime_sec: 1000,
      memory_used_mb: 100,
      memory_avail_mb: 900,
      mem_used_pct: 10,
      hdd: { status: 'ok', capacity_mb: 1000, free_mb: 500, drives: [] },
      cameras:
        online === null
          ? []
          : [
              {
                id: '1',
                label: 'Cam 1',
                name: 'Cam 1',
                ip: '192.168.88.60',
                protocol: 'HIKVISION',
                port: 8000,
                online
              }
            ],
      cameras_online: online ? 1 : 0,
      cameras_total: online === null ? 0 : 1
    });

    state.s = {
      ...state.s,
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
    state.nvrResults.set('192.168.88.34', { data: makeNvr(true), lastErr: null });
    state.rebuildTopology(t1);
    const camId = state.topologyPayload.nodes.find((n) => n.type === 'camera')?.id ?? '';
    expect(camId).toBeTruthy();

    // Camera disappears at t2 -> recorded in offline_nodes
    state.nvrResults.set('192.168.88.34', { data: makeNvr(null), lastErr: null });
    state.rebuildTopology(t2);
    expect(db.getOfflineNodes().get(camId)?.last_online_ts).toBe(t1);
    expect(db.getOfflineNodes().get(camId)?.offline_since_ts).toBe(t2);

    // Camera reappears at t3 with status: 'down' -> remains in offline_nodes
    state.nvrResults.set('192.168.88.34', { data: makeNvr(false), lastErr: null });
    state.rebuildTopology(t3);
    expect(db.getOfflineNodes().get(camId)?.offline_since_ts).toBe(t2);

    // Camera comes back online at t4 -> cleared from offline_nodes
    state.nvrResults.set('192.168.88.34', { data: makeNvr(true), lastErr: null });
    state.rebuildTopology(t4);
    expect(db.getOfflineNodes().has(camId)).toBe(false);
  });

  it('suppresses child offline transition when parent disappears and records child at t3 when parent returns', () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 300;
    const t3 = t2 + 300;

    state.rebuildTopology(t1);
    const hostNode = state.topologyPayload.nodes.find((n) => n.mac === 'AA:BB:CC:00:00:50');
    const hostId = hostNode?.id ?? '';
    expect(hostId).toBeTruthy();

    const router = state.devices.get('router');
    const sw = state.devices.get('switch');
    expect(sw).toBeTruthy();

    // Both switch and host disappear at t2
    state.devices.delete('switch');
    if (router?.topo) router.topo.arp = [];
    state.rebuildTopology(t2);

    const afterT2 = db.getOfflineNodes();
    expect(afterT2.has('switch')).toBe(true);
    expect(afterT2.has(hostId)).toBe(false);

    // Switch returns at t3, host is still absent -> host now transitions with real last_online_ts = t1
    if (sw?.topo) {
      sw.topo.fdb = [];
      state.devices.set('switch', sw);
    }
    if (router?.topo)
      router.topo.arp = [{ if_index: 1, ip: '192.168.88.2', mac: 'AA:BB:CC:00:00:02' }];
    state.rebuildTopology(t3);

    const afterT3 = db.getOfflineNodes();
    expect(afterT3.has('switch')).toBe(false);
    expect(afterT3.get(hostId)?.last_online_ts).toBe(t1);
    expect(afterT3.get(hostId)?.offline_since_ts).toBe(t3);
  });

  it('suppresses both stale switch and absent child from offline_nodes', () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 300;

    state.rebuildTopology(t1);
    const hostNode = state.topologyPayload.nodes.find((n) => n.mac === 'AA:BB:CC:00:00:50');
    const hostId = hostNode?.id ?? '';
    expect(hostId).toBeTruthy();

    const router = state.devices.get('router');
    const sw = state.devices.get('switch');
    if (sw) {
      sw.miss_count = 5;
      if (sw.topo) sw.topo.fdb = [];
    }
    if (router?.topo)
      router.topo.arp = [{ if_index: 1, ip: '192.168.88.2', mac: 'AA:BB:CC:00:00:02' }];

    state.rebuildTopology(t2);
    const off = db.getOfflineNodes();
    expect(off.has('switch')).toBe(false);
    expect(off.has(hostId)).toBe(false);
  });

  it('evicts suppressed orphaned child once retired parent is no longer tracked', async () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 300;
    const t3 = t2 + 73 * 3600;

    state.rebuildTopology(t1);
    const hostNode = state.topologyPayload.nodes.find((n) => n.mac === 'AA:BB:CC:00:00:50');
    const hostId = hostNode?.id ?? '';
    expect(hostId).toBeTruthy();

    const router = state.devices.get('router');
    state.devices.delete('switch');
    if (router?.topo) router.topo.arp = [];
    state.rebuildTopology(t2);
    expect(db.getOfflineNodes().has('switch')).toBe(true);
    expect(db.getOfflineNodes().has(hostId)).toBe(false);

    // Expire parent from offline_nodes via public daily cleanup seam after 72h
    await state.runDailyCleanup(t3);
    state.rebuildTopology(t3, []);
    expect(db.getOfflineNodes().has('switch')).toBe(false);
    expect(db.getOfflineNodes().has(hostId)).toBe(false);
  });

  it('records offline_nodes for critical nodes so they stay retained without pruning', () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 300;

    state.rebuildTopology(t1);
    const hostNode = state.topologyPayload.nodes.find((n) => n.mac === 'AA:BB:CC:00:00:50');
    const hostId = hostNode?.id ?? '';
    expect(hostId).toBeTruthy();
    state.setNodeState(hostId, false, 'critical');

    const router = state.devices.get('router');
    const sw = state.devices.get('switch');
    if (router?.topo)
      router.topo.arp = [{ if_index: 1, ip: '192.168.88.2', mac: 'AA:BB:CC:00:00:02' }];
    if (sw?.topo) sw.topo.fdb = [];

    state.rebuildTopology(t2);
    expect(db.getOfflineNodes().has(hostId)).toBe(true);
    state.rebuildTopology(t2 + 1);
    expect(state.topologyPayload.nodes.find((n) => n.id === hostId)?.source).toBe(
      'critical_retained'
    );
  });

  it('transitions offline critical node to offline_retained with fresh 72h timer on unpin or ignored', async () => {
    const { state, db } = createOfflineTestState();
    const t1 = 1_700_000_000;
    const t2 = t1 + 100 * 3600;

    state.rebuildTopology(t1);
    const hostNode = state.topologyPayload.nodes.find((n) => n.mac === 'AA:BB:CC:00:00:50');
    const hostId = hostNode?.id ?? '';
    expect(hostId).toBeTruthy();

    state.setNodeState(hostId, false, 'critical');
    const router = state.devices.get('router');
    const sw = state.devices.get('switch');
    if (router?.topo)
      router.topo.arp = [{ if_index: 1, ip: '192.168.88.2', mac: 'AA:BB:CC:00:00:02' }];
    if (sw?.topo) sw.topo.fdb = [];

    // Even with a stale pre-existing offline_nodes row, cleanup must never delete a critical node
    db.recordOfflineNode({
      node_id: hostId,
      name: 'Stale-Critical',
      node_type: 'host',
      ip: '192.168.88.50',
      mac: 'AA:BB:CC:00:00:50',
      vendor: null,
      parent_id: 'switch',
      parent_label: 'Port1',
      last_band: null,
      last_online_ts: t1,
      offline_since_ts: t1 - 200 * 3600
    });
    state.reloadPersistedState();
    await state.runDailyCleanup(t2);
    state.rebuildTopology(t2);
    expect(db.getOfflineNodes().has(hostId)).toBe(true);
    state.rebuildTopology(t2 + 1);
    expect(state.topologyPayload.nodes.find((n) => n.id === hostId)?.source).toBe(
      'critical_retained'
    );

    // Unpinning while offline transitions to offline_retained with reset offline_since_ts
    state.setNodeState(hostId, false, 'normal');
    const afterUnpin = state.topologyPayload.nodes.find((n) => n.id === hostId);
    expect(afterUnpin?.source).toBe('offline_retained');
    const offAfterUnpin = db.getOfflineNodes().get(hostId);
    expect(offAfterUnpin?.offline_since_ts).toBeGreaterThanOrEqual(t1);

    // Stays visible before 72h elapses
    const before72h = (offAfterUnpin?.offline_since_ts ?? t2) + 71 * 3600;
    await state.runDailyCleanup(before72h);
    state.rebuildTopology(before72h);
    expect(db.getOfflineNodes().has(hostId)).toBe(true);

    // Re-save then switch to ignored while offline (saved nodes never expire)
    state.setNodeState(hostId, true, 'ignored');
    const afterIgnore = state.topologyPayload.nodes.find((n) => n.id === hostId);
    expect(afterIgnore?.source).toBe('offline_retained');
    expect(afterIgnore?.alert_mode).toBe('ignored');

    // Unsaving resets to normal and starts fresh 72h timer; past 72h prunes it
    state.setNodeState(hostId, false, 'normal');
    const farPast = (db.getOfflineNodes().get(hostId)?.offline_since_ts ?? t2) + 73 * 3600;
    await state.runDailyCleanup(farPast);
    state.rebuildTopology(farPast);
    expect(db.getOfflineNodes().has(hostId)).toBe(false);
  });

  it('keeps critical offline nodes retained even when OFFLINE_RETENTION_HOURS is 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crit-ret0-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const settings = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      DB_PATH: dbPath,
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      OFFLINE_RETENTION_HOURS: '0'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();
    openDbs.push(db);
    const state = new BridgeState(
      settings,
      db,
      { probeDevice: vi.fn(), probeHostSnmpv3: vi.fn() } as unknown as SnmpClient,
      { poll: vi.fn(), shutdown: vi.fn() }
    );
    const t1 = 1_700_000_000;
    db.setNodeState('host:crit-zero', false, 'critical', t1);
    db.recordOfflineNode({
      node_id: 'host:crit-zero',
      name: 'Crit-Zero',
      node_type: 'host',
      ip: '192.168.88.222',
      mac: 'AA:BB:CC:00:00:77',
      vendor: null,
      parent_id: null,
      parent_label: null,
      last_band: null,
      last_online_ts: t1,
      offline_since_ts: t1
    });
    state.reloadPersistedState();
    await state.runDailyCleanup(t1 + 365 * 24 * 3600);
    state.rebuildTopology(t1 + 365 * 24 * 3600);
    expect(state.topologyPayload.nodes.find((n) => n.id === 'host:crit-zero')?.source).toBe(
      'critical_retained'
    );
  });

  it('never downgrades an existing router to switch during refreshDeviceIdentities', async () => {
    const probeMock = vi.fn(async () => ({
      ip: '192.168.88.1',
      version: '3' as const,
      sys_name: 'MikroTik-Franco',
      sys_descr: 'RouterOS C53UiG+5HPaxD2HPaxD 7.25.3',
      l3_forwarder: true,
      l2_bridge: true,
      has_default_route: false,
      default_route_known: false,
      is_mikrotik: true,
      role: 'switch' as const,
      engine_id: null,
      bridge_mac: null
    }));
    const { state } = createOfflineTestState({
      probeDevice: probeMock
    });

    await state.refreshDeviceIdentities();
    expect(state.devices.get('router')?.role).toBe('router');

    // Even if a subsequent probe claims default_route_known=true, only deletion resets a router
    probeMock.mockResolvedValueOnce({
      ip: '192.168.88.1',
      version: '3',
      sys_name: 'MikroTik-Franco',
      sys_descr: 'RouterOS C53UiG+5HPaxD2HPaxD 7.25.3',
      l3_forwarder: true,
      l2_bridge: true,
      has_default_route: false,
      default_route_known: true,
      is_mikrotik: true,
      role: 'switch',
      engine_id: null,
      bridge_mac: null
    });
    await state.refreshDeviceIdentities();
    expect(state.devices.get('router')?.role).toBe('router');
  });

  it('defers newly discovered bridged L3 forwarder when default_route_known is false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'poller-disc-defer-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    openDbs.push(db);
    const settings = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: join(dir, 'metrics.db'),
      LAN_CIDR: '192.168.88.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'true',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const probeMock = vi.fn(async () => ({
      ip: '192.168.88.99',
      version: '3' as const,
      sys_name: 'Bridged-Router',
      sys_descr: 'RouterOS C53UiG+5HPaxD2HPaxD 7.25.3',
      l3_forwarder: true,
      l2_bridge: true,
      has_default_route: false,
      default_route_known: false,
      is_mikrotik: true,
      role: 'switch' as const,
      engine_id: null,
      bridge_mac: null
    }));
    const state = new BridgeState(
      settings,
      db,
      { probeDevice: probeMock, probeHostSnmpv3: vi.fn(async () => null) } as unknown as SnmpClient,
      { poll: vi.fn(), shutdown: vi.fn(async () => {}) }
    );
    state.devices.set('router', {
      id: 'router',
      ip: '192.168.88.1',
      name: 'Router',
      role: 'router',
      version: '3',
      sys_descr: '',
      macs: new Set(['AA:BB:CC:00:00:01']),
      metrics: null,
      topo: {
        arp: [{ if_index: 1, ip: '192.168.88.99', mac: 'AA:BB:CC:00:00:99' }],
        router_macs: ['AA:BB:CC:00:00:01'],
        default_wan_if_indices: []
      },
      last_ok_ts: 1000,
      miss_count: 0
    });

    await state.discoverDevicesOnce();
    expect(probeMock).toHaveBeenCalledWith('192.168.88.99');
    expect(state.devices.has('switch:192.168.88.99')).toBe(false);
    expect(state.devices.has('router:192.168.88.99')).toBe(false);
    expect(
      (state as unknown as { negCache: Map<string, unknown> }).negCache.has('192.168.88.99')
    ).toBe(false);
  });

  it('retains transient local ARP entries within sticky TTL and expires them afterwards', () => {
    const { state } = createOfflineTestState();
    const t0 = 1_700_000_000;
    const hvMac = 'AC:16:2D:8A:F3:61';
    let currentLocalArp: Array<{ readonly ip: string; readonly mac: string }> = [
      { ip: '192.168.1.176', mac: hvMac }
    ];
    state.setLocalArpReader(() => currentLocalArp);

    state.rebuildTopology(t0);
    expect(state.topologyPayload.nodes.find((n) => n.id === `dev:${hvMac}`)?.source).toBe(
      'arp_fallback'
    );

    // Transient empty local ARP (e.g. STALE neighbor expiration) within 600s keeps live node
    currentLocalArp = [];
    state.rebuildTopology(t0 + 300);
    expect(state.topologyPayload.nodes.find((n) => n.id === `dev:${hvMac}`)?.source).toBe(
      'arp_fallback'
    );

    // Past 600s TTL, expired local ARP entry is pruned
    state.rebuildTopology(t0 + 601);
    expect(state.topologyPayload.nodes.find((n) => n.id === `dev:${hvMac}`)).toBeUndefined();
  });

  it('warm-seeds hostSnmpStats and sticky local ARP from snapshot so hypervisors stay promoted during startup scans', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poller-warm-hv-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    openDbs.push(db);
    const settings = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: join(dir, 'metrics.db'),
      LAN_CIDRS: '192.168.1.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.1.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const hvMac = 'AC:16:2D:8A:F3:61';
    const vmMac = '00:50:56:86:A1:27';
    const mockSnmp = { probeHostSnmpv3: vi.fn(async () => null) } as unknown as SnmpClient;
    const state1 = new BridgeState(settings, db, mockSnmp, {
      poll: vi.fn(),
      shutdown: vi.fn(async () => {})
    });
    state1.devices.set('router', {
      id: 'router',
      ip: '192.168.1.1',
      name: 'Router',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: {
        interfaces: [
          {
            if_index: 16,
            name: 'ETHER-10-LAN',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [{ if_index: 16, ip: '192.168.1.178', mac: vmMac }],
        fdb: [
          { mac: hvMac, bridge_port: 8, if_index: 16, status: 3 },
          { mac: vmMac, bridge_port: 8, if_index: 16, status: 3 }
        ],
        router_macs: ['D0:EA:11:36:68:73'],
        default_wan_if_indices: []
      },
      last_ok_ts: 1_700_000_000,
      miss_count: 0
    });
    state1.hostSnmpStats.set('192.168.1.176', {
      cpu_pct: 4,
      mem_used_pct: 60,
      storage: [{ name: '/vmfs/volumes/ds1', used_pct: 50 }]
    });
    state1.setLocalArpReader(() => [{ ip: '192.168.1.176', mac: hvMac }]);
    state1.rebuildTopology(1_700_000_000);
    state1.flushSnapshot();

    // Simulate restart where local ARP and SNMP discovery haven't completed yet
    const state2 = new BridgeState(settings, db, mockSnmp, {
      poll: vi.fn(),
      shutdown: vi.fn(async () => {})
    });
    state2.setLocalArpReader(() => []);
    expect(state2.loadSnapshotFromDb()).toBe(true);
    state2.rebuildTopology();

    const hv = state2.topologyPayload.nodes.find((n) => n.id === `dev:${hvMac}`);
    expect(hv?.is_hypervisor).toBe(true);
    expect(hv?.ip).toBe('192.168.1.176');
    const vmLink = state2.topologyPayload.links.find((l) => l.target === `dev:${vmMac}`);
    expect(vmLink?.source).toBe(`dev:${hvMac}`);
  });

  it('persists non-stale EasyMesh AP CPU/RAM samples into SQLite device_samples on collectWifiOnce', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-history-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    const settings = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: join(dir, 'metrics.db'),
      LAN_CIDRS: '192.168.88.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'true',
      TPLINK_HOST: '192.168.88.3',
      TPLINK_PASSWORD: 'pw',
      NVR_ENABLED: 'false'
    });
    const mockSnmp = {
      setup: vi.fn(),
      cleanup: vi.fn(),
      probeDevice: vi.fn(async () => null),
      collectRouterMetrics: vi.fn(),
      collectRouterTopo: vi.fn(),
      collectSwitchMetrics: vi.fn(),
      collectSwitchTopo: vi.fn(),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null),
      clearHwInventoryCache: vi.fn()
    } as unknown as SnmpClient;
    const poll = vi.fn().mockResolvedValueOnce({
      aps: [
        {
          name: 'Archer BE400',
          mac: '68:7F:F0:6B:3E:0C',
          ip: '192.168.88.3',
          cpu_pct: 14,
          mem_used_pct: 50
        },
        {
          name: 'Empty AP',
          mac: '68:7F:F0:00:00:01',
          ip: '192.168.88.9',
          cpu_pct: null,
          mem_used_pct: null
        }
      ],
      clients: [],
      stale: false
    });
    poll.mockResolvedValueOnce({
      aps: [
        {
          name: 'Archer BE400',
          mac: '68:7F:F0:6B:3E:0C',
          ip: '192.168.88.3',
          cpu_pct: 99,
          mem_used_pct: 99
        }
      ],
      clients: [],
      stale: true
    });

    const state = new BridgeState(settings, db, mockSnmp, {
      poll,
      shutdown: vi.fn(async () => {})
    });
    try {
      await state.collectWifiOnce();
      await state.collectWifiOnce();

      const hist = db.getHistory(24, []);
      const apSamples = hist.devices.get('ap:68:7F:F0:6B:3E:0C') ?? [];
      expect(apSamples).toHaveLength(1);
      expect(apSamples[0]?.cpu_pct_avg).toBe(14);
      expect(apSamples[0]?.mem_used_pct_avg).toBe(50);
      expect(hist.devices.has('ap:68:7F:F0:00:00:01')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('refreshes managed device identities periodically on discoveryTimer', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'poller-ident-timer-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const settings = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      LAN_CIDR: '192.168.88.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'true',
      SWITCH_HOST: '192.168.88.2',
      SWITCH_NAME: 'Old-Switch-Name',
      SWITCH_SNMP_COMMUNITY: 'pub',
      SNMP_DISCOVERY_ENABLED: 'true',
      SNMP_DISCOVERY_INTERVAL_SECONDS: '60',
      SNMP_METRICS_INTERVAL_SECONDS: '300',
      SNMP_TOPO_INTERVAL_SECONDS: '300',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();
    openDbs.push(db);

    let switchSysName = 'Old-Switch-Name';
    const mockSnmp = {
      setup: vi.fn(),
      cleanup: vi.fn(),
      probeDevice: vi.fn(async (ip: string) => {
        if (ip === '192.168.88.2') {
          return {
            role: 'switch' as const,
            version: '2c' as const,
            sys_name: switchSysName,
            sys_descr: 'CSS610-8G-2S+ SwOS v2.21',
            bridge_mac: '78:9A:18:2C:8D:6A',
            engine_id: null,
            l3_forwarder: false,
            l2_bridge: true,
            default_route_known: true
          };
        }
        return null;
      }),
      collectRouterMetrics: vi.fn(async () => ({
        uptime_sec: 1000,
        cpu_pct: 5,
        mem_used_pct: 20,
        temp_c: 40,
        fan_rpm: null,
        interfaces: []
      })),
      collectRouterTopo: vi.fn(async () => ({
        router_macs: ['48:8F:5A:B6:04:BF'],
        arp: [],
        default_wan_if_indices: []
      })),
      collectSwitchMetrics: vi.fn(async () => ({
        uptime_sec: 1000,
        temp_c: 35,
        fan_rpm: null,
        ports: []
      })),
      collectSwitchTopo: vi.fn(async () => ({
        bridge_mac: '78:9A:18:2C:8D:6A',
        serial_number: null,
        fdb: []
      })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null),
      clearHwInventoryCache: vi.fn()
    } as unknown as SnmpClient;

    const state = new BridgeState(settings, db, mockSnmp, {
      poll: vi.fn(async () => ({
        aps: [],
        clients: [],
        stale: true,
        error: null,
        last_ok_ts: null
      })),
      shutdown: vi.fn(async () => {})
    });
    try {
      state.start();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(state.getTopologyPayload().nodes.find((n) => n.id === 'switch')?.name).toBe(
        'Old-Switch-Name'
      );

      switchSysName = 'DES-IT-001192';
      await vi.advanceTimersByTimeAsync(60_000);

      expect(state.getTopologyPayload().nodes.find((n) => n.id === 'switch')?.name).toBe(
        'DES-IT-001192'
      );
    } finally {
      state.stop();
      vi.useRealTimers();
    }
  });
});
