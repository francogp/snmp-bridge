import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState, type ManagedDevice } from '../src/server/poller.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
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

    const disabledPoll = await tplink.poll();
    expect(disabledPoll.aps).toEqual([]);
    await tplink.shutdown();
    db.close();
  });
});
