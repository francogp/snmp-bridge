import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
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

describe('db backup snapshot & endpoint', () => {
  it('creates a consistent standalone SQLite backup via VACUUM INTO', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb_backup_unit_'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 30);
    db.open();
    try {
      db.createLocation('Oficinas', null, 1_700_000_000);
      const dest = join(dir, 'backup.db');
      db.createBackupSnapshot(dest);
      expect(existsSync(dest)).toBe(true);

      const copy = new Database(dest, { readOnly: true });
      try {
        const chk = copy.prepare('PRAGMA quick_check').get() as { quick_check: string };
        expect(chk.quick_check).toBe('ok');
        const ver = copy.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
          value: string;
        };
        expect(ver.value).toBe(String(SCHEMA_VERSION));
        const locs = copy.prepare('SELECT name FROM locations').all() as Array<{ name: string }>;
        expect(locs).toEqual([{ name: 'Oficinas' }]);
      } finally {
        copy.close();
      }
    } finally {
      db.close();
    }
  });

  it('streams a downloadable SQLite backup to admin and cleans up temp file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb_backup_http_'));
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
    db.createLocation('Planta baja', null, 1_700_000_000);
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
      const unauth = await fetch(`${base}/topology/admin/db-backup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      expect(unauth.status).toBe(401);

      // Authenticated viewer must receive 403
      await seedTestManagedUser(db.getConnection(), TEST_AUTH_ENV.AUTH_ADMIN_USER ?? '', {
        username: TEST_VIEWER_USER,
        password: TEST_VIEWER_PASS,
        role: 'viewer'
      });
      const viewerCookie = await loginTestViewer(base);
      const viewerRes = await fetch(`${base}/topology/admin/db-backup`, {
        method: 'POST',
        headers: { cookie: viewerCookie, 'content-type': 'application/json' },
        body: '{}'
      });
      expect(viewerRes.status).toBe(403);

      const adminCookie = await loginTestAdmin(base);
      const wrongCt = await fetch(`${base}/topology/admin/db-backup`, {
        method: 'POST',
        headers: { cookie: adminCookie }
      });
      expect(wrongCt.status).toBe(415);

      const res = await fetch(`${base}/topology/admin/db-backup`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: '{}'
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-disposition')).toMatch(
        /^attachment; filename="snmp-bridge-backup-\d{8}-\d{6}\.db"$/
      );

      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.subarray(0, 15).toString('utf8')).toBe('SQLite format 3');

      const downloadedPath = join(dir, 'downloaded.db');
      writeFileSync(downloadedPath, bytes);
      const verify = new Database(downloadedPath, { readOnly: true });
      try {
        const chk = verify.prepare('PRAGMA quick_check').get() as { quick_check: string };
        expect(chk.quick_check).toBe('ok');
        const locs = verify.prepare('SELECT name FROM locations').all() as Array<{ name: string }>;
        expect(locs).toEqual([{ name: 'Planta baja' }]);
      } finally {
        verify.close();
      }

      // Allow close handler to unlink temporary snapshot
      await new Promise((resolve) => setTimeout(resolve, 50));
      const tmpDir = join(dir, '.tmp');
      const leftover = existsSync(tmpDir)
        ? readdirSync(tmpDir).filter((f) => f.startsWith('snmp-bridge-backup-'))
        : [];
      expect(leftover).toEqual([]);
    } finally {
      server.close();
      db.close();
    }
  });
});
