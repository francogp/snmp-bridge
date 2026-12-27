import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { TplinkClientLike } from '../src/server/pollerUtils.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import * as wolClient from '../src/server/wolClient.ts';
import {
  buildMagicPacket,
  computeDirectedBroadcast,
  isNodeWolOnline,
  isWolStandbyPort,
  WOL_WAKE_TIMEOUT_MS
} from '../src/shared/wol.ts';
import { loginTestAdmin, TEST_AUTH_ENV } from './helpers/testAuth.ts';

describe('shared/wol', () => {
  it('evaluates isNodeWolOnline strictly (arp and retained are NOT online)', () => {
    expect(isNodeWolOnline({ status: 'up', source: 'fdb+arp' })).toBe(true);
    expect(isNodeWolOnline({ status: 'up', source: 'anchored+snmpv3' })).toBe(true);
    expect(isNodeWolOnline({ status: 'arp', source: 'arp_fallback' })).toBe(false);
    expect(isNodeWolOnline({ status: 'arp', source: 'anchored+arp' })).toBe(false);
    expect(isNodeWolOnline({ status: 'down', source: 'anchored_wol' })).toBe(false);
    expect(isNodeWolOnline({ status: 'up', source: 'offline_retained' })).toBe(false);
    expect(isNodeWolOnline({ status: 'up', source: 'critical_retained' })).toBe(false);
  });

  it('builds a valid 102-byte magic packet and fails loudly on ineligible MACs', () => {
    const packet = buildMagicPacket('a0:36:bc:ac:e5:1a');
    expect(packet.byteLength).toBe(102);
    expect(Array.from(packet.slice(0, 6))).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(Array.from(packet.slice(6, 12))).toEqual([0xa0, 0x36, 0xbc, 0xac, 0xe5, 0x1a]);
    expect(Array.from(packet.slice(96, 102))).toEqual([0xa0, 0x36, 0xbc, 0xac, 0xe5, 0x1a]);

    expect(() => buildMagicPacket('FF:FF:FF:FF:FF:FF')).toThrow(
      'Invalid WoL MAC address: FF:FF:FF:FF:FF:FF'
    );
    expect(() => buildMagicPacket('01:00:5E:00:00:FB')).toThrow('Invalid WoL MAC address');
    expect(() => buildMagicPacket('')).toThrow('Invalid WoL MAC address');
  });

  it('computes directed IPv4 broadcast only for prefixes < 31', () => {
    expect(computeDirectedBroadcast('192.168.88.0/24')).toBe('192.168.88.255');
    expect(computeDirectedBroadcast('10.10.0.5/16')).toBe('10.10.255.255');
    expect(computeDirectedBroadcast('192.168.1.0/30')).toBe('192.168.1.3');
    expect(computeDirectedBroadcast('192.168.1.0/31')).toBeNull();
    expect(computeDirectedBroadcast('192.168.1.1/32')).toBeNull();
    expect(computeDirectedBroadcast('fe80::/64')).toBeNull();
    expect(computeDirectedBroadcast('invalid')).toBeNull();
  });

  it('detects WoL standby ports excluding 0 Mbps unknown speed and non-empty FDB', () => {
    expect(isWolStandbyPort('up', 100, 0)).toBe(true);
    expect(isWolStandbyPort('up', 10, 0)).toBe(true);
    expect(isWolStandbyPort('up', 1000, 0)).toBe(false);
    expect(isWolStandbyPort('up', 0, 0)).toBe(false);
    expect(isWolStandbyPort('up', null, 0)).toBe(false);
    expect(isWolStandbyPort('down', 100, 0)).toBe(false);
    expect(isWolStandbyPort('up', 100, 1)).toBe(false);
  });

  it('uses a 240s shared WoL wake timeout covering slow NAS/hypervisor boots', () => {
    expect(WOL_WAKE_TIMEOUT_MS).toBe(240_000);
  });
});

