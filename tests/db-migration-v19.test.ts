import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { LocationMutationError, MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import {
  loginTestAdmin,
  loginTestViewer,
  seedTestManagedUser,
  TEST_AUTH_ENV,
  TEST_VIEWER_PASS,
  TEST_VIEWER_USER
} from './helpers/testAuth.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('DB migration v18 -> v19 (locations.sort_order)', () => {
  it('adds sort_order column defaulting to 0 while preserving existing rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb_v19_'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');

    const fresh = new MetricsDB(dbPath, 30);
    fresh.open();
    fresh.close();

    // Simulate legacy v18 schema without locations.sort_order
    const raw = new Database(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS locations;
      CREATE TABLE locations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        parent_id INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO locations (id, name, parent_id, created_at, updated_at)
        VALUES (1, 'Octavo Piso', NULL, 100, 100),
               (2, 'Subsuelo', NULL, 100, 100),
               (3, 'Planta baja', NULL, 100, 100);
      UPDATE meta SET value = '18' WHERE key = 'schema_version';
    `);
    raw.close();

    const upgraded = new MetricsDB(dbPath, 30);
    upgraded.open();
    try {
      expect(SCHEMA_VERSION).toBe(20);
      expect(upgraded.getMeta('schema_version')).toBe('20');
      const locs = upgraded.listLocations();
      expect(locs.map((l) => [l.id, l.name, l.sort_order])).toEqual([
        [1, 'Octavo Piso', 0],
        [3, 'Planta baja', 0],
        [2, 'Subsuelo', 0]
      ]);

      const reordered = upgraded.reorderLocationSiblings(null, [2, 3, 1], 200);
      const byId = new Map(reordered.map((l) => [l.id, l.sort_order]));
      expect(byId.get(2)).toBe(0);
      expect(byId.get(3)).toBe(1);
      expect(byId.get(1)).toBe(2);

      // Invalid reorder inputs fail loudly
      expect(() => upgraded.reorderLocationSiblings(null, [2, 2, 1], 201)).toThrow(
        LocationMutationError
      );
      expect(() => upgraded.reorderLocationSiblings(null, [2, 3], 202)).toThrow(
        LocationMutationError
      );
      expect(() => upgraded.reorderLocationSiblings(null, [2, 3, 999], 203)).toThrow(
        LocationMutationError
      );
    } finally {
      upgraded.close();
    }
  });

  it('enforces auth, CSRF, and validation on PUT /topology/admin/locations/reorder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb_v19_http_'));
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
    const a = db.createLocation('Octavo Piso', null, 100);
    const b = db.createLocation('Subsuelo', null, 101);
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
      const unauth = await fetch(`${base}/topology/admin/locations/reorder`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent_id: null, ordered_ids: [b.id, a.id] })
      });
      expect(unauth.status).toBe(401);

      await seedTestManagedUser(db.getConnection(), TEST_AUTH_ENV.AUTH_ADMIN_USER ?? '', {
        username: TEST_VIEWER_USER,
        password: TEST_VIEWER_PASS,
        role: 'viewer'
      });
      const viewerCookie = await loginTestViewer(base);
      const viewerRes = await fetch(`${base}/topology/admin/locations/reorder`, {
        method: 'PUT',
        headers: { cookie: viewerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ parent_id: null, ordered_ids: [b.id, a.id] })
      });
      expect(viewerRes.status).toBe(403);

      const adminCookie = await loginTestAdmin(base);
      const wrongCt = await fetch(`${base}/topology/admin/locations/reorder`, {
        method: 'PUT',
        headers: { cookie: adminCookie },
        body: '{}'
      });
      expect(wrongCt.status).toBe(415);

      const badBody = await fetch(`${base}/topology/admin/locations/reorder`, {
        method: 'PUT',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ parent_id: null, ordered_ids: [] })
      });
      expect(badBody.status).toBe(400);

      const ok = await fetch(`${base}/topology/admin/locations/reorder`, {
        method: 'PUT',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ parent_id: null, ordered_ids: [b.id, a.id] })
      });
      expect(ok.status).toBe(200);
      const payload = (await ok.json()) as {
        locations: Array<{ id: number; sort_order: number }>;
      };
      const byId = new Map(payload.locations.map((l) => [l.id, l.sort_order]));
      expect(byId.get(b.id)).toBe(0);
      expect(byId.get(a.id)).toBe(1);
    } finally {
      server.close();
      db.close();
    }
  });
});
