import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';
import { loginTestAdmin, TEST_AUTH_ENV } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const servers: Server[] = [];
const openDbs: MetricsDB[] = [];

afterEach(async () => {
  while (openDbs.length > 0) openDbs.pop()?.close();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('security anomalies: poller forensic preservation & admin/telegram HTTP routes', () => {
  it('preserves baseline engine_id/macs on mismatch, updates dev.name on sysname_drift, and serves admin/telegram endpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sec-http-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_NAME: 'ITT-001386',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'true',
      SWITCH_HOST: '192.168.88.2',
      SWITCH_NAME: 'DES-IT-001192',
      SWITCH_SNMP_COMMUNITY: 'pub',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();
    openDbs.push(db);

    let probeSysName = 'DES-IT-001192';
    let probeEngineId = '8000orig';
    let probeMac = '78:9A:18:2C:8D:6A';
    const mockSnmp = {
      setup: vi.fn(),
      cleanup: vi.fn(),
      probeDevice: vi.fn(async (ip: string) => {
        if (ip === '192.168.88.2') {
          return {
            role: 'switch' as const,
            version: '2c' as const,
            sys_name: probeSysName,
            sys_descr: 'CSS610-8G-2S+ SwOS v2.21',
            bridge_mac: probeMac,
            engine_id: probeEngineId,
            l3_forwarder: false,
            l2_bridge: true,
            default_route_known: true
          };
        }
        return null;
      }),
      collectRouterMetrics: vi.fn(async () => ({
        uptime_sec: 100,
        sys_name: 'ITT-001386',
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
        uptime_sec: 100,
        sys_name: probeSysName,
        temp_c: 35,
        fan_rpm: null,
        ports: []
      })),
      collectSwitchTopo: vi.fn(async () => ({
        bridge_mac: probeMac,
        serial_number: null,
        fdb: []
      })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null)
    } as unknown as SnmpClient;

    const state = new BridgeState(settings, db, mockSnmp, new TplinkClient(settings));
    state.setLocalArpReader(() => []);
    await state.refreshDeviceIdentities();
    await state.pollAllOnce();

    // Trigger sysname_drift + identity mismatch without overwriting baseline engine_id/macs
    probeSysName = 'ROGUE-SW';
    probeEngineId = '8000spoof';
    probeMac = 'AA:BB:CC:DD:EE:FF';
    await state.refreshDeviceIdentities();

    const swNode = state.getTopologyPayload().nodes.find((n) => n.id === 'switch');
    expect(swNode?.name).toBe('ROGUE-SW');
    expect(swNode?.mac).toBe('78:9A:18:2C:8D:6A');

    // Start HTTP server and test GET/DELETE /topology/admin/security-anomalies + PUT /topology/telegram/me
    const srv = createAppServer(settings, state);
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}`;

    const unauth = await fetch(`${base}/topology/admin/security-anomalies`);
    expect(unauth.status).toBe(401);

    const cookie = await loginTestAdmin(base);
    const badFilter = await fetch(`${base}/topology/admin/security-anomalies?severity=bogus`, {
      headers: { cookie }
    });
    expect(badFilter.status).toBe(400);

    const okGet = await fetch(`${base}/topology/admin/security-anomalies`, {
      headers: { cookie }
    });
    expect(okGet.status).toBe(200);
    const body = (await okGet.json()) as { total: number; logs: Array<{ kind: string }> };
    expect(body.total).toBeGreaterThanOrEqual(2);
    expect(body.logs.some((l) => l.kind === 'sysname_drift')).toBe(true);
    expect(body.logs.some((l) => l.kind === 'managed_identity_mismatch')).toBe(true);

    const putTg = await fetch(`${base}/topology/me/telegram`, {
      method: 'PUT',
      headers: {
        cookie,
        origin: base,
        'content-type': 'application/json',
        'x-csrf-token': cookie.split('=')[1] ?? ''
      },
      body: JSON.stringify({ notify_security_anomaly: true })
    });
    expect(putTg.status).toBe(200);
    const tgJson = (await putTg.json()) as { settings: { notify_security_anomaly: boolean } };
    expect(tgJson.settings.notify_security_anomaly).toBe(true);

    const delRes = await fetch(`${base}/topology/admin/security-anomalies`, {
      method: 'DELETE',
      headers: {
        cookie,
        origin: base,
        'content-type': 'application/json',
        'x-csrf-token': cookie.split('=')[1] ?? ''
      },
      body: JSON.stringify({})
    });
    expect(delRes.status).toBe(200);
  });
});
