import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { AuthService } from '../src/server/auth.ts';
import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import type { TplinkClient } from '../src/server/tplinkClient.ts';
import { seedTestManagedUser } from './helpers/testAuth.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startFixture(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sb-tg-http-'));
  const settings = loadSettings({
    BRIDGE_BIND_HOST: '127.0.0.1',
    BRIDGE_PORT: '8010',
    BRIDGE_API_KEY: 'a'.repeat(40),
    LAN_CIDR: '192.168.1.0/24',
    ALLOWED_CIDRS: '127.0.0.1/32',
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    TPLINK_ENABLED: 'false',
    NVR_ENABLED: 'false',
    PRINTER_ENABLED: 'false',
    WIN_EXPORTER_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'false',
    AUTH_PUBLIC_VIEWER: 'true',
    AUTH_ADMIN_USER: 'admin',
    AUTH_ADMIN_PASS: 'AdminPass-998877!',
    TELEGRAM_ENABLED: 'true',
    TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk',
    TELEGRAM_PROTECT_CONTENT: 'true',
    DB_PATH: join(dir, 'metrics.db'),
    ...overrides
  });
  const db = new MetricsDB(settings.dbPath, 7);
  db.open();
  await seedTestManagedUser(db.getConnection(), 'admin', {
    username: 'viewer',
    password: 'ViewerPass-998877!',
    role: 'viewer',
    telegramChatId: '5549332783'
  });
  const auth = new AuthService(settings, db);
  const state = new BridgeState(
    settings,
    db,
    { setup: () => {}, cleanup: async () => {} } as unknown as SnmpClient,
    {
      poll: async () => ({ aps: [], clients: [], stale: false }),
      shutdown: async () => {}
    } as unknown as TplinkClient
  );
  state.reloadPersistedState();
  state.topologyPayload = {
    nodes: [
      { id: 'dev:AA:BB:CC:DD:EE:01', name: 'PC-1', type: 'host', status: 'up', ip: '192.168.1.10' },
      { id: 'hub:sw1:if1', name: 'Hub 1', type: 'hub', status: 'up' }
    ],
    links: []
  };
  const server = createAppServer(settings, state, { auth });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad address');
  const base = `http://127.0.0.1:${String(addr.port)}`;

  cleanups.push(async () => {
    state.stop();
    await state.waitForTelegramStop();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function login(username: string, password: string): Promise<string> {
    const res = await fetch(`${base}/topology/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username, password })
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('=');
    return cookie;
  }

  return { base, state, db, login };
}

describe('Phase 3: HTTP /topology/me/telegram* RBAC, whitelist & bulk delta', () => {
  it('enforces unconditional 401 when unauthenticated (even with AUTH_PUBLIC_VIEWER=true)', async () => {
    const { base } = await startFixture();
    const anon = await fetch(`${base}/topology/me/telegram`);
    expect(anon.status).toBe(401);
  });

  it('gives viewer read-only assigned chat_id, blocks destination tampering with 403, and allows full alert customization', async () => {
    const { base, login, state } = await startFixture();
    const viewerCookie = await login('viewer', 'ViewerPass-998877!');

    const vGet = await fetch(`${base}/topology/me/telegram`, {
      headers: { cookie: viewerCookie }
    });
    expect(vGet.status).toBe(200);
    const vBody = (await vGet.json()) as {
      can_edit_chat_id: boolean;
      min_cooldown_sec: number;
      settings: { chat_id: string | null };
      bot: { protect_content: boolean };
    };
    expect(vBody.can_edit_chat_id).toBe(false);
    expect(vBody.min_cooldown_sec).toBe(60);
    expect(vBody.settings.chat_id).toBe('5549332783');
    expect(vBody.bot.protect_content).toBe(true);

    // Viewer blocked from sending any destination field in PUT or POST /test (403)
    for (const payload of [{ chat_id: '999999999' }, { thread_id: 123 }]) {
      const rPut = await fetch(`${base}/topology/me/telegram`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
        body: JSON.stringify(payload)
      });
      expect(rPut.status).toBe(403);
      const rTest = await fetch(`${base}/topology/me/telegram/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
        body: JSON.stringify(payload)
      });
      expect(rTest.status).toBe(403);
    }

    // Viewer can enable alerts, adjust cooldown, customize nodes, and send test {} to assigned chat_id
    expect(
      (
        await fetch(`${base}/topology/me/telegram`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
          body: JSON.stringify({ enabled: true, cooldown_sec: 120, notify_new_intruder: true })
        })
      ).status
    ).toBe(200);

    expect(
      (
        await fetch(`${base}/topology/me/telegram/node`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
          body: JSON.stringify({
            id: 'dev:AA:BB:CC:DD:EE:01',
            alerts: { disconnect: 'alert_and_recovery' }
          })
        })
      ).status
    ).toBe(200);

    // 'off' accepted in PUT /node and omitted/removed for non-default-ON keys (200)
    const offRes = await fetch(`${base}/topology/me/telegram/node`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
      body: JSON.stringify({
        id: 'dev:AA:BB:CC:DD:EE:01',
        alerts: { disconnect: 'off' }
      })
    });
    expect(offRes.status).toBe(200);
    const offPayload = (await offRes.json()) as {
      subscriptions: Record<string, Record<string, string>>;
    };
    expect(offPayload.subscriptions['dev:AA:BB:CC:DD:EE:01']).toBeUndefined();

    // 'recovery_only' rejected on non-disconnect alert in PUT /node (400)
    expect(
      (
        await fetch(`${base}/topology/me/telegram/node`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
          body: JSON.stringify({
            id: 'dev:AA:BB:CC:DD:EE:01',
            alerts: { cpu: 'recovery_only' }
          })
        })
      ).status
    ).toBe(400);

    // Hub rejected (400)
    expect(
      (
        await fetch(`${base}/topology/me/telegram/node`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
          body: JSON.stringify({ id: 'hub:sw1:if1', alerts: { disconnect: 'alert' } })
        })
      ).status
    ).toBe(400);

    const testSpy = vi
      .spyOn(state.telegramClient, 'sendTestMessage')
      .mockResolvedValue({ ok: true });
    expect(
      (
        await fetch(`${base}/topology/me/telegram/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: base, cookie: viewerCookie },
          body: JSON.stringify({})
        })
      ).status
    ).toBe(200);
    expect(testSpy).toHaveBeenCalledWith('5549332783', null);

    // Admin cannot claim viewer's assigned chat_id (409)
    const adminCookie = await login('admin', 'AdminPass-998877!');
    expect(
      (
        await fetch(`${base}/topology/me/telegram`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
          body: JSON.stringify({ enabled: true, chat_id: '5549332783' })
        })
      ).status
    ).toBe(409);

    // Admin bulk rejects empty set and recovery_only on metrics (400)
    expect(
      (
        await fetch(`${base}/topology/me/telegram/subscriptions/bulk`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
          body: JSON.stringify({ node_ids: ['dev:AA:BB:CC:DD:EE:01'], set: {} })
        })
      ).status
    ).toBe(400);
    expect(
      (
        await fetch(`${base}/topology/me/telegram/subscriptions/bulk`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
          body: JSON.stringify({
            node_ids: ['dev:AA:BB:CC:DD:EE:01'],
            set: { cpu: 'recovery_only' }
          })
        })
      ).status
    ).toBe(400);

    // Admin bulk delta & test succeed
    const aBulk = await fetch(`${base}/topology/me/telegram/subscriptions/bulk`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({
        node_ids: ['dev:AA:BB:CC:DD:EE:01'],
        set: { disconnect: 'recovery_only', printer_supply: 'alert' }
      })
    });
    expect(aBulk.status).toBe(200);
    const bulkBody = (await aBulk.json()) as {
      subscriptions: Record<string, Record<string, string>>;
    };
    expect(bulkBody.subscriptions['dev:AA:BB:CC:DD:EE:01']).toEqual({
      disconnect: 'recovery_only'
    });

    const aTest = await fetch(`${base}/topology/me/telegram/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ chat_id: '-1001234567890' })
    });
    expect(aTest.status).toBe(200);
  });
});
