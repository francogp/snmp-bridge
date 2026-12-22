/**
 * Native Node.js crypto implementation of TP-Link SG/BE-series web protocol (TplinkRouterSG).
 * Uses RSA PKCS#1 v1.5 key wrapping + AES-128-CBC PKCS#7 + sequence signing.
 */
import {
  constants as cryptoConstants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes
} from 'node:crypto';

import { fetch as undiciFetch } from 'undici';

import { readBoundedText } from './httpClient.ts';

const TPLINK_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface TplinkCryptoSession {
  readonly key: Buffer;
  readonly iv: Buffer;
  readonly seq: number;
  readonly signKeyHex: string;
  readonly pwdHashHex: string;
  readonly rsaModHex: string;
  readonly rsaExpHex: string;
}

const DER_SHORT_LEN_MAX = 128;
const BITS_PER_BYTE = 8;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;

function derLen(len: number): Buffer {
  if (len < DER_SHORT_LEN_MAX) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= BITS_PER_BYTE;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derInt(hex: string): Buffer {
  let clean = hex.replaceAll(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 === 1) clean = `0${clean}`;
  let buf = Buffer.from(clean, 'hex');
  if (buf[0] !== undefined && (buf[0] & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return Buffer.concat([Buffer.from([0x02]), derLen(buf.length), buf]);
}

function derSeq(parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x30]), derLen(body.length), body]);
}

export function buildRsaSpkiPem(modulusHex: string, exponentHex: string): string {
  const rsaPub = derSeq([derInt(modulusHex), derInt(exponentHex)]);
  const bitStr = Buffer.concat([
    Buffer.from([0x03]),
    derLen(rsaPub.length + 1),
    Buffer.from([0x00]),
    rsaPub
  ]);
  const algId = Buffer.from('300d06092a864886f70d0101010500', 'hex');
  const spki = derSeq([algId, bitStr]);
  const b64 =
    spki
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? '';
  return `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`;
}

export function aesEncryptBase64(plaintext: string, key: Buffer, iv: Buffer): string {
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
}

