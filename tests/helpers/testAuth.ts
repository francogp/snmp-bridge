/**
 * Shared authentication fixtures and HTTP login helpers for test suites.
 */
import { Database } from 'node:sqlite';

import { hashPasswordAsync } from '../../src/server/auth.ts';
import { LEGACY_ENV_VARS, loadSettings, type Settings } from '../../src/server/config.ts';
import { CredentialVault } from '../../src/server/credentialVault.ts';
import { VAULT_SCHEMA_SQL } from '../../src/server/credentialVaultSchema.ts';
import { importEnvCredentialsIntoDb } from '../../src/server/importEnvCredentials.ts';
import { parseSensorConfig } from '../../src/server/sensorConfig.ts';
import { createManagedUser } from '../../src/server/usersDb.ts';
import { materializeSettingsFromVault } from '../../src/server/vaultRuntime.ts';
import type { AuthRole } from '../../src/shared/auth.ts';
import { SENSOR_DHCP_ALLOWLIST_META_KEY } from '../../src/shared/vault.ts';

export const TEST_VIEWER_USER = 'testviewer';
export const TEST_VIEWER_PASS = 'StrongViewerPass!99';
const TEST_VAULT_MASTER_KEY = Buffer.alloc(32, 0x5a).toString('base64');

export const TEST_AUTH_ENV: Readonly<Record<string, string>> = {
  AUTH_ADMIN_USER: 'testadmin',
  AUTH_ADMIN_PASS: 'StrongAdminPass!99',
  VAULT_MASTER_KEY: TEST_VAULT_MASTER_KEY
};

/**
 * Test-only helper that migrates legacy env vars through the real
 * `importEnvCredentialsIntoDb` -> `CredentialVault` -> `materializeSettingsFromVault`
 * pipeline on an in-memory SQLite DB, preserving strict `loadSettings()` rejection in prod.
 */
export function loadTestSettings(env: NodeJS.ProcessEnv): Settings {
  const cleanEnv: NodeJS.ProcessEnv = { ...env };
  if (!cleanEnv.VAULT_MASTER_KEY) {
    cleanEnv.VAULT_MASTER_KEY = TEST_VAULT_MASTER_KEY;
  }
  const hasLegacy = [...LEGACY_ENV_VARS].some((k) => Boolean(cleanEnv[k]?.trim()));
  for (const k of LEGACY_ENV_VARS) {
    delete cleanEnv[k];
  }
  const base = loadSettings(cleanEnv);
  if (!hasLegacy) return base;
  const conn = new Database(':memory:');
  try {
    conn.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    conn.exec(VAULT_SCHEMA_SQL);
    importEnvCredentialsIntoDb(
      conn,
      {
        ...env,
        LAN_CIDRS: '0.0.0.0/0,::/0',
        VAULT_MASTER_KEY: cleanEnv.VAULT_MASTER_KEY
      },
      { actor: 'test-fixture' }
    );
    const vault = new CredentialVault(conn, cleanEnv.VAULT_MASTER_KEY);
    try {
      vault.rewrapAllIfNeeded('test-fixture', '127.0.0.1');
      const dhcpRow = conn
        .prepare('SELECT value FROM meta WHERE key = ?')
        .get(SENSOR_DHCP_ALLOWLIST_META_KEY) as { value?: string } | undefined;
      let dhcpList: string[] = [];
      if (dhcpRow?.value) {
        try {
          const parsed: unknown = JSON.parse(dhcpRow.value);
          if (Array.isArray(parsed)) {
            dhcpList = parsed.filter((v): v is string => typeof v === 'string');
          }
        } catch {
          dhcpList = [];
        }
      }
      const materialized = materializeSettingsFromVault(base, vault, dhcpList);
      const parsedSensor = parseSensorConfig(env);
      return {
        ...materialized,
        sensor: {
          ...materialized.sensor,
          enabled: materialized.sensor.enabled || parsedSensor.enabled,
          tokenHashes: parsedSensor.tokenHashes
        }
      };
    } finally {
      vault.dispose();
    }
  } finally {
    conn.close();
  }
}

export async function loginTestUser(
  baseUrl: string,
  username: string,
  password: string
): Promise<string> {
  const res = await fetch(`${baseUrl}/topology/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  if (!res.ok) {
    throw new Error(`Test login failed (${String(res.status)}) for ${username}`);
  }
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) {
    throw new Error('Test login did not return a Set-Cookie header');
  }
  return setCookie.split(';')[0] ?? '';
}

export async function seedTestManagedUser(
  conn: Database,
  superAdminLower: string,
  opts: {
    readonly username: string;
    readonly password: string;
    readonly role: AuthRole;
    readonly telegramChatId?: string | null;
    readonly active?: boolean;
    readonly nowTs?: number;
  }
): Promise<void> {
  const { saltHex, hashHex } = await hashPasswordAsync(opts.password);
  createManagedUser(
    conn,
    {
      username: opts.username,
      role: opts.role,
      password_salt: saltHex,
      password_hash: hashHex,
      active: opts.active ?? true,
      telegram_chat_id: opts.telegramChatId ?? null,
      now_ts: opts.nowTs ?? Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
    },
    superAdminLower
  );
}

export function loginTestAdmin(baseUrl: string): Promise<string> {
  return loginTestUser(
    baseUrl,
    TEST_AUTH_ENV.AUTH_ADMIN_USER ?? '',
    TEST_AUTH_ENV.AUTH_ADMIN_PASS ?? ''
  );
}

export function loginTestViewer(baseUrl: string): Promise<string> {
  return loginTestUser(baseUrl, TEST_VIEWER_USER, TEST_VIEWER_PASS);
}
