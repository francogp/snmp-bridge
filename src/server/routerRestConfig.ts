/**
 * Multi-router MikroTik RouterOS v7 REST target and credential override parser.
 */
export interface RouterRestTarget {
  readonly url: string;
  readonly hostname: string;
  readonly user: string;
  readonly pass: string;
  readonly verifyTls: boolean;
  readonly timeoutSec: number;
}

interface RouterRestCredentialOverride {
  readonly user?: string;
  readonly pass?: string;
  readonly verifyTls?: boolean;
  readonly timeoutSec?: number;
}

function readOptionalNonEmptyString(
  rec: Record<string, unknown>,
  field: 'user' | 'pass',
  key: string
): string | undefined {
  if (!(field in rec) || rec[field] === undefined) return undefined;
  const val = rec[field];
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Invalid ROUTER_REST_CREDENTIALS ${field} for ${key}`);
  }
  return val.trim();
}

function readOptionalBoolField(
  rec: Record<string, unknown>,
  field: 'verifyTls',
  key: string
): boolean | undefined {
  if (!(field in rec) || rec[field] === undefined) return undefined;
  const val = rec[field];
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid ROUTER_REST_CREDENTIALS ${field} for ${key}`);
  }
  return val;
}

function readOptionalPositiveInt(
  rec: Record<string, unknown>,
  field: 'timeoutSec',
  key: string
): number | undefined {
  if (!(field in rec) || rec[field] === undefined) return undefined;
  const val = rec[field];
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new Error(`Invalid ROUTER_REST_CREDENTIALS ${field} for ${key}`);
  }
  return val;
}

function parseCredentialOverrideEntry(key: string, val: unknown): RouterRestCredentialOverride {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error(`Invalid ROUTER_REST_CREDENTIALS entry for ${key}`);
  }
  const rec = val as Record<string, unknown>;
  const user = readOptionalNonEmptyString(rec, 'user', key);
  const pass = readOptionalNonEmptyString(rec, 'pass', key);
  const verifyTls = readOptionalBoolField(rec, 'verifyTls', key);
  const timeoutSec = readOptionalPositiveInt(rec, 'timeoutSec', key);
  return {
    ...(user !== undefined ? { user } : {}),
    ...(pass !== undefined ? { pass } : {}),
    ...(verifyTls !== undefined ? { verifyTls } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {})
  };
}

function parseRouterRestCredentials(raw: string): Map<string, RouterRestCredentialOverride> {
  const out = new Map<string, RouterRestCredentialOverride>();
  if (!raw.trim()) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid ROUTER_REST_CREDENTIALS JSON: ${msg}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ROUTER_REST_CREDENTIALS must be a JSON object keyed by URL or hostname');
  }
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    const normalizedKey = key.trim().replace(/\/+$/, '');
    out.set(normalizedKey, parseCredentialOverrideEntry(key, val));
  }
  return out;
}

export interface ParseRouterRestTargetsInput {
  readonly enabled: boolean;
  readonly rawUrls: string;
  readonly sharedUser: string;
  readonly sharedPass: string;
  readonly sharedVerifyTls: boolean;
  readonly sharedTimeoutSec: number;
  readonly rawCredentials: string;
}

function extractTargetHostname(url: string): string {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    throw new Error(`Invalid ROUTER_REST_URL entry: ${url}`);
  }
  if (!hostname) {
    throw new Error(`Invalid ROUTER_REST_URL entry (missing hostname): ${url}`);
  }
  return hostname;
}

export function parseRouterRestTargets(input: ParseRouterRestTargetsInput): RouterRestTarget[] {
  if (!input.enabled) return [];
  const overrides = parseRouterRestCredentials(input.rawCredentials);
  const urls = input.rawUrls
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (!urls.length) {
    throw new Error('ROUTER_REST_ENABLED=true requires at least one URL in ROUTER_REST_URL');
  }
  const seen = new Set<string>();
  const targets: RouterRestTarget[] = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    const hostname = extractTargetHostname(url);
    const ov = overrides.get(url) ?? overrides.get(hostname);
    const user = ov?.user ?? input.sharedUser;
    const pass = ov?.pass ?? input.sharedPass;
    if (!user || !pass) {
      throw new Error(
        `ROUTER_REST_ENABLED=true requires credentials for ${url} (shared or in ROUTER_REST_CREDENTIALS)`
      );
    }
    targets.push({
      url,
      hostname,
      user,
      pass,
      verifyTls: ov?.verifyTls ?? input.sharedVerifyTls,
      timeoutSec: ov?.timeoutSec ?? input.sharedTimeoutSec
    });
  }
  return targets;
}
