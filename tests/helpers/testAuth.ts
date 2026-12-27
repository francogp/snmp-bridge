/**
 * Shared authentication fixtures and HTTP login helpers for test suites.
 */
import type { Database } from 'node:sqlite';

import { hashPasswordAsync } from '../../src/server/auth.ts';
import { createManagedUser } from '../../src/server/usersDb.ts';
import type { AuthRole } from '../../src/shared/auth.ts';

export const TEST_VIEWER_USER = 'testviewer';
export const TEST_VIEWER_PASS = 'StrongViewerPass!99';

export const TEST_AUTH_ENV: Readonly<Record<string, string>> = {
  AUTH_ADMIN_USER: 'testadmin',
  AUTH_ADMIN_PASS: 'StrongAdminPass!99'
};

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