export function aesDecryptBase64(ciphertextB64: string, key: Buffer, iv: Buffer): string {
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

export function rsaEncryptHex(payload: string, modulusHex: string, exponentHex: string): string {
  const pem = buildRsaSpkiPem(modulusHex, exponentHex);
  const pubKey = createPublicKey(pem);
  const enc = publicEncrypt(
    { key: pubKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
    Buffer.from(payload, 'utf8')
  );
  return enc.toString('hex');
}

export function buildSignature(
  session: TplinkCryptoSession,
  dataLen: number,
  isLogin: boolean
): string {
  const seqStr = String(session.seq + dataLen);
  const prefix = isLogin
    ? `k=${session.key.toString('utf8')}&i=${session.iv.toString('utf8')}&`
    : '';
  const body = `${prefix}h=${session.pwdHashHex}&s=${seqStr}`;
  return rsaEncryptHex(body, session.rsaModHex, session.rsaExpHex);
}

export function generateAesPair(): { key: Buffer; iv: Buffer } {
  const mk16 = (): Buffer => Buffer.from(randomBytes(8).toString('hex'), 'utf8');
  return { key: mk16(), iv: mk16() };
}

export function hashTplinkPassword(password: string): string {
  return createHash('md5').update(password, 'utf8').digest('hex');
}

export class TplinkRouterSGClient {
  private readonly baseUrl: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private session: TplinkCryptoSession | null = null;
  private stok: string | null = null;
  private cookie: string | null = null;

  public constructor(hostOrUrl: string, password: string, timeoutSec = 10) {
    const raw = hostOrUrl.trim().replace(/\/+$/, '');
    this.baseUrl = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `http://${raw}`;
    this.password = password;
    this.timeoutMs = Math.max(2, timeoutSec) * 1000;
  }

  public async authorize(): Promise<void> {
    const keysRes = await this.postForm('/cgi-bin/luci/;stok=/login?form=keys', [
      ['operation', 'read']
    ]);
    const keysData = (keysRes.data as { password?: string[] } | undefined)?.password;
    if (!keysData?.[0] || !keysData[1]) {
      throw new Error('TP-Link form=keys response missing RSA modulus/exponent');
    }
    const authRes = await this.postForm('/cgi-bin/luci/;stok=/login?form=auth', [
      ['operation', 'read']
    ]);
    const authData = authRes.data as { key?: string[]; seq?: number } | undefined;
    if (!authData?.key?.[0] || !authData.key[1] || typeof authData.seq !== 'number') {
      throw new Error('TP-Link form=auth response missing signing key/seq');
    }

    const { key, iv } = generateAesPair();
    this.session = {
      key,
      iv,
      seq: authData.seq,
      signKeyHex: authData.key[0],
      pwdHashHex: hashTplinkPassword(this.password),
      rsaModHex: keysData[0],
      rsaExpHex: keysData[1]
    };

    const loginPayload = JSON.stringify({
      operation: 'login',
      password: rsaEncryptHex(this.password, this.session.rsaModHex, this.session.rsaExpHex)
    });
    const encrypted = aesEncryptBase64(loginPayload, key, iv);
    const sign = buildSignature(this.session, encrypted.length, true);
    const res = await this.postForm('/cgi-bin/luci/;stok=/login?form=login', [
      ['sign', sign],
      ['data', encrypted]
    ]);
    const stok = (res.data as { stok?: string } | undefined)?.stok;
    if (!stok) {
      throw new Error('TP-Link login failed: missing stok token');
    }
    this.stok = stok;
  }

  public async requestEncrypted(
    pathAndQuery: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (!this.session || !this.stok) {
      throw new Error('TP-Link client not authorized');
    }
    const encrypted = aesEncryptBase64(JSON.stringify(payload), this.session.key, this.session.iv);
    const sign = buildSignature(this.session, encrypted.length, false);
    const url = `/cgi-bin/luci/;stok=${this.stok}${pathAndQuery}`;
    const res = await this.postForm(url, [
      ['sign', sign],
      ['data', encrypted]
    ]);
    if (typeof res.data === 'string') {
      return JSON.parse(aesDecryptBase64(res.data, this.session.key, this.session.iv)) as Record<
        string,
        unknown
      >;
    }
    return res;
  }

  public async getStatus(): Promise<Record<string, unknown>> {
    return this.requestEncrypted('/admin/status?form=all', { operation: 'read' });
  }

  public async getMeshNodes(): Promise<unknown[]> {
    const res = await this.requestEncrypted('/admin/easymesh_network?form=mesh_sclient_list_all', {
      operation: 'read'
    });
    return Array.isArray(res.data) ? res.data : [];
  }

  public async logout(): Promise<void> {
    if (!this.session || !this.stok) return;
    try {
      await this.requestEncrypted('/admin/system?form=logout', { operation: 'write' });
    } catch {
      // Best-effort logout
    } finally {
      this.stok = null;
      this.cookie = null;
      this.session = null;
    }
  }

  private async postForm(
    path: string,
    fields: ReadonlyArray<readonly [string, string]>
  ): Promise<Record<string, unknown>> {
    const body = new URLSearchParams(fields.map(([k, v]) => [k, v])).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: HeadersInit = this.cookie
        ? {
            'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'x-requested-with': 'XMLHttpRequest',
            cookie: this.cookie
          }
        : {
            'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'x-requested-with': 'XMLHttpRequest'
          };
      const resp = await undiciFetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        redirect: 'manual',
        body,
        headers,
        signal: controller.signal
      });
      const setCookie = resp.headers.get('set-cookie');
      if (setCookie) {
        const match = /sysauth=[^;]+/.exec(setCookie);
        if (match) this.cookie = match[0];
      }
      if (resp.status < HTTP_OK_MIN || resp.status >= HTTP_OK_MAX) {
        throw new Error(`TP-Link HTTP ${String(resp.status)} on ${path}`);
      }
      const rawText = await readBoundedText(resp, TPLINK_MAX_RESPONSE_BYTES);
      return JSON.parse(rawText) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }
}
