/**
 * Session-based authentication service with scrypt hashing, sliding 7-day sessions
 * (12-hour renewal throttle), bounded LRU RAM cache, and per-IP rate limiting.
 */
import {
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual
} from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { type AuthRole, type AuthSessionPayload, MAX_AUTH_PASSWORD_LEN } from '../shared/auth.ts';
import { normalizeTelegramChatId } from '../shared/telegram.ts';
import { STEP_UP_TTL_SEC } from '../shared/vault.ts';
import { type AuthCookieSecureMode, type Settings, stripIpv4Mapped } from './config.ts';
import type { MetricsDB } from './db.ts';
import { setLruEntry } from './lruMap.ts';
import { getManagedUser, listManagedUsers } from './usersDb.ts';

const SESSION_COOKIE_NAME = 'sb_session';
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SALT_BYTES = 16;
const SESSION_TOKEN_BYTES = 32;
export const SESSION_RENEW_INTERVAL_SEC = 43_200;
const MAX_CACHED_SESSIONS = 1_024;
const RATE_LIMIT_MAX_FAILURES = 10;
const RATE_LIMIT_WINDOW_SEC = 900;
const RATE_LIMIT_MAX_IPS = 2_048;
const MS_PER_SECOND = 1_000;

interface AccountEntry {
  readonly username: string;
  readonly usernameLower: string;
  readonly role: AuthRole;
  readonly salt: Buffer;
  readonly hash: Buffer;
  readonly credFingerprint: string;
}

export interface ActiveAccountContact {
  readonly role: AuthRole;
  readonly assignedChatId: string | null;
}

export interface ActiveSession {
  readonly username: string;
  readonly role: AuthRole;
  readonly expiresAt: number;
}

interface CachedAuthSession {
  readonly username: string;
  readonly role: AuthRole;
  readonly credFingerprint: string;
  readonly expiresAt: number;
}

export interface ResolvedSession {
  readonly session: ActiveSession;
  readonly rawToken: string;
  readonly tokenHash: string;
  readonly shouldRenewCookie: boolean;
}

export type StepUpResult =
  | { readonly status: 'ok'; readonly expiresAt: number }
  | { readonly status: 'invalid_password' }
  | { readonly status: 'session_revoked' };

export type AuthenticateResult =
  | { readonly status: 'ok'; readonly rawToken: string; readonly session: ActiveSession }
  | { readonly status: 'invalid_credentials' }
  | { readonly status: 'rate_limited'; readonly retryAfterSec: number };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    scrypt(
      password,
      salt,
      SCRYPT_KEYLEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      (err, derivedKey) => {
        if (err) rejectPromise(err);
        else resolvePromise(derivedKey);
      }
    );
  });
}

export async function hashPasswordAsync(
  password: string
): Promise<{ readonly saltHex: string; readonly hashHex: string }> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await scryptAsync(password, salt);
  return { saltHex: salt.toString('hex'), hashHex: hash.toString('hex') };
}

function computeCredFingerprint(
  secret: string,
  role: AuthRole,
  username: string,
  password: string
): string {
  return createHmac('sha256', secret)
    .update(`${role}\u0000${username.toLowerCase()}\u0000${password}`, 'utf8')
    .digest('hex');
}

function computeManagedFingerprint(
  secret: string,
  role: AuthRole,
  usernameLower: string,
  passwordHashHex: string,
  active: boolean
): string {
  return createHmac('sha256', secret)
    .update(
      `${role}\u0000${usernameLower}\u0000${passwordHashHex}\u0000${active ? '1' : '0'}`,
      'utf8'
    )
    .digest('hex');
}

