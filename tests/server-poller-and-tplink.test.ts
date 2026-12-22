import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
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
    const settings = loadSettings({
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
      probeHostSnmpv3: vi.fn(async () => null)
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
    const settings = loadSettings({
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'true',
      TPLINK_HOST: `127.0.0.1:${String(port)}`,
      TPLINK_PASSWORD: 'pw'
    });
    const client = new TplinkClient(settings);
    const res = await client.poll();
    expect(res.stale).toBe(true);
    expect(res.error).toBeTruthy();
    await client.shutdown();
  });
});
