import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { buildCriticalSnapshot, hasCriticalSnapshotChanged } from '../src/server/criticalNodes.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import type { LldpNeighbor } from '../src/server/snmpTypes.ts';
import { buildTopologyPayload, inferMultiDeviceTree } from '../src/server/topologyBuilder.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeSettings(dbPath: string, overrides: Record<string, string> = {}) {
  return loadSettings({
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    BRIDGE_DB_PATH: dbPath,
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    TPLINK_ENABLED: 'false',
    NVR_ENABLED: 'false',
    TOPOLOGY_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    ...overrides
  });
}

describe('server/topologyBuilder', () => {
  it('builds complete topology payload with routers, WAN, switch, hub, NVR, AP, and Wi-Fi clients', () => {
    const dir = mkdtempSync(join(tmpdir(), 'topo-build-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    const settings = makeSettings(join(dir, 'metrics.db'));
    const oui = new OuiResolver(db, '', 30, 5, false);

    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'MikroTik',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['AA:BB:CC:00:00:01']),
      metrics: {
        cpu_pct: 10,
        mem_used_pct: 30,
        interfaces: [
          {
            if_index: 1,
            name: 'ether1-WAN',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 100,
            out_octets: 200,
            rx_mbps: 5,
            tx_mbps: 2
          }
        ]
      },
      topo: { default_wan_if_indices: [1], router_macs: ['AA:BB:CC:00:00:01'] },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'switch',
      ip: '192.168.88.2',
      name: 'CoreSwitch',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(['AA:BB:CC:00:00:02']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'Port1',
            label: 'Port1',
            display: 'Port1 (Uplink)',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        fdb: [
          { mac: 'AA:BB:CC:00:00:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '02:11:22:33:44:01', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '02:11:22:33:44:02', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '02:11:22:33:44:03', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '02:11:22:33:44:04', bridge_port: 2, if_index: 2, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const devices = new Map<string, ManagedDevice>([
      ['router', router],
      ['switch', sw]
    ]);
    const { payload, etag } = buildTopologyPayload({
      settings,
      devices,
      lldpById: new Map(),
      lastParents: new Map(),
      oui,
      nvrData: {
        device_name: 'NVR',
        model: 'DS-7608',
        firmware_version: '4.0',
        uptime_sec: 1000,
        mem_used_pct: 50,
        memory_used_mb: 512,
        memory_avail_mb: 512,
        hdd: {
          status: 'ok',
          capacity_mb: 4000000,
          free_mb: 2000000,
          temp_c: 40,
          drives: [
            {
              id: '1',
              status: 'ok',
              capacity_mb: 4000000,
              free_mb: 2000000,
              property: 'RW',
              smart_status: 'ok',
              temp_c: 40
            }
          ]
        },
        cameras: [
          {
            id: '1',
            label: 'D1',
            name: 'Front',
            ip: '192.168.88.50',
            protocol: 'HIK',
            port: 8000,
            online: true
          }
        ],
        cameras_online: 1,
        cameras_total: 1
      },
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            name: 'Archer',
            model: 'AX55',
            mac: 'AA:BB:CC:00:00:10',
            ip: '192.168.88.10',
            cpu_pct: 12,
            mem_used_pct: 40
          }
        ],
        clients: [
          {
            mac: 'AA:BB:CC:00:00:99',
            ip: '192.168.88.99',
            hostname: 'Phone',
            band: '5G',
            rssi: -60
          }
        ],
        stale: false
      },
      dhcpLeases: new Map([
        [
          'AA:BB:CC:00:00:99',
          { ip: '192.168.88.99', hostname: 'phone', comment: 'MyPhone', status: 'bound' }
        ]
      ])
    });

    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(payload.nodes.some((n) => n.type === 'wan')).toBe(true);
    expect(payload.nodes.some((n) => n.type === 'hub')).toBe(true);
    expect(payload.nodes.some((n) => n.type === 'nvr')).toBe(true);
    expect(payload.nodes.some((n) => n.type === 'camera')).toBe(true);
    expect(payload.nodes.some((n) => n.type === 'ap')).toBe(true);
    expect(payload.nodes.some((n) => n.type === 'wifi_client' && n.name === 'MyPhone')).toBe(true);
    db.close();
  });

  it('infers multi-device tree via LLDP, FDB, and cached parent fallback', () => {
    const r1 = {
      id: 'r1',
      ip: '192.168.88.1',
      name: 'Router',
      macs: ['AA:BB:CC:00:00:01'],
      topo: { default_wan_if_indices: [1] }
    };
    const sw1 = {
      id: 'sw1',
      ip: '192.168.88.2',
      name: 'Sw1',
      macs: ['AA:BB:CC:00:00:02'],
      metrics: { ports: [{ if_index: 1, display: 'Port1', speed_mbps: 1000 }] },
      topo: { fdb: [{ mac: 'AA:BB:CC:00:00:03', if_index: 1 }] }
    };
    const sw2 = {
      id: 'sw2',
      ip: '192.168.88.3',
      name: 'Sw2',
      macs: ['AA:BB:CC:00:00:03']
    };
    const sw3 = {
      id: 'sw3',
      ip: '192.168.88.4',
      name: 'Sw3',
      macs: ['AA:BB:CC:00:00:04']
    };
    const lldpById = new Map([
      [
        'r1',
        [
          {
            local_port_num: 2,
            local_port: 'ether2',
            rem_chassis_mac: 'AA:BB:CC:00:00:02',
            rem_sys_name: 'Sw1',
            rem_port_id: 'Port1'
          }
        ]
      ]
    ]);
    const lastParents = new Map<string, readonly [string, string | null, string | null]>([
      ['sw3', ['sw1', 'Port3', null]]
    ]);
    const { parentMap, depthMap } = inferMultiDeviceTree(
      [r1],
      [sw1, sw2, sw3],
      lldpById,
      lastParents
    );
    expect(parentMap.get('sw1')?.[0]).toBe('r1');
    expect(parentMap.get('sw2')?.[0]).toBe('sw1');
    expect(parentMap.get('sw3')?.[0]).toBe('sw1');
    expect(parentMap.get('sw3')?.[3]).toBe('cached');
    expect(depthMap.get('r1')).toBe(0);
    expect(depthMap.get('sw1')).toBe(1);
    expect(depthMap.get('sw2')).toBe(2);
    expect(depthMap.get('sw3')).toBe(2);
  });
});

