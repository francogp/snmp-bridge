import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import {
  getUserTelegramSettings,
  replaceUserNodeTelegramAlerts,
  upsertTelegramDeliveryStates,
  upsertUserTelegramSettings
} from '../src/server/telegramDb.ts';
import {
  createManagedUser,
  deleteManagedUserCascade,
  findChatIdOwnerInDb,
  getManagedUser,
  listManagedUsers,
  updateManagedUser,
  UserConflictError
} from '../src/server/usersDb.ts';

const tempDirs: string[] = [];
const openDbs: MetricsDB[] = [];

function makeV9DbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v9-'));
  tempDirs.push(dir);
  return join(dir, 'metrics.db');
}

function trackDb(db: MetricsDB): MetricsDB {
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite v8 -> v9 migration and usersDb', () => {
  it('migrates a v8 database additively to v9, purges legacy viewer sessions, and skips migrateV7ToV8', () => {
    const dbPath = makeV9DbPath();
    // Seed a v8 database using current schema then downgrade schema_version to 8
    const seed = new MetricsDB(dbPath, 7);
    seed.open();
    const seedConn = seed.getConnection();
    seedConn.exec('DROP TABLE IF EXISTS auth_users;');
    seedConn.exec('DROP INDEX IF EXISTS idx_auth_sessions_username_lower;');
    seedConn.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run();
    // Insert a legacy v7 wifi_weak_rssi key to verify migrateV7ToV8 does NOT re-run on v8 -> v9
    seedConn
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('ui_thresholds_v1', ?)")
      .run(JSON.stringify({ global: { wifi_weak_rssi: -77 } }));
    seedConn
      .prepare(
        `INSERT INTO auth_sessions (token_hash, username, role, cred_fingerprint, created_at, expires_at)
         VALUES ('h_admin', 'franco', 'admin', 'fp1', 100, 999999),
                ('h_viewer', 'oldviewer', 'viewer', 'fp2', 100, 999999)`
      )
      .run();
    seed.close();

    const upgraded = trackDb(new MetricsDB(dbPath, 7));
    upgraded.open();
    const conn = upgraded.getConnection();

    expect(SCHEMA_VERSION).toBe(16);
    const verRow = conn.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(verRow.value).toBe('16');

    // auth_users and index exist
    const indexes = conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    expect(indexes.some((i) => i.name === 'idx_auth_users_active')).toBe(true);
    expect(indexes.some((i) => i.name === 'idx_auth_sessions_username_lower')).toBe(true);

    // legacy viewer session purged, admin session preserved
    const sessions = conn.prepare('SELECT token_hash FROM auth_sessions').all() as Array<{
      token_hash: string;
    }>;
    expect(sessions.map((s) => s.token_hash)).toEqual(['h_admin']);

    // migrateV7ToV8 did NOT re-run (wifi_weak_rssi sentinel untouched)
    const thrRow = conn.prepare("SELECT value FROM meta WHERE key = 'ui_thresholds_v1'").get() as {
      value: string;
    };
    expect(JSON.parse(thrRow.value)).toMatchObject({ global: { wifi_weak_rssi: -77 } });
  });

  it('enforces CHECK constraints, UNIQUE non-null chat IDs, and case-insensitive uniqueness', () => {
    const db = trackDb(new MetricsDB(makeV9DbPath(), 7));
    db.open();
    const conn = db.getConnection();

    // Multiple NULL telegram_chat_id values are allowed
    createManagedUser(
      conn,
      {
        username: 'AdminOne',
        role: 'admin',
        password_salt: 'aa',
        password_hash: 'bb',
        active: true,
        telegram_chat_id: null,
        now_ts: 100
      },
      'franco'
    );
    createManagedUser(
      conn,
      {
        username: 'ViewerNoChat',
        role: 'viewer',
        password_salt: 'cc',
        password_hash: 'dd',
        active: true,
        telegram_chat_id: null,
        now_ts: 100
      },
      'franco'
    );
    createManagedUser(
      conn,
      {
        username: 'Ana',
        role: 'viewer',
        password_salt: 'ee',
        password_hash: 'ff',
        active: true,
        telegram_chat_id: '@MiCanal',
        now_ts: 100
      },
      'franco'
    );

    expect(listManagedUsers(conn).map((u) => u.username_lower)).toEqual([
      'adminone',
      'ana',
      'viewernochat'
    ]);
    expect(getManagedUser(conn, 'ana')?.telegram_chat_id).toBe('@micanal');

    // Duplicate username (case-insensitive)
    expect(() =>
      createManagedUser(
        conn,
        {
          username: 'ANA',
          role: 'viewer',
          password_salt: '11',
          password_hash: '22',
          active: true,
          telegram_chat_id: null,
          now_ts: 101
        },
        'franco'
      )
    ).toThrow(UserConflictError);

    // Duplicate chat ID (case-insensitive)
    expect(() =>
      createManagedUser(
        conn,
        {
          username: 'bob',
          role: 'viewer',
          password_salt: '11',
          password_hash: '22',
          active: true,
          telegram_chat_id: '@MICANAL',
          now_ts: 101
        },
        'franco'
      )
    ).toThrow(UserConflictError);

    // Raw CHECK constraint rejects mixed-case username_lower
    const rawConn: Database = conn;
    expect(() =>
      rawConn
        .prepare(
          `INSERT INTO auth_users (username_lower, username, role, password_salt, password_hash, active, telegram_chat_id, created_at, updated_at)
           VALUES ('Bad', 'Bad', 'viewer', 'aa', 'bb', 1, NULL, 1, 1)`
        )
        .run()
    ).toThrow(/CHECK constraint/i);
  });

  it('checks findChatIdOwnerInDb across auth_users and active admins only (ignores orphan legacy viewers)', () => {
    const db = trackDb(new MetricsDB(makeV9DbPath(), 7));
    db.open();
    const conn = db.getConnection();

    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '@SuperAdminChat',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: null,
      updated_at: 100
    });
    upsertUserTelegramSettings(conn, {
      username_lower: 'legacy_viewer_orphan',
      enabled: true,
      chat_id: '555666777',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: null,
      updated_at: 100
    });

    expect(findChatIdOwnerInDb(conn, '@superadminchat', 'franco')).toBe('franco');
    expect(findChatIdOwnerInDb(conn, '@superadminchat', 'franco', 'franco')).toBeNull();
    expect(findChatIdOwnerInDb(conn, '555666777', 'franco')).toBeNull();

    // Deactivated managed admin's chat_id in user_telegram_settings must not block reuse
    createManagedUser(
      conn,
      {
        username: 'oldadmin',
        role: 'admin',
        password_salt: 'aa',
        password_hash: 'bb',
        active: false,
        telegram_chat_id: null,
        now_ts: 150
      },
      'franco'
    );
    upsertUserTelegramSettings(conn, {
      username_lower: 'oldadmin',
      enabled: true,
      chat_id: '@OldAdminChat',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: null,
      updated_at: 150
    });
    expect(findChatIdOwnerInDb(conn, '@oldadminchat', 'franco')).toBeNull();
  });

  it('revokes sessions, clears invalidated delivery state on update, and cascades on delete', () => {
    const db = trackDb(new MetricsDB(makeV9DbPath(), 7));
    db.open();
    const conn = db.getConnection();

    createManagedUser(
      conn,
      {
        username: 'ana',
        role: 'viewer',
        password_salt: 'aa',
        password_hash: 'bb',
        active: true,
        telegram_chat_id: '111222333',
        now_ts: 100
      },
      'franco'
    );
    conn
      .prepare(
        `INSERT INTO auth_sessions (token_hash, username, role, cred_fingerprint, created_at, expires_at)
         VALUES ('tok_ana', 'Ana', 'viewer', 'fp', 100, 999999)`
      )
      .run();
    upsertUserTelegramSettings(conn, {
      username_lower: 'ana',
      enabled: true,
      chat_id: null,
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: null,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(
      conn,
      'ana',
      'dev:aa:bb:cc:dd:ee:ff',
      { disconnect: 'alert_and_recovery' },
      100
    );
    upsertTelegramDeliveryStates(conn, [
      {
        username_lower: 'ana',
        node_id: 'dev:aa:bb:cc:dd:ee:ff',
        alert_key: 'disconnect',
        state: 'sent',
        first_seen_ts: 100,
        last_seen_ts: 100,
        last_sent_ts: 100
      }
    ]);

    // Changing telegram_chat_id clears telegram_delivery_state
    const chatUpdated = updateManagedUser(
      conn,
      { username_lower: 'ana', telegram_chat_id: '444555666', now_ts: 200 },
      'franco'
    );
    expect(chatUpdated?.next.telegram_chat_id).toBe('444555666');
    const dsAfterChat = conn
      .prepare("SELECT COUNT(*) AS c FROM telegram_delivery_state WHERE username_lower = 'ana'")
      .get() as { c: number };
    expect(dsAfterChat.c).toBe(0);

    // Deactivating revokes sessions
    updateManagedUser(conn, { username_lower: 'ana', active: false, now_ts: 300 }, 'franco');
    const sessAfterBan = conn
      .prepare("SELECT COUNT(*) AS c FROM auth_sessions WHERE LOWER(username) = 'ana'")
      .get() as { c: number };
    expect(sessAfterBan.c).toBe(0);

    // Delete cascades across all user tables
    expect(deleteManagedUserCascade(conn, 'ana')).toBe(true);
    expect(deleteManagedUserCascade(conn, 'ana')).toBe(false);
    expect(getManagedUser(conn, 'ana')).toBeNull();
    expect(getUserTelegramSettings(conn, 'ana')).toBeNull();
    const alertsLeft = conn
      .prepare("SELECT COUNT(*) AS c FROM user_node_telegram_alerts WHERE username_lower = 'ana'")
      .get() as { c: number };
    expect(alertsLeft.c).toBe(0);
  });
});
