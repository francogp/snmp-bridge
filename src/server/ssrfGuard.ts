/**
 * SSRF validation guard for device endpoints (SNMP, RouterOS REST, SwOS HTTP,
 * TP-Link EasyMesh, NVR ISAPI) and Telegram (`api.telegram.org` only).
 * Evaluates an unconditional denylist before `LAN_CIDRS` checks and forbids
 * DNS hostnames on device endpoints to prevent DNS rebinding.
 */
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';

import { isIpAllowed, parseCidr, stripIpv4Mapped, type ParsedCidr } from './config.ts';
import { normalizePrinterIp } from './printerConfig.ts';

const DENY_CIDRS: readonly ParsedCidr[] = [
  '0.0.0.0/8',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '::/128',
  '::1/128',
  'fe80::/10',
  'fc00::/7'
].map((raw) => parseCidr(raw));

const TELEGRAM_HOST = 'api.telegram.org';
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

export type SsrfTargetMode = 'ip' | 'http' | 'telegram';

export interface SsrfGuardOptions {
  readonly mode: SsrfTargetMode;
  readonly allowedCidrs: readonly string[];
  readonly allowOutsideLanCidrs?: boolean;
  readonly defaultScheme?: 'http' | 'https';
  readonly label?: string;
}

export function isDeniedInternalIp(rawIp: string): boolean {
  const clean = stripIpv4Mapped(rawIp.trim().toLowerCase());
  return isIpAllowed(clean, DENY_CIDRS);
}

function parseAllowedCidrs(rawCidrs: readonly string[]): ParsedCidr[] {
  const out: ParsedCidr[] = [];
  for (const raw of rawCidrs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    out.push(parseCidr(trimmed));
  }
  return out;
}

function assertLiteralIpAllowed(
  rawIp: string,
  allowedCidrs: readonly string[],
  allowOutsideLanCidrs: boolean,
  label: string
): string {
  const normalized = normalizePrinterIp(rawIp, label);
  if (isDeniedInternalIp(normalized)) {
    throw new Error(`Target IP is blocked by SSRF policy in ${label}`);
  }
  if (!allowOutsideLanCidrs) {
    const cidrs = parseAllowedCidrs(allowedCidrs);
    if (cidrs.length > 0 && !isIpAllowed(normalized, cidrs)) {
      throw new Error(`Target IP is outside LAN_CIDRS in ${label}`);
    }
  }
  return normalized;
}

function normalizeDeviceHttpUrl(
  rawInput: string,
  defaultScheme: 'http' | 'https',
  label: string
): URL {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error(`Empty URL in ${label}`);
  }
  const withScheme = SCHEME_RE.test(trimmed)
    ? trimmed
    : `${defaultScheme}://${(trimmed.match(/:/g)?.length ?? 0) > 1 && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch (err) {
    throw new Error(`Invalid URL in ${label}`, { cause: err });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme in ${label} (only http/https allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Embedded URL credentials are not allowed in ${label}`);
  }
  return parsed;
}

export function assertAllowedDeviceTarget(rawUrlOrIp: string, options: SsrfGuardOptions): string {
  const label = options.label ?? 'target';
  if (options.mode === 'ip') {
    return assertLiteralIpAllowed(
      rawUrlOrIp,
      options.allowedCidrs,
      Boolean(options.allowOutsideLanCidrs),
      label
    );
  }
  if (options.mode === 'telegram') {
    const parsed = normalizeDeviceHttpUrl(rawUrlOrIp, 'https', label);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== TELEGRAM_HOST) {
      throw new Error(`Only https://${TELEGRAM_HOST} is allowed in ${label}`);
    }
    return parsed.origin;
  }
  const parsed = normalizeDeviceHttpUrl(rawUrlOrIp, options.defaultScheme ?? 'https', label);
  assertLiteralIpAllowed(
    parsed.hostname,
    options.allowedCidrs,
    Boolean(options.allowOutsideLanCidrs),
    label
  );
  return parsed.toString().replace(/\/+$/, '');
}

export type DnsLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

export type DnsLookupFn = (hostname: string, opts: LookupOptions, cb: DnsLookupCallback) => void;

export function createSsrfSafeLookup(expectedHostname?: string): DnsLookupFn {
  const expected = expectedHostname?.toLowerCase();
  return (hostname: string, opts: LookupOptions, cb: DnsLookupCallback): void => {
    if (expected && hostname.toLowerCase() !== expected) {
      cb(new Error(`Blocked outbound host: ${hostname}`), '', 4);
      return;
    }
    const wantAll = opts.all === true;
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        cb(err, '', 4);
        return;
      }
      if (!addresses || addresses.length === 0) {
        cb(new Error(`DNS lookup returned no addresses for ${hostname}`), '', 4);
        return;
      }
      for (const entry of addresses) {
        if (isDeniedInternalIp(entry.address)) {
          cb(new Error(`DNS resolved to blocked internal IP for ${hostname}`), '', 4);
          return;
        }
      }
      if (wantAll) {
        cb(null, addresses);
        return;
      }
      const first = addresses[0];
      if (!first) {
        cb(new Error(`DNS lookup returned no addresses for ${hostname}`), '', 4);
        return;
      }
      cb(null, first.address, first.family);
    });
  };
}