describe('server/main all endpoints', () => {
  it('serves health, all /api/* GET routes, /topology/* routes, ETag 304, prefs PUT/GET, and 404/405', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'main-all-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const settings = makeSettings(dbPath);
    const db = new MetricsDB(dbPath, 7);
    db.open();
    const snmp = new SnmpClient(settings);
    const tplink = new TplinkClient(settings);
    const state = new BridgeState(settings, db, snmp, tplink);
    state.rebuildTopology();

    const server = createAppServer(settings, state);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${String(port)}`;
    const apiHeaders = { 'x-api-key': settings.apiKey };

    expect((await fetch(`${base}/health`)).status).toBe(200);
    for (const ep of [
      '/api/router',
      '/api/switch',
      '/api/routers',
      '/api/switches',
      '/api/wifi',
      '/api/nvr',
      '/api/topology',
      '/api/history?hours=12'
    ]) {
      const res = await fetch(`${base}${ep}`, { headers: apiHeaders });
      expect(res.status).toBe(200);
    }
    expect((await fetch(`${base}/api/nope`, { headers: apiHeaders })).status).toBe(404);
    expect(
      (await fetch(`${base}/api/router`, { method: 'POST', headers: apiHeaders })).status
    ).toBe(405);

    const dataRes = await fetch(`${base}/topology/data`);
    expect(dataRes.status).toBe(200);
    const etag = dataRes.headers.get('ETag') ?? '';
    expect(etag.length).toBeGreaterThan(2);
    const notMod = await fetch(`${base}/topology/data`, { headers: { 'If-None-Match': etag } });
    expect(notMod.status).toBe(304);

    const putPrefs = await fetch(`${base}/topology/prefs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expand_all_hosts: true })
    });
    expect(putPrefs.status).toBe(200);
    const getPrefs = await fetch(`${base}/topology/prefs`);
    await expect(getPrefs.json()).resolves.toEqual({ expand_all_hosts: true });

    expect((await fetch(`${base}/topology/history?hours=6`)).status).toBe(200);
    expect((await fetch(`${base}/topology/unknown`)).status).toBe(404);
    expect((await fetch(`${base}/unknown-root`)).status).toBe(404);

    // Critical node API validation and persistence
    const badJson = await fetch(`${base}/topology/node-critical`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{bad'
    });
    expect(badJson.status).toBe(400);

    const badBody = await fetch(`${base}/topology/node-critical`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '', critical: 'yes' })
    });
    expect(badBody.status).toBe(400);

    const badOrigin = await fetch(`${base}/topology/node-critical`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ id: 'host:aa:bb', critical: true })
    });
    expect(badOrigin.status).toBe(403);

    const unknownNode = await fetch(`${base}/topology/node-critical`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:does-not-exist', critical: true })
    });
    expect(unknownNode.status).toBe(404);
    expect(db.getNodeOverrides().get('host:does-not-exist')).toBeUndefined();
    expect(() => state.rebuildTopology()).not.toThrow();

    db.upsertNodeOverride('host:aa:bb', 'Servidor Critico', 'server', 'rack A', 100);
    const setCrit = await fetch(`${base}/topology/node-critical`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', critical: true })
    });
    expect(setCrit.status).toBe(200);
    expect(setCrit.headers.get('ETag')).toBeTruthy();
    const savedOv = db.getNodeOverrides().get('host:aa:bb');
    expect(savedOv?.critical).toBe(true);
    expect(savedOv?.display_name).toBe('Servidor Critico');
    expect(savedOv?.node_kind).toBe('server');
    expect(savedOv?.notes).toBe('rack A');

    // Legacy DB fixture migration (table without critical or last_* columns) run twice
    const legacyPath = join(mkdtempSync(join(tmpdir(), 'sb-legacy-')), 'metrics.sqlite');
    const rawLegacy = new Database(legacyPath);
    rawLegacy.exec(`CREATE TABLE node_overrides (
      node_id TEXT PRIMARY KEY,
      display_name TEXT,
      node_kind TEXT,
      notes TEXT,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO node_overrides (node_id, display_name, node_kind, notes, updated_at)
    VALUES ('host:leg', 'Legacy Host', 'server', 'keep me', 1);`);
    rawLegacy.close();
    const mig1 = new MetricsDB(legacyPath, 30);
    mig1.open();
    mig1.close();
    const mig2 = new MetricsDB(legacyPath, 30);
    mig2.open();
    expect(mig2.getNodeOverrides().get('host:leg')).toMatchObject({
      display_name: 'Legacy Host',
      node_kind: 'server',
      notes: 'keep me',
      critical: false
    });
    mig2.close();

    // Retained offline critical node keeps parent link and drops volatile metrics
    const savedOvWithSnap = db.setNodeCritical('host:aa:bb', true, {
      last_name: 'Srv Real',
      last_type: 'host',
      last_ip: '192.168.88.55',
      last_mac: 'aa:bb:00:00:00:55',
      last_parent_id: 'r1',
      last_parent_label: 'ether2',
      last_seen_ts: 200
    });
    expect(savedOvWithSnap.last_parent_id).toBe('r1');
    const retainedPayload = buildTopologyPayload({
      settings,
      devices: new Map([
        [
          'r1',
          {
            id: 'r1',
            ip: '192.168.88.1',
            name: 'Router',
            role: 'router',
            version: '3',
            sys_descr: '',
            macs: new Set(),
            metrics: null,
            topo: null,
            last_ok_ts: 200,
            miss_count: 0
          }
        ]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(db, '', 30, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeOverrides: db.getNodeOverrides()
    }).payload;
    const retainedNode = retainedPayload.nodes.find((n) => n.id === 'host:aa:bb');
    expect(retainedNode).toMatchObject({
      id: 'host:aa:bb',
      name: 'Servidor Critico',
      status: 'down',
      critical: true
    });
    expect(retainedNode?.cpu_pct).toBeUndefined();
    expect(retainedNode?.temp_c).toBeUndefined();
    expect(retainedNode?.fan_rpm).toBeUndefined();
    expect(retainedPayload.links.find((l) => l.target === 'host:aa:bb')).toMatchObject({
      source: 'r1',
      target: 'host:aa:bb',
      label: 'ether2',
      status: 'down'
    });

    // Unmarking clears persisted snapshot columns while preserving display_name/notes
    const cleared = db.setNodeCritical('host:aa:bb', false);
    expect(cleared.critical).toBe(false);
    expect(cleared.last_name).toBeNull();
    expect(cleared.last_parent_id).toBeNull();
    expect(cleared.display_name).toBe('Servidor Critico');
    expect(cleared.notes).toBe('rack A');

    // Node alias API: validation, persistence, clearing, and no orphan rows
    expect(db.setNodeAlias('host:never-existed', null)).toBeNull();
    expect(db.getNodeOverrides().get('host:never-existed')).toBeUndefined();
    expect(() => db.setNodeAlias('host:aa:bb', 'bad\nname')).toThrow(/control characters/i);

    const badAliasType = await fetch(`${base}/topology/node-alias`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', alias: 123 })
    });
    expect(badAliasType.status).toBe(400);

    const badAliasCtrl = await fetch(`${base}/topology/node-alias`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', alias: '  bad\t' })
    });
    expect(badAliasCtrl.status).toBe(400);

    const unknownAlias = await fetch(`${base}/topology/node-alias`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:nope', alias: 'Nope' })
    });
    expect(unknownAlias.status).toBe(404);

    const saveAliasRes = await fetch(`${base}/topology/node-alias`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', alias: '  Alias Nuevo  ' })
    });
    expect(saveAliasRes.status).toBe(200);
    expect(saveAliasRes.headers.get('ETag')).toBeTruthy();
    expect(db.getNodeOverrides().get('host:aa:bb')?.display_name).toBe('Alias Nuevo');
    expect(db.getNodeOverrides().get('host:aa:bb')?.notes).toBe('rack A');

    // pushNode applies custom_name/real_name across router, ap, camera too
    const multiAliasPayload = buildTopologyPayload({
      settings,
      devices: new Map([
        [
          'r1',
          {
            id: 'r1',
            ip: '192.168.88.1',
            name: 'MikroTik-Core',
            role: 'router',
            version: '3',
            sys_descr: '',
            macs: new Set(),
            metrics: null,
            topo: null,
            last_ok_ts: 200,
            miss_count: 0
          }
        ]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(db, '', 30, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeOverrides: new Map([
        [
          'r1',
          {
            node_id: 'r1',
            display_name: 'Router Principal',
            node_kind: null,
            icon_kind: null,
            hypervisor_name: null,
            notes: null,
            updated_at: 200,
            critical: true,
            ignore_alerts: false,
            last_name: null,
            last_type: null,
            last_ip: null,
            last_mac: null,
            last_parent_id: null,
            last_parent_label: null,
            last_seen_ts: null
          }
        ]
      ]),
      discovery: { active: true, done: 3, total: 10 }
    }).payload;
    const rNode = multiAliasPayload.nodes.find((n) => n.id === 'r1');
    expect(rNode).toMatchObject({
      name: 'Router Principal',
      custom_name: 'Router Principal',
      real_name: 'MikroTik-Core',
      critical: true
    });
    expect(multiAliasPayload.collectors?.discovery).toEqual({
      active: true,
      done: 3,
      total: 10
    });

    // ignore_alerts API: validation, mutual exclusivity with critical, and persistence
    const badIgnore = await fetch(`${base}/topology/node-ignore-alerts`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', ignore_alerts: 'yes' })
    });
    expect(badIgnore.status).toBe(400);

    const unknownIgnore = await fetch(`${base}/topology/node-ignore-alerts`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:does-not-exist', ignore_alerts: true })
    });
    expect(unknownIgnore.status).toBe(404);

    db.setNodeCritical('host:aa:bb', true, {
      last_name: 'Srv Real',
      last_type: 'host',
      last_ip: '192.168.88.55',
      last_mac: 'aa:bb:00:00:00:55',
      last_parent_id: 'r1',
      last_parent_label: 'ether2',
      last_seen_ts: 200
    });
    const setIgnore = await fetch(`${base}/topology/node-ignore-alerts`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', ignore_alerts: true })
    });
    expect(setIgnore.status).toBe(200);
    const ignoredOv = db.getNodeOverrides().get('host:aa:bb');
    expect(ignoredOv?.ignore_alerts).toBe(true);
    expect(ignoredOv?.critical).toBe(false);
    expect(ignoredOv?.last_name).toBeNull();
    expect(ignoredOv?.display_name).toBe('Alias Nuevo');

    // icon_kind API: validation, preservation of existing overrides (including node_kind), and null reset
    const badIconEmpty = await fetch(`${base}/topology/icon-kind`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', icon_kind: '' })
    });
    expect(badIconEmpty.status).toBe(400);

    const badIconUnknown = await fetch(`${base}/topology/icon-kind`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', icon_kind: 'toaster' })
    });
    expect(badIconUnknown.status).toBe(400);

    const missingNodeIcon = await fetch(`${base}/topology/icon-kind`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:does-not-exist', icon_kind: 'printer' })
    });
    expect(missingNodeIcon.status).toBe(404);

    const setIcon = await fetch(`${base}/topology/icon-kind`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', icon_kind: 'printer' })
    });
    expect(setIcon.status).toBe(200);
    expect(setIcon.headers.get('ETag')).toBeTruthy();
    const iconOv = db.getNodeOverrides().get('host:aa:bb');
    expect(iconOv?.icon_kind).toBe('printer');
    expect(iconOv?.display_name).toBe('Alias Nuevo');
    expect(iconOv?.ignore_alerts).toBe(true);

    const resetIcon = await fetch(`${base}/topology/icon-kind`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'host:aa:bb', icon_kind: null })
    });
    expect(resetIcon.status).toBe(200);
    expect(db.getNodeOverrides().get('host:aa:bb')?.icon_kind).toBeNull();
    expect(db.getNodeOverrides().get('host:aa:bb')?.display_name).toBe('Alias Nuevo');

    const disabledPoll = await tplink.poll();
    expect(disabledPoll.aps).toEqual([]);
    await tplink.shutdown();
    db.close();
  });
});

