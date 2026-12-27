import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { AuthService } from '../src/server/auth.ts';
import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { resetErrorLogRateLimits } from '../src/server/errorLogRoutes.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import type { TplinkClient } from '../src/server/tplinkClient.ts';
import type { ErrorLogListPayload } from '../src/shared/errorLog.ts';
import { loginTestAdmin, loginTestUser, TEST_AUTH_ENV } from './helpers/testAuth.ts';

async function listenTestServer(server: ReturnType<typeof createAppServer>) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  };
}

const tempDirs: string[] = [];

function createTestApp(publicViewer: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'sb-errors-http-'));
  tempDirs.push(dir);
  const settings = loadSettings({
    BRIDGE_API_KEY: 'test-errors-key-0123456789abcdef0123456789',
    DB_PATH: join(dir, 'metrics.db'),
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'false',
    OUI_LOOKUP_ENABLED: 'false',
    ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    ...TEST_AUTH_ENV,
    AUTH_PUBLIC_VIEWER: publicViewer ? 'true' : 'false'
  });
  const db = new MetricsDB(settings.dbPath, 7);
  db.open();
  const state = new BridgeState(
    settings,
    db,
    { setup: () => {}, cleanup: async () => {} } as unknown as SnmpClient,
    {
      poll: async () => ({ aps: [], clients: [], stale: false }),
      shutdown: async () => {}
    } as unknown as TplinkClient
  );
  const auth = new AuthService(settings, db);
  const server = createAppServer(settings, state, { auth });
  return { server, db };
}

afterEach(() => {
  resetErrorLogRateLimits();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('HTTP /topology/errors and /topology/admin/errors RBAC, cap & rate limit', () => {
  it('enforces 401 when unauthenticated even with AUTH_PUBLIC_VIEWER=true', async () => {
    const { server, db } = createTestApp(true);
    const { baseUrl, close } = await listenTestServer(server);
    try {
      const getRes = await fetch(`${baseUrl}/topology/admin/errors`);
      expect(getRes.status).toBe(401);

      const postRes = await fetch(`${baseUrl}/topology/errors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: 'error', scope: 'ui', message: 'boom' })
      });
      expect(postRes.status).toBe(401);

      const delRes = await fetch(`${baseUrl}/topology/admin/errors`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      expect(delRes.status).toBe(401);
    } finally {
      await close();
      db.close();
    }
  });

  it('allows viewer to POST errors (with 413 cap & 429 rate limit), blocks GET/DELETE with 403, and lets admin inspect/clear', async () => {
    const { server, db } = createTestApp(false);
    const { baseUrl, close } = await listenTestServer(server);
    try {
      const adminCookie = await loginTestAdmin(baseUrl);
      const createRes = await fetch(`${baseUrl}/topology/admin/users`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'ana',
          password: 'ViewerPassword123!',
          role: 'viewer',
          telegram_chat_id: null
        })
      });
      expect(createRes.status).toBe(201);
      const viewerCookie = await loginTestUser(baseUrl, 'ana', 'ViewerPassword123!');

      const viewerGet = await fetch(`${baseUrl}/topology/admin/errors`, {
        headers: { Cookie: viewerCookie }
      });
      expect(viewerGet.status).toBe(403);

      const viewerDel = await fetch(`${baseUrl}/topology/admin/errors`, {
        method: 'DELETE',
        headers: { Cookie: viewerCookie, 'Content-Type': 'application/json' },
        body: '{}'
      });
      expect(viewerDel.status).toBe(403);

      // Oversize body -> 413
      const tooBig = await fetch(`${baseUrl}/topology/errors`, {
        method: 'POST',
        headers: { Cookie: viewerCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: 'error', scope: 'ui', message: 'x'.repeat(17_000) })
      });
      expect(tooBig.status).toBe(413);

      // Valid viewer report -> 201
      const okPost = await fetch(`${baseUrl}/topology/errors`, {
        method: 'POST',
        headers: { Cookie: viewerCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level: 'error',
          scope: 'ui:toast',
          message: 'Client boom',
          stack: 'Error: Client boom'
        })
      });
      expect(okPost.status).toBe(201);

      // Admin bad filter -> 400
      const badFilter = await fetch(`${baseUrl}/topology/admin/errors?source=bogus`, {
        headers: { Cookie: adminCookie }
      });
      expect(badFilter.status).toBe(400);

      // Admin GET list -> 200
      const listRes = await fetch(`${baseUrl}/topology/admin/errors?source=client&q=boom`, {
        headers: { Cookie: adminCookie }
      });
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as ErrorLogListPayload;
      expect(list.errors).toHaveLength(1);
      expect(list.counts.client).toBe(1);

      // Admin DELETE -> 200
      const clearRes = await fetch(`${baseUrl}/topology/admin/errors`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: '{}'
      });
      expect(clearRes.status).toBe(200);
      const cleared = (await clearRes.json()) as { ok: boolean; deleted: number };
      expect(cleared.ok).toBe(true);
      expect(cleared.deleted).toBe(1);

      // Rate limit after 20 viewer posts -> 429 + Retry-After
      for (let i = 0; i < 19; i += 1) {
        const r = await fetch(`${baseUrl}/topology/errors`, {
          method: 'POST',
          headers: { Cookie: viewerCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ level: 'warn', scope: 'ui', message: `m-${String(i)}` })
        });
        expect(r.status).toBe(201);
      }
      const limited = await fetch(`${baseUrl}/topology/errors`, {
        method: 'POST',
        headers: { Cookie: viewerCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: 'warn', scope: 'ui', message: 'overflow' })
      });
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();
    } finally {
      await close();
      db.close();
    }
  });
});