describe('HTTP /topology/node-wol API & CSRF gates', () => {
  async function withTestServer(
    fn: (baseUrl: string, state: BridgeState) => Promise<void>
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-wol-http-'));
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'Test',
      LAN_CIDRS: '192.168.88.0/24',
      ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      WOL_COOLDOWN_SECONDS: '20',
      BRIDGE_API_KEY: 'test-key-1234567890'
    });
    const fakeSnmp = {} as unknown as SnmpClient;
    const fakeTplink: TplinkClientLike = {
      poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: 1000 }),
      shutdown: () => {}
    };
    const state = new BridgeState(settings, db, fakeSnmp, fakeTplink);
    state.reloadPersistedState();
    const server = createAppServer(settings, state);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await fn(`http://127.0.0.1:${String(port)}`, state);
    } finally {
      state.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release delays.
      }
    }
  }

  it('enforces CSRF, opt-in, online conflict, cooldown, and returns 200 on valid WoL send', async () => {
    const sendSpy = vi.spyOn(wolClient, 'sendWakeOnLanUdp').mockResolvedValue(undefined);
    try {
      await withTestServer(async (baseUrl, state) => {
        const pcId = 'dev:A0:36:BC:AC:E5:1A';
        state.devices.set('router', {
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
          topo: { arp: [{ if_index: 1, ip: '192.168.88.250', mac: 'A0:36:BC:AC:E5:1A' }], fdb: [] }
        });
        state.rebuildTopology(1000);

        const adminCookie = await loginTestAdmin(baseUrl);
        // 415 missing Content-Type
        const r415 = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'POST',
          headers: { cookie: adminCookie },
          body: JSON.stringify({ id: pcId })
        });
        expect(r415.status).toBe(415);

        // 403 cross-site Sec-Fetch-Site
        const rCross = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Sec-Fetch-Site': 'cross-site',
            cookie: adminCookie
          },
          body: JSON.stringify({ id: pcId })
        });
        expect(rCross.status).toBe(403);

        // 403 infra node
        const rInfra = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: 'router', wol_enabled: true })
        });
        expect(rInfra.status).toBe(403);

        // 403 not opted in yet
        const rNotOpted = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: pcId })
        });
        expect(rNotOpted.status).toBe(403);

        // 404 unknown node
        const r404 = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: 'dev:11:22:33:44:55:66', wol_enabled: true })
        });
        expect(r404.status).toBe(404);

        // 200 enable WoL
        const rPut = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: pcId, wol_enabled: true })
        });
        expect(rPut.status).toBe(200);
        expect(rPut.headers.get('etag')).toBeTruthy();

        // 200 send WoL on ARP-only host (NOT online -> NOT 409!)
        const rSend = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: pcId })
        });
        expect(rSend.status).toBe(200);
        const body = (await rSend.json()) as { ok: boolean; broadcast_addr: string };
        expect(body.ok).toBe(true);
        expect(body.broadcast_addr).toBe('192.168.88.255');
        expect(sendSpy).toHaveBeenCalledWith('A0:36:BC:AC:E5:1A', '192.168.88.255', 9);

        // 429 cooldown with Retry-After
        const r429 = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: pcId })
        });
        expect(r429.status).toBe(429);
        expect(Number(r429.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

        // 409 when node is truly online (FDB up)
        state.devices.set('switch', {
          id: 'switch',
          ip: '192.168.88.2',
          name: 'SW1',
          role: 'switch',
          version: '2c',
          sys_descr: 'SwOS',
          macs: new Set(['AA:BB:CC:00:00:02']),
          last_ok_ts: 1001,
          miss_count: 0,
          metrics: {
            ports: [
              {
                if_index: 5,
                port: 'ether5',
                label: 'Ether 5',
                display: 'Ether 5',
                status: 'up',
                speed_mbps: 1000,
                in_octets: 0,
                out_octets: 0
              }
            ]
          },
          topo: { fdb: [{ mac: 'A0:36:BC:AC:E5:1A', bridge_port: 5, if_index: 5, status: 3 }] }
        });
        state.rebuildTopology(1001);
        const r409 = await fetch(`${baseUrl}/topology/node-wol`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: pcId })
        });
        expect(r409.status).toBe(409);
      });
    } finally {
      sendSpy.mockRestore();
    }
  });
});
