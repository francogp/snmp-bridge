import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { AuthService } from '../src/server/auth.ts';
import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { TplinkClientLike } from '../src/server/pollerUtils.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import {
  loginTestAdmin,
  loginTestViewer,
  seedTestManagedUser,
  TEST_AUTH_ENV,
  TEST_VIEWER_PASS,
  TEST_VIEWER_USER
} from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startTestServer(extraEnv: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sb-http-auth-'));
  tempDirs.push(dir);
  const env: NodeJS.ProcessEnv = {
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    DB_PATH: join(dir, 'metrics.db'),
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'false',
    OUI_LOOKUP_ENABLED: 'false',
    ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    ...TEST_AUTH_ENV
  };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const settings = loadSettings(env);
  const db = new MetricsDB(settings.dbPath, settings.retentionDays);
  db.open();
  const fakeTplink: TplinkClientLike = {
    poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
    shutdown: async () => {}
  };
  const state = new BridgeState(settings, db, {} as SnmpClient, fakeTplink);
  const auth = new AuthService(settings, db);
  const server = createAppServer(settings, state, { auth });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  cleanups.push(async () => {
    state.stop();
    await state.waitForPendingCleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
  return { baseUrl, settings, db, state, auth };
}

describe('HTTP authentication and RBAC matrix', () => {
  it('fails closed with 401 when unauthenticated and AUTH_PUBLIC_VIEWER=false', async () => {
    const { baseUrl, settings } = await startTestServer();
    const sess = await fetch(`${baseUrl}/topology/auth/session`);
    expect(sess.status).toBe(200);
    await expect(sess.json()).resolves.toEqual({
      authenticated: false,
      username: null,
      role: null,
      expires_at: null,
      public_viewer_enabled: false
    });

    expect((await fetch(`${baseUrl}/topology/data`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/topology/history?hours=24`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/topology/settings`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/topology/refresh`, { method: 'POST' })).status).toBe(401);

    // /api/* remains independent with X-API-Key
    const apiRes = await fetch(`${baseUrl}/api/topology`, {
      headers: { 'x-api-key': settings.apiKey }
    });
    expect(apiRes.status).toBe(200);
  });

  it('allows viewer read-only GETs and blocks all mutations with 403', async () => {
    const { baseUrl, db } = await startTestServer();
    await seedTestManagedUser(db.getConnection(), 'testadmin', {
      username: TEST_VIEWER_USER,
      password: TEST_VIEWER_PASS,
      role: 'viewer'
    });
    const viewerCookie = await loginTestViewer(baseUrl);

    expect(
      (await fetch(`${baseUrl}/topology/data`, { headers: { cookie: viewerCookie } })).status
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/topology/history?hours=24`, { headers: { cookie: viewerCookie } }))
        .status
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/topology/settings`, { headers: { cookie: viewerCookie } })).status
    ).toBe(200);

    const mutations: Array<readonly [string, string, string?]> = [
      ['POST', '/topology/refresh'],
      ['PUT', '/topology/settings', '{}'],
      ['PUT', '/topology/node-state', '{"id":"x","saved":true,"alert_mode":"normal"}'],
      ['PUT', '/topology/node-custom-name', '{"id":"x","custom_name":"a"}'],
      ['PUT', '/topology/node-wol', '{"id":"x","wol_enabled":true}'],
      ['POST', '/topology/node-wol', '{"id":"x"}'],
      ['DELETE', '/topology/node', '{"id":"x"}']
    ];
    for (const [method, path, body] of mutations) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          cookie: viewerCookie,
          ...(body ? { 'content-type': 'application/json' } : {})
        },
        ...(body ? { body } : {})
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('sets Secure cookie over X-Forwarded-Proto: https, enforces CSRF and logout', async () => {
    const { baseUrl } = await startTestServer();
    const badCt = await fetch(`${baseUrl}/topology/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not-json'
    });
    expect(badCt.status).toBe(415);

    const crossSite = await fetch(`${baseUrl}/topology/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({
        username: TEST_AUTH_ENV.AUTH_ADMIN_USER,
        password: TEST_AUTH_ENV.AUTH_ADMIN_PASS
      })
    });
    expect(crossSite.status).toBe(403);

    const loginRes = await fetch(`${baseUrl}/topology/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https, http'
      },
      body: JSON.stringify({
        username: TEST_AUTH_ENV.AUTH_ADMIN_USER,
        password: TEST_AUTH_ENV.AUTH_ADMIN_PASS
      })
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('Max-Age=604800');

    const cookiePair = setCookie.split(';')[0] ?? '';
    const logoutRes = await fetch(`${baseUrl}/topology/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: '{}'
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(
      (await fetch(`${baseUrl}/topology/data`, { headers: { cookie: cookiePair } })).status
    ).toBe(401);
  });

  it('supports AUTH_PUBLIC_VIEWER=true for read-only LAN access and admin elevation', async () => {
    const { baseUrl } = await startTestServer({
      AUTH_PUBLIC_VIEWER: 'true'
    });
    const sess = await (await fetch(`${baseUrl}/topology/auth/session`)).json();
    expect(sess).toEqual({
      authenticated: false,
      username: null,
      role: 'viewer',
      expires_at: null,
      public_viewer_enabled: true
    });
    expect((await fetch(`${baseUrl}/topology/data`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/topology/refresh`, { method: 'POST' })).status).toBe(403);

    const adminCookie = await loginTestAdmin(baseUrl);
    const settingsRes = await fetch(`${baseUrl}/topology/settings`, {
      method: 'PUT',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        runtime: { site_name: 'Elevated' },
        name_order: ['router', 'host', 'custom']
      })
    });
    expect(settingsRes.status).toBe(200);
    const settingsJson = (await settingsRes.json()) as { name_order: string[] };
    expect(settingsJson.name_order).toEqual(['router', 'host', 'custom']);

    expect(
      (
        await fetch(`${baseUrl}/topology/node-name-source`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'router', name_source: 'host' })
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/topology/node-name-source`, {
          method: 'PUT',
          headers: { cookie: adminCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'router', name_source: 'invalid' })
        })
      ).status
    ).toBe(400);
  });

  it('enforces login rate limiting with 429 and Retry-After', async () => {
    const { baseUrl } = await startTestServer();
    for (let i = 0; i < 10; i += 1) {
      const r = await fetch(`${baseUrl}/topology/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'testadmin', password: 'wrong-password' })
      });
      expect(r.status).toBe(401);
    }
    const blocked = await fetch(`${baseUrl}/topology/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'testadmin', password: 'wrong-password' })
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
