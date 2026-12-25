import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createClientDispatcher } from '../src/server/httpClient.ts';
import { createAppServer, verifyApiKey } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { loginTestAdmin, TEST_AUTH_ENV } from './helpers/testAuth.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('server/security', () => {
  it('uses per-client undici dispatcher without modifying NODE_TLS_REJECT_UNAUTHORIZED', async () => {
    const orig = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    expect(createClientDispatcher(true, 1000)).toBeUndefined();
    const agent = createClientDispatcher(false, 1000);
    expect(agent).toBeDefined();
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe(orig);
    await agent?.close();
  });

  it('verifies API keys via SHA-256 + timingSafeEqual (401 on /api/*) and persists prefs', async () => {
    expect(verifyApiKey('abc', 'abc')).toBe(true);
    expect(verifyApiKey('abc', 'def')).toBe(false);
    expect(verifyApiKey(undefined, 'abc')).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'sb_http_'));
    tempDirs.push(dir);
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-token-value-1234567890abcdef',
      DB_PATH: join(dir, 'metrics.db'),
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
      FRAME_ANCESTORS: 'http://127.0.0.1:8080'
    });
    const db = new MetricsDB(settings.dbPath, settings.retentionDays);
    db.open();
    const snmp = new SnmpClient(settings);
    const state = new BridgeState(settings, db, snmp, {
      async poll() {
        return { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };
      },
      shutdown() {}
    });
    const server = createAppServer(settings, state);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const base = `http://127.0.0.1:${String(addr.port)}`;

    try {
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);

      const unauth = await fetch(`${base}/api/topology`);
      expect(unauth.status).toBe(401);

      const auth = await fetch(`${base}/api/topology`, {
        headers: { 'X-API-Key': settings.apiKey }
      });
      expect(auth.status).toBe(200);

      const adminCookie = await loginTestAdmin(base);
      const dataGet = await fetch(`${base}/topology/data`, {
        headers: { cookie: adminCookie }
      });
      expect(dataGet.status).toBe(200);
      expect(dataGet.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(dataGet.headers.get('permissions-policy')).toContain('camera=()');
      expect(dataGet.headers.get('content-security-policy')).toContain(
        "require-trusted-types-for 'script'"
      );
      expect(dataGet.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'self' http://127.0.0.1:8080"
      );

      // Legacy /topology/prefs endpoint has been removed (preferences live in localStorage)
      const prefsGone = await fetch(`${base}/topology/prefs`, {
        headers: { cookie: adminCookie }
      });
      expect(prefsGone.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
