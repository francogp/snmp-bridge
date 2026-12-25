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

import type { AuthRole, AuthSessionPayload } from '../shared/auth.ts';
import { type AuthCookieSecureMode, type Settings, stripIpv4Mapped } from './config.ts';
import type { MetricsDB } from './db.ts';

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
  readonly shouldRenewCookie: boolean;
}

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
  private readonly sessionTtlSec: number;
  private readonly cookieSecureMode: AuthCookieSecureMode;
  public readonly publicViewerEnabled: boolean;
  private readonly accountsByLower = new Map<string, AccountEntry>();
  private readonly fingerprintByRole = new Map<AuthRole, string>();
  private readonly dummySalt: Buffer;
  private readonly dummyHash: Buffer;
  private readonly sessionCache = new Map<string, CachedAuthSession>();
  private readonly failedAttemptsByIp = new Map<string, number[]>();

  public constructor(
    settings: Settings,
    db: MetricsDB,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ) {
    this.db = db;
    this.sessionTtlSec = settings.authSessionTtlSec;
    this.cookieSecureMode = settings.authCookieSecure;
    this.publicViewerEnabled = settings.authPublicViewer;

    this.registerAccount(
      settings.authSessionSecret,
      'admin',
      settings.authAdminUser,
      settings.authAdminPass
    );
    if (settings.authViewerUser !== null && settings.authViewerPass !== null) {
      this.registerAccount(
        settings.authSessionSecret,
        'viewer',
        settings.authViewerUser,
        settings.authViewerPass
      );
    }

    this.dummySalt = randomBytes(SALT_BYTES);
    this.dummyHash = scryptSync(randomBytes(SALT_BYTES), this.dummySalt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P
    });

    this.db.pruneExpiredAuthSessions(nowSec);
  }

  private registerAccount(
    secret: string,
    role: AuthRole,
    username: string,
    password: string
  ): void {
    const salt = randomBytes(SALT_BYTES);
    const hash = scryptSync(password, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P
    });
    const credFingerprint = computeCredFingerprint(secret, role, username, password);
    const entry: AccountEntry = {
      username,
      usernameLower: username.toLowerCase(),
      role,
      salt,
      hash,
      credFingerprint
    };
    this.accountsByLower.set(entry.usernameLower, entry);
    this.fingerprintByRole.set(role, credFingerprint);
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
    if (!this.failedAttemptsByIp.has(ipKey) && this.failedAttemptsByIp.size >= RATE_LIMIT_MAX_IPS) {
      const oldestKey = this.failedAttemptsByIp.keys().next().value;
      if (oldestKey !== undefined) this.failedAttemptsByIp.delete(oldestKey);
    }
    this.failedAttemptsByIp.set(ipKey, active);
  }

  private cachePut(tokenHash: string, entry: CachedAuthSession): void {
    if (this.sessionCache.has(tokenHash)) {
      this.sessionCache.delete(tokenHash);
    } else if (this.sessionCache.size >= MAX_CACHED_SESSIONS) {
      const oldestKey = this.sessionCache.keys().next().value;
      if (oldestKey !== undefined) this.sessionCache.delete(oldestKey);
    }
    this.sessionCache.set(tokenHash, entry);
  }

  public pruneExpiredCache(
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): void {
    for (const [tokenHash, entry] of this.sessionCache) {
      if (entry.expiresAt <= nowSec) this.sessionCache.delete(tokenHash);
    }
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

    const normUser = username.trim().toLowerCase();
    const account = this.accountsByLower.get(normUser);
    const derived = await scryptAsync(password, account ? account.salt : this.dummySalt);
    const expectedHash = account ? account.hash : this.dummyHash;
    const matched =
      derived.length === expectedHash.length && timingSafeEqual(derived, expectedHash);

    if (!account || !matched) {
      this.recordFailure(ipKey, nowSec);
      return { status: 'invalid_credentials' };
    }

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

    const expectedFingerprint = this.fingerprintByRole.get(cached.role);
    if (
      !expectedFingerprint ||
      cached.expiresAt <= nowSec ||
      cached.credFingerprint !== expectedFingerprint
    ) {
      this.sessionCache.delete(tokenHash);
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
      shouldRenewCookie
    };
  }

  public logout(cookieHeader: string | string[] | undefined): void {
    const rawToken = extractCookieToken(cookieHeader);
    if (!rawToken) return;
    const tokenHash = sha256Hex(rawToken);
    this.sessionCache.delete(tokenHash);
    this.db.deleteAuthSession(tokenHash);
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