describe('server/criticalNodes', () => {
  it('builds snapshots with real_name preference and null fallbacks', () => {
    const snapWithLink = buildCriticalSnapshot(
      {
        id: 'host:1',
        name: 'AliasName',
        real_name: 'RealHost',
        type: 'host',
        status: 'up',
        ip: '192.168.88.10',
        mac: 'aa:bb:cc:dd:ee:01'
      },
      { source: 'r1', target: 'host:1', label: 'ether2', status: 'up' },
      500
    );
    expect(snapWithLink).toEqual({
      last_name: 'RealHost',
      last_type: 'host',
      last_ip: '192.168.88.10',
      last_mac: 'aa:bb:cc:dd:ee:01',
      last_parent_id: 'r1',
      last_parent_label: 'ether2',
      last_seen_ts: 500
    });

    const snapNoLink = buildCriticalSnapshot(
      { id: 'host:2', name: 'OnlyName', type: 'switch', status: 'up' },
      undefined,
      600
    );
    expect(snapNoLink).toEqual({
      last_name: 'OnlyName',
      last_type: 'switch',
      last_ip: null,
      last_mac: null,
      last_parent_id: null,
      last_parent_label: null,
      last_seen_ts: 600
    });
  });

  it('detects changes across snapshot fields and ignores unchanged snapshots', () => {
    const baseOv = {
      node_id: 'host:1',
      display_name: null,
      node_kind: null,
      icon_kind: null,
      hypervisor_name: null,
      notes: null,
      updated_at: 100,
      critical: true,
      ignore_alerts: false,
      last_name: 'RealHost',
      last_type: 'host',
      last_ip: '192.168.88.10',
      last_mac: 'aa:bb:cc:dd:ee:01',
      last_parent_id: 'r1',
      last_parent_label: 'ether2',
      last_seen_ts: 100
    };
    const sameSnap = {
      last_name: 'RealHost',
      last_type: 'host',
      last_ip: '192.168.88.10',
      last_mac: 'aa:bb:cc:dd:ee:01',
      last_parent_id: 'r1',
      last_parent_label: 'ether2',
      last_seen_ts: 999
    };
    expect(hasCriticalSnapshotChanged(sameSnap, baseOv)).toBe(false);
    expect(hasCriticalSnapshotChanged({ ...sameSnap, last_name: 'Renamed' }, baseOv)).toBe(true);
    expect(hasCriticalSnapshotChanged({ ...sameSnap, last_type: 'switch' }, baseOv)).toBe(true);
    expect(hasCriticalSnapshotChanged({ ...sameSnap, last_ip: '192.168.88.99' }, baseOv)).toBe(
      true
    );
    expect(hasCriticalSnapshotChanged({ ...sameSnap, last_mac: null }, baseOv)).toBe(true);
    expect(hasCriticalSnapshotChanged({ ...sameSnap, last_parent_id: 'sw1' }, baseOv)).toBe(true);
    expect(hasCriticalSnapshotChanged({ ...sameSnap, last_parent_label: 'Port3' }, baseOv)).toBe(
      true
    );
  });
});

