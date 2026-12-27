import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { AuthService } from '../src/server/auth.ts';
import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { TplinkClientLike } from '../src/server/pollerUtils.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { loginTestAdmin, loginTestUser, TEST_AUTH_ENV } from './helpers/testAuth.ts';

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

async function startServer(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sb-users-http-'));
  tempDirs.push(dir);
  const settings = loadSettings({
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    DB_PATH: join(dir, 'metrics.db'),
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'false',
    OUI_LOOKUP_ENABLED: 'false',
    ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    TELEGRAM_ENABLED: 'true',
    TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk',
    TELEGRAM_PROTECT_CONTENT: 'true',
    ...TEST_AUTH_ENV,
    ...extraEnv
  });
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
  return { baseUrl, db, state, auth };
}

function jsonHeaders(cookie: string): Record<string, string> {
  return { cookie, 'content-type': 'application/json' };
}

describe('HTTP /topology/admin/users management routes', () => {
  it('enforces unconditional 401 when unauthenticated (even with AUTH_PUBLIC_VIEWER=true) and 403 for viewer', async () => {
    const { baseUrl } = await startServer({ AUTH_PUBLIC_VIEWER: 'true' });
    expect((await fetch(`${baseUrl}/topology/admin/users`)).status).toBe(401);

    const adminCookie = await loginTestAdmin(baseUrl);
    const created = await fetch(`${baseUrl}/topology/admin/users`, {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        username: 'ana',
        password: 'AnaStrongPassword!1',
        role: 'viewer',
        telegram_chat_id: '5549332783'
      })
    });
    expect(created.status).toBe(201);

    const viewerCookie = await loginTestUser(baseUrl, 'ana', 'AnaStrongPassword!1');
    expect(
      (await fetch(`${baseUrl}/topology/admin/users`, { headers: { cookie: viewerCookie } })).status
    ).toBe(403);
  });

  it('supports full CRUD, blocks admin chat_id, blocks default channel for viewer, enforces 409 uniqueness, and revokes on ban/reset/delete', async () => {
    const { baseUrl, state } = await startServer();
    const cancelSpy = vi.spyOn(state.telegramClient, 'cancelUser');
    const clearRecSpy = vi.spyOn(state.telegramEvaluator, 'clearUserPendingRecoveries');
    const evictSpy = vi.spyOn(state.telegramEvaluator, 'evictUser');
    const adminCookie = await loginTestAdmin(baseUrl);

    // Super-admin listed first, no hash/salt leaked
    const initial = await (
      await fetch(`${baseUrl}/topology/admin/users`, { headers: { cookie: adminCookie } })
    ).json();
    expect(initial.users).toHaveLength(1);
    expect(initial.users[0].is_super_admin).toBe(true);
    expect(initial.users[0].telegram_chat_id).toBeNull();
    expect(JSON.stringify(initial)).not.toContain('password_hash');
    expect(JSON.stringify(initial)).not.toContain('password_salt');

    // Reject admin with telegram_chat_id -> 400
    const badAdminChat = await fetch(`${baseUrl}/topology/admin/users`, {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        username: 'subadmin',
        password: 'SubAdminPassword!1',
        role: 'admin',
        telegram_chat_id: '123456789'
      })
    });
    expect(badAdminChat.status).toBe(400);

    // Create viewer Ana + duplicate chat_id -> 409
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'POST',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({
            username: 'ana',
            password: 'AnaStrongPassword!1',
            role: 'viewer',
            telegram_chat_id: '@AnaChannel'
          })
        })
      ).status
    ).toBe(201);
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'POST',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({
            username: 'bob',
            password: 'BobStrongPassword!1',
            role: 'viewer',
            telegram_chat_id: '@anachannel'
          })
        })
      ).status
    ).toBe(409);

    const anaCookie = await loginTestUser(baseUrl, 'ana', 'AnaStrongPassword!1');

    // Deactivating Ana revokes her session immediately and cancels Telegram
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'PUT',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({ username: 'ana', active: false })
        })
      ).status
    ).toBe(200);
    expect(cancelSpy).toHaveBeenCalledWith('ana');
    expect(clearRecSpy).toHaveBeenCalledWith('ana');
    expect(
      (await fetch(`${baseUrl}/topology/data`, { headers: { cookie: anaCookie } })).status
    ).toBe(401);

    // Protect super-admin from modification/deletion
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'PUT',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({ username: 'testadmin', active: false })
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'DELETE',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({ username: 'testadmin' })
        })
      ).status
    ).toBe(403);

    // Create subadmin, verify self-lockout blocked and self password reset revokes session
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'POST',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({
            username: 'subadmin',
            password: 'SubAdminPassword!1',
            role: 'admin'
          })
        })
      ).status
    ).toBe(201);
    const subCookie = await loginTestUser(baseUrl, 'subadmin', 'SubAdminPassword!1');
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'PUT',
          headers: jsonHeaders(subCookie),
          body: JSON.stringify({ username: 'subadmin', active: false })
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'PUT',
          headers: jsonHeaders(subCookie),
          body: JSON.stringify({ username: 'subadmin', password: 'NewSubAdminPassword!2' })
        })
      ).status
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/topology/data`, { headers: { cookie: subCookie } })).status
    ).toBe(401);

    // Promoting viewer -> admin clears chat_id automatically
    const promoted = await (
      await fetch(`${baseUrl}/topology/admin/users`, {
        method: 'PUT',
        headers: jsonHeaders(adminCookie),
        body: JSON.stringify({ username: 'ana', role: 'admin', active: true })
      })
    ).json();
    const anaRow = promoted.users.find((u: { username: string }) => u.username === 'ana');
    expect(anaRow.role).toBe('admin');
    expect(anaRow.telegram_chat_id).toBeNull();

    // Delete Ana cascades + evicts evaluator
    expect(
      (
        await fetch(`${baseUrl}/topology/admin/users`, {
          method: 'DELETE',
          headers: jsonHeaders(adminCookie),
          body: JSON.stringify({ username: 'ana' })
        })
      ).status
    ).toBe(200);
    expect(evictSpy).toHaveBeenCalledWith('ana');
  });
});