function extractCookieToken(cookieHeader: string | string[] | undefined): string | null {
  if (!cookieHeader) return null;
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const token = trimmed.slice(prefix.length).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

function firstForwardedProto(req: IncomingMessage): string {
  const hdr = req.headers['x-forwarded-proto'];
  const raw = Array.isArray(hdr) ? hdr[0] : hdr;
  if (!raw) return '';
  return raw.split(',')[0]?.trim().toLowerCase() ?? '';
}

export class AuthService {
  private readonly db: MetricsDB;
  private readonly sessionSecret: string;
  private readonly sessionTtlSec: number;
  private readonly cookieSecureMode: AuthCookieSecureMode;
  public readonly publicViewerEnabled: boolean;
  private readonly superAdmin: AccountEntry;
  private readonly dummySalt: Buffer;
  private readonly dummyHash: Buffer;
  private readonly sessionCache = new Map<string, CachedAuthSession>();
  private readonly stepUpBySessionHash = new Map<
    string,
    { usernameLower: string; expiresAt: number }
  >();
  private readonly failedAttemptsByIp = new Map<string, number[]>();

  public constructor(
    settings: Settings,
    db: MetricsDB,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ) {
    this.db = db;
    this.sessionSecret = settings.authSessionSecret;
    this.sessionTtlSec = settings.authSessionTtlSec;
    this.cookieSecureMode = settings.authCookieSecure;
    this.publicViewerEnabled = settings.authPublicViewer;

    this.superAdmin = this.buildSuperAdminEntry(
      settings.authSessionSecret,
      settings.authAdminUser,
      settings.authAdminPass
    );

    this.dummySalt = randomBytes(SALT_BYTES);
    this.dummyHash = scryptSync(randomBytes(SALT_BYTES), this.dummySalt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P
    });

    this.db.pruneExpiredAuthSessions(nowSec);
  }

  private buildSuperAdminEntry(secret: string, username: string, password: string): AccountEntry {
    const salt = randomBytes(SALT_BYTES);
    const hash = scryptSync(password, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P
    });
    const credFingerprint = computeCredFingerprint(secret, 'admin', username, password);
    return {
      username,
      usernameLower: username.toLowerCase(),
      role: 'admin',
      salt,
      hash,
      credFingerprint
    };
  }

  public isSuperAdmin(username: string): boolean {
    return username.trim().toLowerCase() === this.superAdmin.usernameLower;
  }

  public getSuperAdminUsername(): string {
    return this.superAdmin.username;
  }

  public listActiveAccountContacts(): Map<string, ActiveAccountContact> {
    const contacts = new Map<string, ActiveAccountContact>();
    contacts.set(this.superAdmin.usernameLower, { role: 'admin', assignedChatId: null });
    for (const user of listManagedUsers(this.db.getConnection())) {
      if (!user.active) continue;
      contacts.set(user.username_lower, {
        role: user.role,
        assignedChatId: user.role === 'viewer' ? user.telegram_chat_id : null
      });
    }
    return contacts;
  }

  public isDeliveryAuthorized(usernameLower: string, chatId: string): boolean {
    const normUser = usernameLower.trim().toLowerCase();
    if (normUser === this.superAdmin.usernameLower) return true;
    const row = getManagedUser(this.db.getConnection(), normUser);
    if (!row || !row.active) return false;
    if (row.role === 'admin') return true;
    return (
      row.telegram_chat_id !== null && row.telegram_chat_id === normalizeTelegramChatId(chatId)
    );
  }

  public revokeUserSessions(usernameLower: string): void {
    const norm = usernameLower.trim().toLowerCase();
    for (const [tokenHash, entry] of this.sessionCache) {
      if (entry.username.toLowerCase() === norm) {
        this.sessionCache.delete(tokenHash);
      }
    }
    for (const [tokenHash, entry] of this.stepUpBySessionHash) {
      if (entry.usernameLower === norm) {
        this.stepUpBySessionHash.delete(tokenHash);
      }
    }
    this.db
      .getConnection()
      .prepare('DELETE FROM auth_sessions WHERE LOWER(username) = ?')
      .run(norm);
  }

  public getStepUpExpiresAt(
    tokenHash: string | null | undefined,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): number | null {
    if (!tokenHash) return null;
    const entry = this.stepUpBySessionHash.get(tokenHash);
    if (!entry) return null;
    if (entry.expiresAt <= nowSec) {
      this.stepUpBySessionHash.delete(tokenHash);
      return null;
    }
    return entry.expiresAt;
  }

  public hasValidStepUp(
    tokenHash: string | null | undefined,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): boolean {
    return this.getStepUpExpiresAt(tokenHash, nowSec) !== null;
  }

  public async grantStepUp(
    tokenHash: string,
    password: string,
    username: string,
    remoteIp: string,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): Promise<StepUpResult> {
    const ipKey = stripIpv4Mapped(remoteIp || 'unknown');
    const currentFails = this.pruneRateLimitForIp(ipKey, nowSec);
    if (currentFails.length >= RATE_LIMIT_MAX_FAILURES) {
      this.revokeSingleSession(tokenHash);
      return { status: 'session_revoked' };
    }
    if (!password || password.length > MAX_AUTH_PASSWORD_LEN) {
      const revoked = this.recordStepUpFailure(ipKey, tokenHash, nowSec);
      return revoked ? { status: 'session_revoked' } : { status: 'invalid_password' };
    }

    const normUser = username.trim().toLowerCase();
    let salt: Buffer = this.dummySalt;
    let expectedHash: Buffer = this.dummyHash;
    let isSuper = false;
    let validUser = false;

    if (normUser === this.superAdmin.usernameLower) {
      salt = this.superAdmin.salt;
      expectedHash = this.superAdmin.hash;
      isSuper = true;
      validUser = true;
    } else {
      const managed = getManagedUser(this.db.getConnection(), normUser);
      if (managed?.active && managed.role === 'admin') {
        salt = Buffer.from(managed.password_salt, 'hex');
        expectedHash = Buffer.from(managed.password_hash, 'hex');
        validUser = true;
      }
    }

    const derived = await scryptAsync(password, salt);
    const hashMatches =
      derived.length === expectedHash.length && timingSafeEqual(derived, expectedHash);
    if (!validUser || !hashMatches) {
      const revoked = this.recordStepUpFailure(ipKey, tokenHash, nowSec);
      return revoked ? { status: 'session_revoked' } : { status: 'invalid_password' };
    }

    if (!isSuper) {
      const recheck = getManagedUser(this.db.getConnection(), normUser);
      if (!recheck?.active || recheck.role !== 'admin') {
        this.revokeSingleSession(tokenHash);
        return { status: 'session_revoked' };
      }
    }

    this.failedAttemptsByIp.delete(ipKey);
    const expiresAt = nowSec + STEP_UP_TTL_SEC;
    setLruEntry(
      this.stepUpBySessionHash,
      tokenHash,
      { usernameLower: normUser, expiresAt },
      MAX_CACHED_SESSIONS
    );
    return { status: 'ok', expiresAt };
  }

  private recordStepUpFailure(ipKey: string, tokenHash: string, nowSec: number): boolean {
    this.recordFailure(ipKey, nowSec);
    const fails = this.pruneRateLimitForIp(ipKey, nowSec);
    if (fails.length >= RATE_LIMIT_MAX_FAILURES) {
      this.revokeSingleSession(tokenHash);
      return true;
    }
    return false;
  }

  private revokeSingleSession(tokenHash: string): void {
    this.stepUpBySessionHash.delete(tokenHash);
    this.sessionCache.delete(tokenHash);
    this.db.deleteAuthSession(tokenHash);
  }

  private pruneRateLimitForIp(ipKey: string, nowSec: number): number[] {
    const cutoff = nowSec - RATE_LIMIT_WINDOW_SEC;
    const prev = this.failedAttemptsByIp.get(ipKey);
    if (!prev) return [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.failedAttemptsByIp.delete(ipKey);
    } else if (active.length !== prev.length) {
      this.failedAttemptsByIp.set(ipKey, active);
    }
    return active;
  }

  private recordFailure(ipKey: string, nowSec: number): void {
    const active = this.pruneRateLimitForIp(ipKey, nowSec);
    active.push(nowSec);
    setLruEntry(this.failedAttemptsByIp, ipKey, active, RATE_LIMIT_MAX_IPS);
  }

  private cachePut(tokenHash: string, entry: CachedAuthSession): void {
    setLruEntry(this.sessionCache, tokenHash, entry, MAX_CACHED_SESSIONS);
  }

  public async authenticate(
    username: string,
    password: string,
    remoteIp: string,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): Promise<AuthenticateResult> {
    const ipKey = stripIpv4Mapped(remoteIp || 'unknown');
    const activeFailures = this.pruneRateLimitForIp(ipKey, nowSec);
    if (activeFailures.length >= RATE_LIMIT_MAX_FAILURES) {
      const oldest = activeFailures[0] ?? nowSec;
      const retryAfterSec = Math.max(1, oldest + RATE_LIMIT_WINDOW_SEC - nowSec);
      return { status: 'rate_limited', retryAfterSec };
    }

    if (password.length > MAX_AUTH_PASSWORD_LEN) {
      this.recordFailure(ipKey, nowSec);
      return { status: 'invalid_credentials' };
    }

    const normUser = username.trim().toLowerCase();
    let candidate: AccountEntry | null = null;
    let managedHashHex: string | null = null;
    if (normUser === this.superAdmin.usernameLower) {
      candidate = this.superAdmin;
    } else {
      const row = getManagedUser(this.db.getConnection(), normUser);
      if (row?.active) {
        managedHashHex = row.password_hash;
        candidate = {
          username: row.username,
          usernameLower: row.username_lower,
          role: row.role,
          salt: Buffer.from(row.password_salt, 'hex'),
          hash: Buffer.from(row.password_hash, 'hex'),
          credFingerprint: computeManagedFingerprint(
            this.sessionSecret,
            row.role,
            row.username_lower,
            row.password_hash,
            row.active
          )
        };
      }
    }

    const derived = await scryptAsync(password, candidate ? candidate.salt : this.dummySalt);
    const expectedHash = candidate ? candidate.hash : this.dummyHash;
    const matched =
      derived.length === expectedHash.length && timingSafeEqual(derived, expectedHash);

    if (!candidate || !matched) {
      this.recordFailure(ipKey, nowSec);
      return { status: 'invalid_credentials' };
    }

    // Anti-TOCTOU: re-verify SQLite managed account synchronously after await scryptAsync().
    if (managedHashHex !== null) {
      const fresh = getManagedUser(this.db.getConnection(), normUser);
      if (
        !fresh ||
        !fresh.active ||
        fresh.password_hash !== managedHashHex ||
        fresh.role !== candidate.role
      ) {
        this.recordFailure(ipKey, nowSec);
        return { status: 'invalid_credentials' };
      }
    }

    const account = candidate;

    this.failedAttemptsByIp.delete(ipKey);
    const rawToken = randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = nowSec + this.sessionTtlSec;

    this.db.createAuthSession({
      token_hash: tokenHash,
      username: account.username,
      role: account.role,
      cred_fingerprint: account.credFingerprint,
      created_at: nowSec,
      expires_at: expiresAt
    });
    this.cachePut(tokenHash, {
      username: account.username,
      role: account.role,
      credFingerprint: account.credFingerprint,
      expiresAt
    });

    return {
      status: 'ok',
      rawToken,
      session: {
        username: account.username,
        role: account.role,
        expiresAt
      }
    };
  }

  public resolveSession(
    cookieHeader: string | string[] | undefined,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): ResolvedSession | null {
    const rawToken = extractCookieToken(cookieHeader);
    if (!rawToken) return null;
    const tokenHash = sha256Hex(rawToken);

    let cached = this.sessionCache.get(tokenHash);
    if (cached) {
      this.cachePut(tokenHash, cached);
    } else {
      const row = this.db.getAuthSession(tokenHash);
      if (!row) return null;
      cached = {
        username: row.username,
        role: row.role,
        credFingerprint: row.cred_fingerprint,
        expiresAt: row.expires_at
      };
      this.cachePut(tokenHash, cached);
    }

    const normUser = cached.username.toLowerCase();
    let expectedFingerprint: string | null = null;
    if (normUser === this.superAdmin.usernameLower) {
      expectedFingerprint = this.superAdmin.credFingerprint;
    } else {
      const row = getManagedUser(this.db.getConnection(), normUser);
      if (row?.active && row.role === cached.role) {
        expectedFingerprint = computeManagedFingerprint(
          this.sessionSecret,
          row.role,
          row.username_lower,
          row.password_hash,
          row.active
        );
      }
    }
    if (
      !expectedFingerprint ||
      cached.expiresAt <= nowSec ||
      cached.credFingerprint !== expectedFingerprint
    ) {
      this.sessionCache.delete(tokenHash);
      this.stepUpBySessionHash.delete(tokenHash);
      this.db.deleteAuthSession(tokenHash);
      return null;
    }

    let expiresAt = cached.expiresAt;
    let shouldRenewCookie = false;
    if (expiresAt - nowSec < this.sessionTtlSec - SESSION_RENEW_INTERVAL_SEC) {
      expiresAt = nowSec + this.sessionTtlSec;
      this.db.extendAuthSession(tokenHash, expiresAt);
      this.cachePut(tokenHash, { ...cached, expiresAt });
      shouldRenewCookie = true;
    }

    return {
      session: {
        username: cached.username,
        role: cached.role,
        expiresAt
      },
      rawToken,
      tokenHash,
      shouldRenewCookie
    };
  }

  public logout(cookieHeader: string | string[] | undefined): void {
    const rawToken = extractCookieToken(cookieHeader);
    if (!rawToken) return;
    const tokenHash = sha256Hex(rawToken);
    this.revokeSingleSession(tokenHash);
  }

  public buildSessionCookie(token: string, req: IncomingMessage, maxAgeSec?: number): string {
    const isTls = 'encrypted' in req.socket && Boolean(req.socket.encrypted);
    const isHttps = isTls || firstForwardedProto(req) === 'https';
    const useSecure =
      this.cookieSecureMode === 'true' || (this.cookieSecureMode === 'auto' && isHttps);
    const maxAge = maxAgeSec ?? this.sessionTtlSec;
    return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(maxAge)}${useSecure ? '; Secure' : ''}`;
  }

  public buildClearCookie(req: IncomingMessage): string {
    return this.buildSessionCookie('', req, 0);
  }

  public toSessionPayload(resolved: ResolvedSession | null): AuthSessionPayload {
    if (resolved) {
      return {
        authenticated: true,
        username: resolved.session.username,
        role: resolved.session.role,
        expires_at: resolved.session.expiresAt,
        public_viewer_enabled: this.publicViewerEnabled
      };
    }
    return {
      authenticated: false,
      username: null,
      role: this.publicViewerEnabled ? 'viewer' : null,
      expires_at: null,
      public_viewer_enabled: this.publicViewerEnabled
    };
  }
}
