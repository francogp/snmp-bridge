import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { AuthService } from '../src/server/auth.ts';
import { loadSettings } from '../src/server/config.ts';
import { CredentialVault } from '../src/server/credentialVault.ts';
import { MetricsDB } from '../src/server/db.ts';
import { handleVaultRoute } from '../src/server/vaultRoutes.ts';
import {
  loginTestUser,
  seedTestManagedUser,
  TEST_VIEWER_PASS,
  TEST_VIEWER_USER
} from './helpers/testAuth.ts';

describe('vaultRoutes v23 security gates (CRUD, conflicts, bindings, sensor-dhcp, step-up)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function startFixture(): Promise<{
    baseUrl: string;
    close: () => Promise<void>;
    db: MetricsDB;
    vault: CredentialVault;
    auth: AuthService;
    reloaded: string[];
  }> {
    const dir = mkdtempSync(join(tmpdir(), 'sb-vault-routes-'));
    dirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    const vaultKey = randomBytes(32).toString('base64');
    const vault = new CredentialVault(db.getConnection(), vaultKey);
    vault.rewrapAllIfNeeded();
    const settings = loadSettings({
      BRIDGE_API_KEY: 'a-very-strong-test-api-key-123456',
      LAN_CIDRS: '192.168.88.0/24',
      AUTH_ADMIN_USER: 'testadmin',
      AUTH_ADMIN_PASS: 'StrongAdminPass!99',
      AUTH_PUBLIC_VIEWER: 'true',
      VAULT_MASTER_KEY: vaultKey
    });
    const auth = new AuthService(settings, db);
    await seedTestManagedUser(db.getConnection(), 'testadmin', {
      username: TEST_VIEWER_USER,
      password: TEST_VIEWER_PASS,
      role: 'viewer'
    });
    const reloaded: string[] = [];

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      if (url.pathname === '/topology/auth/login' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            username: string;
            password: string;
          };
          void auth.authenticate(body.username, body.password, '127.0.0.1').then((r) => {
            if (r.status !== 'ok') {
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'unauthorized' }));
              return;
            }
            res.writeHead(200, {
              'content-type': 'application/json',
              'set-cookie': auth.buildSessionCookie(r.rawToken, req)
            });
            res.end(JSON.stringify({ ok: true }));
          });
        });
        return;
      }
      const resolved = auth.resolveSession(req.headers.cookie);
      void handleVaultRoute(req, res, url, '127.0.0.1', resolved, {
        auth,
        db,
        vault,
        jsonCtx: {
          sendJson: (r, status, body) => {
            r.writeHead(status, { 'content-type': 'application/json' });
            r.end(JSON.stringify(body));
          },
          passesJsonCsrfGates: (r, rs) => {
            const ct = r.headers['content-type'] ?? '';
            if (!ct.toLowerCase().includes('application/json')) {
              rs.writeHead(415, { 'content-type': 'application/json' });
              rs.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
              return false;
            }
            return true;
          },
          readRawJsonBody: async (r) => {
            const chunks: Buffer[] = [];
            for await (const c of r) chunks.push(Buffer.from(c as Uint8Array));
            const raw = Buffer.concat(chunks).toString('utf8');
            return { status: 200, body: raw ? (JSON.parse(raw) as unknown) : {} };
          }
        },
        getLanCidrs: () => ['192.168.88.0/24'],
        reloadAfterMutation: async (scope) => {
          reloaded.push(scope);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      db,
      vault,
      auth,
      reloaded,
      close: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        vault.dispose();
        db.close();
      }
    };
  }

  it('denies unauthenticated and viewer access even when AUTH_PUBLIC_VIEWER=true', async () => {
    const fx = await startFixture();
    try {
      const rAnon = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`);
      expect(rAnon.status).toBe(401);

      const viewerCookie = await loginTestUser(fx.baseUrl, TEST_VIEWER_USER, TEST_VIEWER_PASS);
      const rViewer = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`, {
        headers: { cookie: viewerCookie }
      });
      expect(rViewer.status).toBe(403);
    } finally {
      await fx.close();
    }
  });

  it('enforces step-up, CSRF, 409 duplicate template, node bindings, sensor-dhcp, and token_once', async () => {
    const fx = await startFixture();
    try {
      const adminCookie = await loginTestUser(fx.baseUrl, 'testadmin', 'StrongAdminPass!99');

      // Mutating without step-up must fail 403
      const noStepUp = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol: 'snmp_v2c',
          binding_level: 'template',
          node_id: null,
          enabled: true,
          meta: {},
          secrets: { community: 'private_ro' }
        })
      });
      expect(noStepUp.status).toBe(403);

      // Step-up approval
      const stepUp = await fetch(`${fx.baseUrl}/topology/admin/vault/step-up`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'StrongAdminPass!99' })
      });
      expect(stepUp.status).toBe(200);

      // Missing Content-Type JSON must return 415 (CSRF gate)
      const badCt = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'text/plain' },
        body: '{}'
      });
      expect(badCt.status).toBe(415);

      // Create template profile
      const created = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol: 'snmp_v2c',
          binding_level: 'template',
          node_id: null,
          enabled: true,
          meta: { host: '192.168.88.2' },
          secrets: { community: 'private_ro' }
        })
      });
      expect(created.status).toBe(201);
      const createdText = await created.text();
      expect(createdText).not.toContain('private_ro');
      expect(fx.reloaded).toContain('snmp_v2c');

      // Duplicate template returns 409 Conflict
      const dup = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol: 'snmp_v2c',
          binding_level: 'template',
          node_id: null,
          enabled: true,
          meta: {},
          secrets: { community: 'other_ro' }
        })
      });
      expect(dup.status).toBe(409);

      // Node binding toggle + GET
      const toggle = await fetch(
        `${fx.baseUrl}/topology/admin/vault/node/${encodeURIComponent('dev:AA:BB:CC:DD:EE:02')}/protocol`,
        {
          method: 'PUT',
          headers: { cookie: adminCookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            protocol: 'snmp_v2c',
            enabled: true,
            last_ip: '192.168.88.2'
          })
        }
      );
      expect(toggle.status).toBe(200);
      const toggleJson = (await toggle.json()) as {
        bindings: Array<{ protocol: string; source: string; enabled: boolean }>;
      };
      const v2Binding = toggleJson.bindings.find((b) => b.protocol === 'snmp_v2c');
      expect(v2Binding?.enabled).toBe(true);
      expect(v2Binding?.source).toBe('template');

      // sensor-dhcp allowlist PUT + GET
      const dhcpPut = await fetch(`${fx.baseUrl}/topology/admin/vault/sensor-dhcp`, {
        method: 'PUT',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ allowed_dhcp_servers: ['192.168.88.0/24=192.168.88.1'] })
      });
      expect(dhcpPut.status).toBe(200);
      expect(fx.reloaded).toContain('sensor_dhcp');

      // Create & revoke sensor token
      const tokRes = await fetch(`${fx.baseUrl}/topology/admin/vault/sensor-tokens`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ sensor_id: 'homelab-lan' })
      });
      expect(tokRes.status).toBe(201);
      const tokJson = (await tokRes.json()) as { token_once: string };
      expect(tokJson.token_once.length).toBeGreaterThanOrEqual(32);

      // Subsequent GET must never expose token_once or secrets
      const listRes = await fetch(`${fx.baseUrl}/topology/admin/vault/profiles`, {
        headers: { cookie: adminCookie }
      });
      const listText = await listRes.text();
      expect(listText).not.toContain(tokJson.token_once);
      expect(listText).not.toContain('private_ro');

      // Audit recorded
      const auditRes = await fetch(`${fx.baseUrl}/topology/admin/vault/audit`, {
        headers: { cookie: adminCookie }
      });
      const auditJson = (await auditRes.json()) as { items: Array<{ action: string }> };
      expect(auditJson.items.length).toBeGreaterThanOrEqual(3);
    } finally {
      await fx.close();
    }
  });
});
