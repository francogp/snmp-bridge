import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { AuthService, SESSION_RENEW_INTERVAL_SEC } from '../src/server/auth.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { updateManagedUser } from '../src/server/usersDb.ts';
import { MAX_AUTH_PASSWORD_LEN } from '../src/shared/auth.ts';
import { seedTestManagedUser, TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openDbs: MetricsDB[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDb(retentionDays = 30): { db: MetricsDB; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sb-auth-db-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'metrics.db');
  const db = new MetricsDB(dbPath, retentionDays);
  db.open();
  openDbs.push(db);
  return { db, dbPath };
}

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'false',
    OUI_LOOKUP_ENABLED: 'false',
    ...TEST_AUTH_ENV
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

describe('loadSettings auth validation', () => {
  it('loads valid super-admin credentials with defaults', () => {
    const s = loadTestSettings(baseEnv());
    expect(s.authPublicViewer).toBe(false);
    expect(s.authAdminUser).toBe('testadmin');
    expect(s.authSessionTtlSec).toBe(7 * 86400);
    expect(s.authCookieSecure).toBe('auto');
    expect(s.authSessionSecret).toHaveLength(64);
  });

  it('derives deterministic authSessionSecret via HKDF when unset', () => {
    const a = loadTestSettings(baseEnv());
    const b = loadTestSettings(baseEnv());
    expect(a.authSessionSecret).toBe(b.authSessionSecret);
  });

  it('rejects missing or placeholder admin credentials', () => {
    expect(() => loadTestSettings(baseEnv({ AUTH_ADMIN_USER: undefined }))).toThrow(
      /AUTH_ADMIN_USER/
    );
    expect(() =>
      loadTestSettings(baseEnv({ AUTH_ADMIN_PASS: 'change-me-strong-admin-password' }))
    ).toThrow(/AUTH_ADMIN_PASS/);
  });

  it('fails loudly when legacy AUTH_VIEWER_USER or AUTH_VIEWER_PASS is set', () => {
    expect(() => loadTestSettings(baseEnv({ AUTH_VIEWER_USER: 'legacyviewer' }))).toThrow(
      /AUTH_VIEWER_USER and AUTH_VIEWER_PASS were removed/i
    );
    expect(() => loadTestSettings(baseEnv({ AUTH_VIEWER_PASS: 'LegacyViewerPass!99' }))).toThrow(
      /AUTH_VIEWER_USER and AUTH_VIEWER_PASS were removed/i
    );
  });

  it('validates AUTH_SESSION_TTL_DAYS, AUTH_SESSION_SECRET, AUTH_COOKIE_SECURE, and RETENTION_DAYS max', () => {
    expect(() => loadTestSettings(baseEnv({ AUTH_SESSION_TTL_DAYS: '0' }))).toThrow(
      /AUTH_SESSION_TTL_DAYS/
    );
    expect(() => loadTestSettings(baseEnv({ AUTH_SESSION_TTL_DAYS: '91' }))).toThrow(
      /AUTH_SESSION_TTL_DAYS/
    );
    expect(() => loadTestSettings(baseEnv({ AUTH_SESSION_SECRET: 'too-short' }))).toThrow(
      /AUTH_SESSION_SECRET/
    );
    expect(() => loadTestSettings(baseEnv({ AUTH_COOKIE_SECURE: 'maybe' }))).toThrow(
      /AUTH_COOKIE_SECURE/
    );
    expect(() => loadTestSettings(baseEnv({ RETENTION_DAYS: '366' }))).toThrow(/RETENTION_DAYS/);

    const ok = loadTestSettings(
      baseEnv({
        AUTH_SESSION_TTL_DAYS: '14',
        AUTH_COOKIE_SECURE: 'true',
        RETENTION_DAYS: '365',
        AUTH_SESSION_SECRET: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8'
      })
    );
    expect(ok.authSessionTtlSec).toBe(14 * 86400);
    expect(ok.authCookieSecure).toBe('true');
    expect(ok.retentionDays).toBe(365);
  });
});

describe('SQLite v6 migration, rollups, and chunked cleanup', () => {
  it('migrates v5 DB additively to v6 preserving node_overrides and offline_nodes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-mig-v5-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '5');
      CREATE TABLE node_overrides (
        node_id TEXT PRIMARY KEY,
        display_name TEXT,
        node_kind TEXT,
        icon_kind TEXT,
        hypervisor_name TEXT,
        notes TEXT,
        saved INTEGER NOT NULL DEFAULT 0,
        alert_mode TEXT NOT NULL DEFAULT 'normal',
        detect_intruders INTEGER NOT NULL DEFAULT 0,
        wol_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO node_overrides VALUES ('dev:AA:BB:CC:DD:EE:FF', 'NAS', NULL, NULL, NULL, NULL, 1, 'critical', 0, 1, 100);
    `);
    raw.close();

    const db = new MetricsDB(dbPath, 30);
    db.open();
    openDbs.push(db);
    expect(SCHEMA_VERSION).toBe(30);
    expect(db.getMeta('schema_version')).toBe('30');
    expect(db.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:FF')?.display_name).toBe('NAS');
    expect(db.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:FF')?.wol_enabled).toBe(true);
  });

  it('rolls up raw samples preserving temp_c > 0 and serves gap-free unified reads across > 7d', async () => {
    const { db } = makeTempDb(30);
    const nowSec = 1_800_000_000;
    const baseHour = Math.floor(nowSec / 3600) * 3600;
    const oldHour = baseHour - 10 * 86_400;
    const recentHour = baseHour - 2 * 3_600;

    db.writeRouterSample(oldHour + 10, 20, 40, 100, 0);
    db.writeRouterSample(oldHour + 60, 40, 50, 100, 62);
    db.writeRouterSample(recentHour + 10, 15, 35, 200, 45);
    db.writeDeviceSample(oldHour + 10, 'srv', 10, 30, 100, 55);
    db.writeInterfaceSamples([
      [oldHour + 10, 'router', 'ether1', 'up', 1000, 10, 5],
      [oldHour + 60, 'router', 'ether1', 'up', 1000, 30, 15],
      [recentHour + 10, 'router', 'ether1', 'up', 1000, 12, 6]
    ]);

    db.rollupRawToHourly(nowSec, 30);
    const deleted = await db.cleanupOldChunked(nowSec, 30, 2);
    expect(deleted).toBe(5);

    const hist30d = db.getHistory(720, ['ether1'], 'router', 'switch', nowSec);
    expect(hist30d.bucket_seconds).toBe(3600);
    expect(hist30d.router).toHaveLength(2);
    expect(hist30d.router[0]?.cpu_pct_avg).toBe(30);
    expect(hist30d.router[0]?.cpu_pct_max).toBe(40);
    expect(hist30d.router[0]?.temp_c_avg).toBe(62);
    expect(hist30d.wans.get('ether1')).toHaveLength(2);
    expect(hist30d.wans.get('ether1')?.[0]?.rx_mbps_avg).toBe(20);
    expect(hist30d.wans.get('ether1')?.[0]?.rx_mbps_max).toBe(30);
    expect(hist30d.devices.get('srv')).toHaveLength(1);
  });

  it('aborts cleanupOldChunked cleanly when shouldAbort returns true', async () => {
    const { db } = makeTempDb(30);
    const nowSec = 1_800_000_000;
    const oldTs = nowSec - 15 * 86_400;
    for (let i = 0; i < 6; i += 1) {
      db.writeRouterSample(oldTs + i * 10, 10, 20, 100);
    }
    const deleted = await db.cleanupOldChunked(nowSec, 7, 2, () => true);
    expect(deleted).toBe(0);
  });
});

describe('AuthService sliding sessions and revocation', () => {
  it('renews sliding session only after 12h throttle window and revokes on credential change', async () => {
    const { db, dbPath } = makeTempDb(30);
    const settings1 = loadTestSettings(baseEnv({ DB_PATH: dbPath }));
    const auth1 = new AuthService(settings1, db, 1_000_000);
    const res = await auth1.authenticate(
      'testadmin',
      'StrongAdminPass!99',
      '::ffff:192.168.1.50',
      1_000_000
    );
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;

    const cookie = `sb_session=${res.rawToken}`;
    const early = auth1.resolveSession(cookie, 1_000_000 + 3600);
    expect(early?.shouldRenewCookie).toBe(false);

    const late = auth1.resolveSession(cookie, 1_000_000 + SESSION_RENEW_INTERVAL_SEC + 10);
    expect(late?.shouldRenewCookie).toBe(true);
    expect(late?.session.expiresAt).toBe(
      1_000_000 + SESSION_RENEW_INTERVAL_SEC + 10 + settings1.authSessionTtlSec
    );

    // Password rotation invalidates existing sessions immediately
    const settings2 = loadTestSettings(
      baseEnv({ DB_PATH: dbPath, AUTH_ADMIN_PASS: 'RotatedAdminPass!42' })
    );
    const auth2 = new AuthService(settings2, db, 1_000_000 + SESSION_RENEW_INTERVAL_SEC + 20);
    expect(auth2.resolveSession(cookie, 1_000_000 + SESSION_RENEW_INTERVAL_SEC + 20)).toBeNull();
  });

  it('authenticates SQLite managed users, enforces MAX_AUTH_PASSWORD_LEN, and revokes sessions', async () => {
    const { db, dbPath } = makeTempDb(30);
    const settings = loadTestSettings(baseEnv({ DB_PATH: dbPath }));
    const auth = new AuthService(settings, db, 1_000_000);
    const conn = db.getConnection();

    await seedTestManagedUser(conn, 'testadmin', {
      username: 'Ana',
      password: 'AnaStrongPassword!1',
      role: 'viewer',
      telegramChatId: '@AnaChat',
      nowTs: 1_000_000
    });
    await seedTestManagedUser(conn, 'testadmin', {
      username: 'SubAdmin',
      password: 'SubAdminPassword!1',
      role: 'admin',
      nowTs: 1_000_000
    });

    expect(auth.isSuperAdmin('TESTADMIN')).toBe(true);
    expect(auth.isSuperAdmin('SubAdmin')).toBe(false);
    expect(auth.getSuperAdminUsername()).toBe('testadmin');

    // Oversized password rejected pre-scrypt
    const tooLong = await auth.authenticate(
      'Ana',
      'x'.repeat(MAX_AUTH_PASSWORD_LEN + 1),
      '127.0.0.1',
      1_000_000
    );
    expect(tooLong.status).toBe('invalid_credentials');

    // Valid viewer login + delivery authorization
    const login = await auth.authenticate('ana', 'AnaStrongPassword!1', '127.0.0.1', 1_000_001);
    expect(login.status).toBe('ok');
    if (login.status !== 'ok') return;

    const contacts = auth.listActiveAccountContacts();
    expect(contacts.get('testadmin')).toEqual({ role: 'admin', assignedChatId: null });
    expect(contacts.get('ana')).toEqual({ role: 'viewer', assignedChatId: '@anachat' });
    expect(contacts.get('subadmin')).toEqual({ role: 'admin', assignedChatId: null });

    expect(auth.isDeliveryAuthorized('ana', '@AnaChat')).toBe(true);
    expect(auth.isDeliveryAuthorized('ana', '999999999')).toBe(false);
    expect(auth.isDeliveryAuthorized('subadmin', '999999999')).toBe(true);
    expect(auth.isDeliveryAuthorized('testadmin', '-1005785295871')).toBe(true);

    // Revoking sessions clears LRU cache and DB
    const anaCookie = `sb_session=${login.rawToken}`;
    expect(auth.resolveSession(anaCookie, 1_000_010)?.session.username).toBe('Ana');
    updateManagedUser(
      conn,
      { username_lower: 'ana', active: false, now_ts: 1_000_020 },
      'testadmin'
    );
    auth.revokeUserSessions('ana');
    expect(auth.resolveSession(anaCookie, 1_000_020)).toBeNull();
    expect(auth.isDeliveryAuthorized('ana', '@AnaChat')).toBe(false);
    expect(auth.listActiveAccountContacts().has('ana')).toBe(false);
  });
});
