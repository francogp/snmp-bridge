/**
 * Per-client HTTP helpers with isolated TLS configuration.
 * DigestHttpSession uses native node:http/node:https to preserve exact Authorization
 * header casing for embedded HTTP/1.0 servers (e.g., MikroTik SwOS).
 * Never sets NODE_TLS_REJECT_UNAUTHORIZED=0 globally.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici';

import type { DnsLookupFn } from './ssrfGuard.ts';

export interface HttpClientOptions {
  readonly verifyTls: boolean;
  readonly timeoutMs: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly lookup?: DnsLookupFn;
}

const DEFAULT_MAX_BYTES = 2_097_152;
const POST_JSON_DEFAULT_MAX_BYTES = 65_536;
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;

export function createClientDispatcher(
  verifyTls: boolean,
  timeoutMs: number,
  lookup?: HttpClientOptions['lookup']
): Agent | undefined {
  if (verifyTls && !lookup) return undefined;
  return new Agent({
    connect: {
      ...(verifyTls ? {} : { rejectUnauthorized: false }),
      ...(lookup ? { lookup } : {}),
      timeout: Math.min(timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
    }
  });
}

export async function readBoundedText(resp: UndiciResponse, maxBytes: number): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`Response exceeds MAX_RESPONSE_BYTES (${String(maxBytes)})`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

async function executeHttpRequest(
  url: string,
  method: 'GET' | 'POST',
  options: HttpClientOptions,
  headers: HeadersInit,
  body: string | undefined,
  defaultMaxBytes: number
): Promise<{ status: number; text: string; headers: UndiciResponse['headers'] }> {
  const dispatcher = createClientDispatcher(options.verifyTls, options.timeoutMs, options.lookup);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  try {
    const resp = await undiciFetch(url, {
      method,
      redirect: 'error',
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
      ...(dispatcher ? { dispatcher } : {})
    });
    const text = await readBoundedText(resp, options.maxBytes ?? defaultMaxBytes);
    return { status: resp.status, text, headers: resp.headers };
  } finally {
    clearTimeout(timer);
    if (dispatcher) {
      await dispatcher.close();
    }
  }
}

export async function httpGetText(
  url: string,
  options: HttpClientOptions,
  headers: HeadersInit = {}
): Promise<{ status: number; text: string; headers: UndiciResponse['headers'] }> {
  return executeHttpRequest(url, 'GET', options, headers, undefined, DEFAULT_MAX_BYTES);
}

export async function httpPostJson(
  url: string,
  body: unknown,
  options: HttpClientOptions,
  headers: HeadersInit = {}
): Promise<{ status: number; text: string; headers: UndiciResponse['headers'] }> {
  const reqHeaders = new Headers(headers);
  if (!reqHeaders.has('content-type')) {
    reqHeaders.set('content-type', 'application/json');
  }
  return executeHttpRequest(
    url,
    'POST',
    options,
    reqHeaders,
    JSON.stringify(body),
    POST_JSON_DEFAULT_MAX_BYTES
  );
}

export function md5Hex(input: string): string {
  return createHash('md5').update(input, 'utf8').digest('hex');
}

function parseDigestChallenge(header: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = header.replace(/^Digest\s+/i, '');
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g;
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    const key = m[1]?.toLowerCase();
    const val = m[2] ?? m[3] ?? '';
    if (key) out.set(key, val);
  }
  return out;
}

function sanitizeDigestParam(value: string, field: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid CR/LF in Digest Auth parameter: ${field}`);
  }
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function buildDigestAuthHeader(
  challengeHeader: string,
  username: string,
  password: string,
  method: string,
  uri: string
): string {
  const params = parseDigestChallenge(challengeHeader);
  const realm = params.get('realm') ?? '';
  const nonce = params.get('nonce') ?? '';
  const qop = (params.get('qop') ?? '').split(',')[0]?.trim() ?? '';
  const opaque = params.get('opaque');
  if (/[\r\n]/.test(qop)) {
    throw new Error('Invalid CR/LF in Digest Auth parameter: qop');
  }
  const ha1 = md5Hex(`${username}:${realm}:${password}`);
  const ha2 = md5Hex(`${method}:${uri}`);
  const nc = '00000001';
  const cnonce = randomBytes(8).toString('hex');
  const responseHash = qop
    ? md5Hex(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5Hex(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${sanitizeDigestParam(username, 'username')}"`,
    `realm="${sanitizeDigestParam(realm, 'realm')}"`,
    `nonce="${sanitizeDigestParam(nonce, 'nonce')}"`,
    `uri="${sanitizeDigestParam(uri, 'uri')}"`,
    `response="${responseHash}"`
  ];
  if (qop) {
    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  }
  if (opaque) {
    parts.push(`opaque="${sanitizeDigestParam(opaque, 'opaque')}"`);
  }
  return `Digest ${parts.join(', ')}`;
}

export class DigestHttpSession {
  private readonly httpAgent = new HttpAgent({ keepAlive: true });
  private readonly httpsAgent: HttpsAgent;
  private cachedChallenge: string | null = null;
  private readonly username: string;
  private readonly password: string;
  private readonly timeoutMs: number;

  public constructor(username: string, password: string, verifyTls: boolean, timeoutMs: number) {
    this.username = username;
    this.password = password;
    this.timeoutMs = timeoutMs;
    this.httpsAgent = new HttpsAgent({ rejectUnauthorized: verifyTls, keepAlive: true });
  }

  public async getText(url: string): Promise<string> {
    const parsed = new URL(url);
    const uri = `${parsed.pathname}${parsed.search}`;
    const HTTP_UNAUTHORIZED = 401;
    const HTTP_OK_MIN = 200;
    const HTTP_OK_MAX = 300;

    const firstHeaders: { readonly Authorization?: string } = this.cachedChallenge
      ? {
          Authorization: buildDigestAuthHeader(
            this.cachedChallenge,
            this.username,
            this.password,
            'GET',
            uri
          )
        }
      : {};
    const first = await this.rawGet(url, firstHeaders);
    if (first.status !== HTTP_UNAUTHORIZED) {
      if (first.status < HTTP_OK_MIN || first.status >= HTTP_OK_MAX) {
        throw new Error(`HTTP ${String(first.status)} for ${parsed.pathname}`);
      }
      return first.text;
    }
    const wwwAuth = first.wwwAuthenticate;
    if (!wwwAuth || !wwwAuth.toLowerCase().startsWith('digest')) {
      throw new Error(`HTTP 401 without Digest challenge for ${parsed.pathname}`);
    }
    this.cachedChallenge = wwwAuth;
    const authHeader = buildDigestAuthHeader(wwwAuth, this.username, this.password, 'GET', uri);
    const second = await this.rawGet(url, { Authorization: authHeader });
    if (second.status < HTTP_OK_MIN || second.status >= HTTP_OK_MAX) {
      throw new Error(`HTTP ${String(second.status)} for ${parsed.pathname}`);
    }
    return second.text;
  }

  public async close(): Promise<void> {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  private rawGet(
    url: string,
    headers: { readonly Authorization?: string }
  ): Promise<{ status: number; text: string; wwwAuthenticate: string | null }> {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:') {
      return Promise.reject(
        new Error(`Unsupported protocol for DigestHttpSession: ${parsed.protocol}`)
      );
    }
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const agent = isHttps ? this.httpsAgent : this.httpAgent;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      const req = reqFn(url, { method: 'GET', agent, headers }, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('error', fail);
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          total += chunk.byteLength;
          if (total > DEFAULT_MAX_BYTES) {
            fail(new Error(`Response exceeds MAX_RESPONSE_BYTES (${String(DEFAULT_MAX_BYTES)})`));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const rawWww = res.headers['www-authenticate'];
          const wwwAuthenticate = Array.isArray(rawWww) ? (rawWww[0] ?? null) : (rawWww ?? null);
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            wwwAuthenticate
          });
        });
        res.on('close', () => {
          if (!settled && !res.complete) {
            fail(new Error('Response closed prematurely'));
          }
        });
      });
      const timer = setTimeout(() => {
        fail(new Error('Request timed out'));
        req.destroy();
      }, this.timeoutMs);
      req.on('error', fail);
      req.end();
    });
  }
}