describe('server/topologyBuilder regressions', () => {
  const mkPort = (if_index: number, label: string) => ({
    if_index,
    port: label,
    label,
    display: label,
    status: 'up' as const,
    speed_mbps: 1000,
    rx_mbps: 0,
    tx_mbps: 0,
    in_octets: 0,
    out_octets: 0,
    in_errors: 0,
    out_errors: 0
  });

  it('anchors direct router uplinks before inter-switch candidates to prevent detached islands', () => {
    const router: ManagedDevice = {
      id: 'router:192.168.0.1',
      ip: '192.168.0.1',
      name: 'ADMINISTRACION',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['00:11:22:33:44:01']),
      metrics: { ports: [mkPort(1, 'SFP1')] },
      topo: {
        fdb: [{ mac: '00:11:22:33:44:02', bridge_port: 1, if_index: 1, status: 3 }],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };
    const core: ManagedDevice = {
      id: 'switch:192.168.1.171',
      ip: '192.168.1.171',
      name: 'DC-CORE-000973',
      role: 'switch',
      version: '3',
      sys_descr: 'CRS',
      macs: new Set(['00:11:22:33:44:02']),
      metrics: { ports: [mkPort(1, 'Port1'), mkPort(2, 'Port2')] },
      topo: {
        fdb: [
          { mac: '00:11:22:33:44:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '00:11:22:33:44:03', bridge_port: 2, if_index: 2, status: 3 }
        ],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };
    const access: ManagedDevice = {
      id: 'switch:192.168.1.168',
      ip: '192.168.1.168',
      name: 'USUARIOS-001191',
      role: 'switch',
      version: '3',
      sys_descr: 'CSS',
      macs: new Set(['00:11:22:33:44:03']),
      metrics: { ports: [mkPort(1, 'Port1')] },
      topo: {
        fdb: [{ mac: '00:11:22:33:44:02', bridge_port: 1, if_index: 1, status: 3 }],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };

    const { parentMap, depthMap } = inferMultiDeviceTree(
      [router],
      [core, access],
      new Map(),
      new Map()
    );
    expect(parentMap.get(core.id)?.[0]).toBe(router.id);
    expect(parentMap.get(access.id)?.[0]).toBe(core.id);
    expect(depthMap.get(core.id)).toBe(1);
    expect(depthMap.get(access.id)).toBe(2);
  });

  it('does not flatten access switches directly onto the router when they only see router MAC on FDB', () => {
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMINISTRACION',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['00:11:22:33:44:01']),
      metrics: { ports: [mkPort(1, 'SFP1')] },
      topo: {
        fdb: [{ mac: '00:11:22:33:44:02', bridge_port: 1, if_index: 1, status: 3 }],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };
    const core: ManagedDevice = {
      id: 'switch',
      ip: '192.168.1.171',
      name: 'DC-CORE-000973',
      role: 'switch',
      version: '3',
      sys_descr: 'CRS',
      macs: new Set(['00:11:22:33:44:02']),
      metrics: { ports: [mkPort(1, 'Port1'), mkPort(2, 'Port2'), mkPort(3, 'Port3')] },
      topo: {
        fdb: [
          { mac: '00:11:22:33:44:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '00:11:22:33:44:03', bridge_port: 2, if_index: 2, status: 3 },
          { mac: '00:11:22:33:44:04', bridge_port: 3, if_index: 3, status: 3 }
        ],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };
    const accessA: ManagedDevice = {
      id: 'switch:192.168.1.168',
      ip: '192.168.1.168',
      name: 'USUARIOS-001191',
      role: 'switch',
      version: '3',
      sys_descr: 'CSS',
      macs: new Set(['00:11:22:33:44:03']),
      metrics: { ports: [mkPort(1, 'Port1')] },
      topo: {
        fdb: [
          { mac: '00:11:22:33:44:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '00:11:22:33:44:02', bridge_port: 1, if_index: 1, status: 3 }
        ],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };
    const accessB: ManagedDevice = {
      id: 'switch:192.168.1.164',
      ip: '192.168.1.164',
      name: 'PISO2-000571',
      role: 'switch',
      version: '3',
      sys_descr: 'CSS',
      macs: new Set(['00:11:22:33:44:04']),
      metrics: { ports: [mkPort(1, 'Port1')] },
      topo: {
        fdb: [
          { mac: '00:11:22:33:44:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '00:11:22:33:44:02', bridge_port: 1, if_index: 1, status: 3 }
        ],
        arp: []
      },
      last_ok_ts: 100,
      miss_count: 0
    };

    const { parentMap, depthMap } = inferMultiDeviceTree(
      [router],
      [accessA, accessB, core],
      new Map(),
      new Map()
    );
    expect(parentMap.get(core.id)?.[0]).toBe(router.id);
    expect(parentMap.get(accessA.id)?.[0]).toBe(core.id);
    expect(parentMap.get(accessB.id)?.[0]).toBe(core.id);
    expect(depthMap.get(core.id)).toBe(1);
    expect(depthMap.get(accessA.id)).toBe(2);
    expect(depthMap.get(accessB.id)).toBe(2);
  });

  it('keeps connected cycle-free trees across exhaustive 1-2 router/switch combinations', () => {
    const mkDev = (
      id: string,
      ip: string,
      name: string,
      role: 'router' | 'switch',
      mac: string,
      fdbMacs: ReadonlyArray<{ readonly mac: string; readonly if_index: number }>
    ): ManagedDevice => {
      const uniqueIfs = [...new Set(fdbMacs.map((f) => f.if_index))];
      return {
        id,
        ip,
        name,
        role,
        version: '3',
        sys_descr: role === 'router' ? 'RouterOS' : 'CRS',
        macs: new Set([mac]),
        metrics: { ports: uniqueIfs.map((ifi) => mkPort(ifi, `Port${String(ifi)}`)) },
        topo: {
          fdb: fdbMacs.map((f) => ({
            mac: f.mac,
            bridge_port: f.if_index,
            if_index: f.if_index,
            status: 3
          })),
          arp: []
        },
        last_ok_ts: 100,
        miss_count: 0
      };
    };

    const assertValidTree = (
      routers: readonly ManagedDevice[],
      switches: readonly ManagedDevice[],
      parentMap: ReadonlyMap<string, readonly [string, string | null, string | null, string]>
    ): void => {
      const routerIds = new Set(routers.map((r) => r.id));
      for (const sw of switches) {
        const seen = new Set<string>([sw.id]);
        let cur = parentMap.get(sw.id)?.[0];
        let steps = 0;
        while (cur) {
          expect(seen.has(cur), `Cycle detected at ${sw.id} -> ${cur}`).toBe(false);
          seen.add(cur);
          if (routerIds.has(cur)) break;
          cur = parentMap.get(cur)?.[0];
          steps += 1;
          expect(steps).toBeLessThanOrEqual(switches.length + routers.length);
        }
        expect(cur, `Switch ${sw.id} must be reachable from a router`).toBeDefined();
        expect(routerIds.has(cur ?? '')).toBe(true);
      }
    };

    const M_R1 = '00:AA:00:00:00:01';
    const M_R2 = '00:AA:00:00:00:02';
    const M_S1 = '00:AA:00:00:00:11';
    const M_S2 = '00:AA:00:00:00:12';
    const M_S3 = '00:AA:00:00:00:13';
    const M_S4 = '00:AA:00:00:00:14';

    // Case 1: 1 router + 1 switch (pure FDB)
    {
      const r1 = mkDev('r1', '10.0.0.1', 'R1', 'router', M_R1, [{ mac: M_S1, if_index: 1 }]);
      const s1 = mkDev('s1', '10.0.0.11', 'S1', 'switch', M_S1, [{ mac: M_R1, if_index: 1 }]);
      const { parentMap } = inferMultiDeviceTree([r1], [s1], new Map(), new Map());
      assertValidTree([r1], [s1], parentMap);
      expect(parentMap.get('s1')?.[0]).toBe('r1');
    }

    // Case 2: 1 router + 2 switches in star (both directly LLDP-linked to router)
    {
      const r1 = mkDev('r1', '10.0.0.1', 'R1', 'router', M_R1, [
        { mac: M_S1, if_index: 1 },
        { mac: M_S2, if_index: 2 }
      ]);
      const s1 = mkDev('s1', '10.0.0.11', 'S1', 'switch', M_S1, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S2, if_index: 1 }
      ]);
      const s2 = mkDev('s2', '10.0.0.12', 'S2', 'switch', M_S2, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S1, if_index: 1 }
      ]);
      const lldp = new Map<string, LldpNeighbor[]>([
        [
          'r1',
          [
            {
              local_port_num: 1,
              local_port: 'Port1',
              rem_chassis_mac: M_S1,
              rem_port_id: 'Port1',
              rem_sys_name: 'S1'
            },
            {
              local_port_num: 2,
              local_port: 'Port2',
              rem_chassis_mac: M_S2,
              rem_port_id: 'Port1',
              rem_sys_name: 'S2'
            }
          ]
        ]
      ]);
      const { parentMap } = inferMultiDeviceTree([r1], [s1, s2], lldp, new Map());
      assertValidTree([r1], [s1, s2], parentMap);
      expect(parentMap.get('s1')?.[0]).toBe('r1');
      expect(parentMap.get('s2')?.[0]).toBe('r1');
    }

    // Case 3: 1 router + 2 switches in chain with full reverse FDB visibility (must NOT flatten)
    {
      const r1 = mkDev('r1', '10.0.0.1', 'R1', 'router', M_R1, [
        { mac: M_S1, if_index: 1 },
        { mac: M_S2, if_index: 1 }
      ]);
      const s1 = mkDev('s1', '10.0.0.11', 'S1', 'switch', M_S1, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S2, if_index: 2 }
      ]);
      const s2 = mkDev('s2', '10.0.0.12', 'S2', 'switch', M_S2, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S1, if_index: 1 }
      ]);
      const { parentMap } = inferMultiDeviceTree([r1], [s2, s1], new Map(), new Map());
      assertValidTree([r1], [s1, s2], parentMap);
      expect(parentMap.get('s1')?.[0]).toBe('r1');
      expect(parentMap.get('s2')?.[0]).toBe('s1');
    }

    // Case 4: 2 routers + 2 switches (pure FDB, deterministic core selection)
    {
      const r1 = mkDev('r1', '10.0.0.1', 'R1', 'router', M_R1, [{ mac: M_S1, if_index: 1 }]);
      const r2 = mkDev('r2', '10.0.0.2', 'R2', 'router', M_R2, [{ mac: M_S2, if_index: 1 }]);
      const s1 = mkDev('s1', '10.0.0.11', 'S1', 'switch', M_S1, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S2, if_index: 2 }
      ]);
      const s2 = mkDev('s2', '10.0.0.12', 'S2', 'switch', M_S2, [
        { mac: M_R2, if_index: 1 },
        { mac: M_S1, if_index: 1 }
      ]);
      const { parentMap } = inferMultiDeviceTree([r1, r2], [s1, s2], new Map(), new Map());
      assertValidTree([r1, r2], [s1, s2], parentMap);
    }

    // Case 5: 1 router + 2 core + 2 access switches with mutual FDB cycle
    {
      const r1 = mkDev('r1', '10.0.0.1', 'R1', 'router', M_R1, [{ mac: M_S1, if_index: 1 }]);
      const s1 = mkDev('s1', '10.0.0.11', 'CoreA', 'switch', M_S1, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S2, if_index: 2 },
        { mac: M_S3, if_index: 3 },
        { mac: M_S4, if_index: 4 }
      ]);
      const s2 = mkDev('s2', '10.0.0.12', 'CoreB', 'switch', M_S2, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S1, if_index: 1 },
        { mac: M_S4, if_index: 2 }
      ]);
      const s3 = mkDev('s3', '10.0.0.13', 'AccA', 'switch', M_S3, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S1, if_index: 1 }
      ]);
      const s4 = mkDev('s4', '10.0.0.14', 'AccB', 'switch', M_S4, [
        { mac: M_R1, if_index: 1 },
        { mac: M_S2, if_index: 1 }
      ]);
      const { parentMap, depthMap } = inferMultiDeviceTree(
        [r1],
        [s4, s3, s2, s1],
        new Map(),
        new Map()
      );
      assertValidTree([r1], [s1, s2, s3, s4], parentMap);
      expect(parentMap.get('s1')?.[0]).toBe('r1');
      expect(depthMap.get('s1')).toBe(1);
    }

    // Case 6: Cyclic lastParents cache must never produce a cycle or orphan
    {
      const r1 = mkDev('r1', '10.0.0.1', 'R1', 'router', M_R1, [{ mac: M_S1, if_index: 1 }]);
      const s1 = mkDev('s1', '10.0.0.11', 'S1', 'switch', M_S1, [{ mac: M_R1, if_index: 1 }]);
      const s2 = mkDev('s2', '10.0.0.12', 'S2', 'switch', M_S2, [{ mac: M_R1, if_index: 1 }]);
      const cyclicCache = new Map<string, readonly [string, string | null, string | null]>([
        ['s1', ['s2', 'Port1', null]],
        ['s2', ['s1', 'Port1', null]]
      ]);
      const { parentMap } = inferMultiDeviceTree([r1], [s1, s2], new Map(), cyclicCache);
      assertValidTree([r1], [s1, s2], parentMap);
    }
  });

  it('suppresses retained critical ghost node when the same MAC is already online under another ID', () => {
    const dir = mkdtempSync(join(tmpdir(), 'topo-ghost-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = new MetricsDB(dbPath, 30);
    db.open();
    const settings = makeSettings(dbPath, { LAN_CIDRS: '192.168.0.0/24' });
    const mac = '00:50:56:86:A1:27';
    const router: ManagedDevice = {
      id: 'router:192.168.0.1',
      ip: '192.168.0.1',
      name: 'ADMINISTRACION',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['00:11:22:33:44:01']),
      metrics: { ports: [mkPort(1, 'ether2')] },
      topo: {
        fdb: [{ mac, bridge_port: 1, if_index: 1, status: 3 }],
        arp: [{ if_index: 1, ip: '192.168.0.178', mac }]
      },
      last_ok_ts: 200,
      miss_count: 0
    };
    const payload = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(db, '', 30, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map([
        [
          '00:50:56:86:A1:27',
          { ip: '192.168.0.178', hostname: 'laboratorio', comment: '', status: 'bound' }
        ]
      ]),
      nodeOverrides: new Map([
        [
          'arp:00:50:56:86:A1:27',
          {
            node_id: 'arp:00:50:56:86:A1:27',
            display_name: null,
            node_kind: null,
            icon_kind: null,
            hypervisor_name: null,
            notes: null,
            updated_at: 200,
            critical: true,
            ignore_alerts: false,
            last_name: 'laboratorio',
            last_type: 'host',
            last_ip: '192.168.0.178',
            last_mac: mac,
            last_parent_id: 'router:192.168.0.1',
            last_parent_label: 'ether2',
            last_seen_ts: 100
          }
        ]
      ])
    }).payload;

    const labNodes = payload.nodes.filter((n) => (n.mac ?? '').toUpperCase() === mac.toUpperCase());
    expect(labNodes).toHaveLength(1);
    expect(labNodes[0]?.status).not.toBe('down');
    expect(labNodes[0]?.source).not.toBe('critical_retained');
    db.close();
  });

  it('propagates icon_kind in pushNode even when no other override is present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'topo-icon-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = new MetricsDB(dbPath, 30);
    db.open();
    const settings = makeSettings(dbPath);
    const router: ManagedDevice = {
      id: 'router:1',
      ip: '192.168.0.1',
      name: 'Router',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(),
      metrics: null,
      topo: null,
      last_ok_ts: 200,
      miss_count: 0
    };
    const payload = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(db, '', 30, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeOverrides: new Map([
        [
          'router:1',
          {
            node_id: 'router:1',
            display_name: null,
            node_kind: null,
            icon_kind: 'server',
            hypervisor_name: null,
            notes: null,
            updated_at: 200,
            critical: false,
            ignore_alerts: false,
            last_name: null,
            last_type: null,
            last_ip: null,
            last_mac: null,
            last_parent_id: null,
            last_parent_label: null,
            last_seen_ts: null
          }
        ]
      ])
    }).payload;

    expect(payload.nodes.find((n) => n.id === 'router:1')?.icon_kind).toBe('server');
    db.close();
  });

  it('retains disconnected nodes for 72h as offline_retained and hides them after expiration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'topo-offline-72h-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = new MetricsDB(dbPath, 30);
    db.open();
    const settings = makeSettings(dbPath, { OFFLINE_RETENTION_HOURS: '72' });
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMINISTRACION',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['00:11:22:33:44:01']),
      metrics: null,
      topo: null,
      last_ok_ts: 1000,
      miss_count: 0
    };
    const offlineNodes = new Map([
      [
        'host:AA:BB:CC:11:22:33',
        {
          node_id: 'host:AA:BB:CC:11:22:33',
          name: 'PC-Temporal',
          node_type: 'host',
          ip: '192.168.0.99',
          mac: 'AA:BB:CC:11:22:33',
          vendor: 'Dell',
          parent_id: 'router',
          parent_label: 'ether2',
          last_online_ts: 1000,
          offline_since_ts: 1000
        }
      ]
    ]);

    // At +36h: node is retained with disconnected style (status: 'down', source: 'offline_retained')
    const at36h = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(db, '', 30, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      offlineNodes,
      offlineRetentionHours: 72,
      nowTs: 1000 + 36 * 3600
    }).payload;
    const retained = at36h.nodes.find((n) => n.id === 'host:AA:BB:CC:11:22:33');
    expect(retained).toBeDefined();
    expect(retained?.status).toBe('down');
    expect(retained?.source).toBe('offline_retained');
    expect(at36h.links.find((l) => l.target === 'host:AA:BB:CC:11:22:33')?.source).toBe('router');

    // At +73h: node is expired and removed
    const at73h = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(db, '', 30, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      offlineNodes,
      offlineRetentionHours: 72,
      nowTs: 1000 + 73 * 3600
    }).payload;
    expect(at73h.nodes.find((n) => n.id === 'host:AA:BB:CC:11:22:33')).toBeUndefined();
    db.close();
  });
});
