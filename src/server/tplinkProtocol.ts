/**
 * Native Node.js crypto implementation of TP-Link SG/BE-series web protocol (TplinkRouterSG).
 * Matches AlexandrErohin/TP-Link-Archer-C6U `client/sg.py` wire format:
 * - Password encryption: RSA PKCS#1 v1.5 with `form=keys` public key.
 * - Login signature: chunked RSA-OAEP (SHA-1) with `form=auth` signing key.
 * - Post-login signature: chunked HMAC-SHA256 keyed by `k=<key>&i=<iv>`.
 * - Payload encryption: AES-128-CBC PKCS#7 over form-urlencoded strings.
 */
import {
  constants as cryptoConstants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  publicEncrypt,
  randomInt
} from 'node:crypto';

import { fetch as undiciFetch } from 'undici';

import { md5Hex, readBoundedText } from './httpClient.ts';
import {
  BaseTplinkClient,
  extractSysauthCookie,
  getTplinkDispatcher
} from './tplinkHttpHelpers.ts';

const TPLINK_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const AES_TOKEN_LEN = 16;
const DECIMAL_BASE = 10;
const RSA_SIGN_MAX_CHUNK = 53;
export const RSA_512_HEX_LEN = 128;
const RSA_OAEP_SHA1_OVERHEAD = 42;
const DER_SHORT_LEN_MAX = 128;
const BITS_PER_BYTE = 8;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;
const MIN_TIMEOUT_SEC = 2;
const MS_PER_SECOND = 1000;

export interface TplinkCryptoSession {
  readonly key: Buffer;
  readonly iv: Buffer;
  readonly seq: number;
  readonly signKeyHex: string;
  readonly signExpHex: string;
  readonly pwdHashHex: string;
  readonly rsaModHex: string;
  readonly rsaExpHex: string;
}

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
  return enc.toString('hex').padStart(modulusHex.length, '0');
}

function rsaChunkedEncryptHex(
  payload: string,
  modulusHex: string,
  exponentHex: string,
  step: number,
  useOaep: boolean
): string {
  const pubKey = createPublicKey(buildRsaSpkiPem(modulusHex, exponentHex));
  const buf = Buffer.from(payload, 'utf8');
  let out = '';
  for (let offset = 0; offset < buf.length; offset += step) {
    const chunk = buf.subarray(offset, offset + step);
    const enc = publicEncrypt(
      useOaep
        ? { key: pubKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }
        : { key: pubKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
      chunk
    );
    out += enc.toString('hex').padStart(modulusHex.length, '0');
  }
  return out;
}

function rsaOaepEncryptHex(payload: string, modulusHex: string, exponentHex: string): string {
  const rsaByteLen = Math.ceil(modulusHex.length / 2);
  const step = Math.max(1, Math.min(RSA_SIGN_MAX_CHUNK, rsaByteLen - RSA_OAEP_SHA1_OVERHEAD));
  return rsaChunkedEncryptHex(payload, modulusHex, exponentHex, step, true);
}

export function buildSignature(
  session: TplinkCryptoSession,
  dataLen: number,
  isLogin: boolean,
  encryptedData?: string
): string {
  const seqStr = String(session.seq + dataLen);
  if (isLogin) {
    const body = `k=${session.key.toString('utf8')}&i=${session.iv.toString('utf8')}&h=${session.pwdHashHex}&s=${seqStr}`;
    return rsaOaepEncryptHex(body, session.signKeyHex, session.signExpHex);
  }
  const cipherHash = createHash('sha256')
    .update(encryptedData ?? '', 'utf8')
    .digest('hex');
  const body = `h=${cipherHash}&s=${seqStr}`;
  const hmacKey = `k=${session.key.toString('utf8')}&i=${session.iv.toString('utf8')}`;
  let out = '';
  for (let offset = 0; offset < body.length; offset += RSA_SIGN_MAX_CHUNK) {
    const chunk = body.slice(offset, offset + RSA_SIGN_MAX_CHUNK);
    out += createHmac('sha256', hmacKey).update(chunk, 'utf8').digest('hex');
  }
  return out;
}

function randomDigits(length: number): Buffer {
  let digits = '';
  for (let i = 0; i < length; i += 1) {
    digits += String(randomInt(0, DECIMAL_BASE));
  }
  return Buffer.from(digits, 'utf8');
}

export function generateAesPair(): { key: Buffer; iv: Buffer } {
  return { key: randomDigits(AES_TOKEN_LEN), iv: randomDigits(AES_TOKEN_LEN) };
}

export function rsaPkcs1ChunkedHex(
  payload: string,
  modulusHex: string,
  exponentHex: string,
  step = RSA_SIGN_MAX_CHUNK
): string {
  return rsaChunkedEncryptHex(payload, modulusHex, exponentHex, step, false);
}

export function hashTplinkPassword(password: string, username = 'admin'): string {
  const effectiveUser = username.length > 0 ? username : 'admin';
  return createHash('sha256').update(`${effectiveUser}${password}`, 'utf8').digest('hex');
}

export function md5TplinkPassword(password: string, username = 'admin'): string {
  const effectiveUser = username.length > 0 ? username : 'admin';
  return md5Hex(`${effectiveUser}${password}`);
}

function serializeFormPayload(payload: Record<string, unknown>): string {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(payload)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      entries.push([k, String(v)]);
    }
  }
  return new URLSearchParams(entries).toString();
}

export class TplinkRouterSGClient extends BaseTplinkClient {
  private readonly baseUrl: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private session: TplinkCryptoSession | null = null;
  private cookie: string | null = null;

  public constructor(hostOrUrl: string, password: string, timeoutSec = 10) {
    super();
    const raw = hostOrUrl.trim().replace(/\/+$/, '');
    this.baseUrl = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `http://${raw}`;
    this.password = password;
    this.timeoutMs = Math.max(MIN_TIMEOUT_SEC, timeoutSec) * MS_PER_SECOND;
  }

  public async authorize(): Promise<void> {
    const keysRes = await this.postRaw('/cgi-bin/luci/;stok=/login?form=keys&operation=read', '', {
      includeContentType: false
    });
    const keysData = (keysRes.data as { password?: string[] } | undefined)?.password;
    if (!keysData?.[0] || !keysData[1]) {
      throw new Error('TP-Link form=keys response missing RSA modulus/exponent');
    }
    const authRes = await this.postRaw('/cgi-bin/luci/;stok=/login?form=auth&operation=read', '', {
      includeContentType: false
    });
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
      signExpHex: authData.key[1],
      pwdHashHex: hashTplinkPassword(this.password),
      rsaModHex: keysData[0],
      rsaExpHex: keysData[1]
    };

    const encPwd = rsaEncryptHex(this.password, this.session.rsaModHex, this.session.rsaExpHex);
    const loginPayload = `operation=login&password=${encPwd}&confirm=true`;
    const encrypted = aesEncryptBase64(loginPayload, key, iv);
    const sign = buildSignature(this.session, encrypted.length, true, encrypted);
    const res = await this.postForm(
      '/cgi-bin/luci/;stok=/login?form=login',
      [
        ['sign', sign],
        ['data', encrypted]
      ],
      false
    );
    const decoded =
      typeof res.data === 'string'
        ? (JSON.parse(aesDecryptBase64(res.data, key, iv)) as Record<string, unknown>)
        : res;
    const stok = (decoded.data as { stok?: string } | undefined)?.stok;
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
    const plainForm = serializeFormPayload(payload);
    const encrypted = aesEncryptBase64(plainForm, this.session.key, this.session.iv);
    const sign = buildSignature(this.session, encrypted.length, false, encrypted);
    const url = `/cgi-bin/luci/;stok=${this.stok}${pathAndQuery}`;
    const res = await this.postForm(
      url,
      [
        ['sign', sign],
        ['data', encrypted]
      ],
      true
    );
    if (typeof res.data === 'string') {
      return JSON.parse(aesDecryptBase64(res.data, this.session.key, this.session.iv)) as Record<
        string,
        unknown
      >;
    }
    return res;
  }

  protected clearSession(): void {
    this.stok = '';
    this.cookie = null;
    this.session = null;
  }

  protected async requestEndpoint(
    path: string,
    operation: string
  ): Promise<Record<string, unknown>> {
    return this.requestEncrypted(path, { operation });
  }

  public async getMeshTopology(): Promise<Record<string, unknown>> {
    return this.requestEncrypted('/admin/easymesh_network?form=mesh_topology', {
      operation: 'read'
    });
  }

  public async getSmartNetworkDevices(): Promise<unknown[]> {
    const res = await this.requestEncrypted('/admin/smart_network?form=game_accelerator', {
      operation: 'loadDevice'
    });
    return Array.isArray(res.data) ? res.data : [];
  }

  private async postForm(
    path: string,
    fields: ReadonlyArray<readonly [string, string]>,
    includeOrigin: boolean
  ): Promise<Record<string, unknown>> {
    const body = new URLSearchParams(fields.map(([k, v]) => [k, v])).toString();
    return this.postRaw(path, body, { includeContentType: true, includeOrigin });
  }

  private async postRaw(
    path: string,
    body: string,
    opts: { includeContentType: boolean; includeOrigin?: boolean }
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = new Headers({
        referer: `${this.baseUrl}/webpages/index.html`
      });
      if (opts.includeContentType) {
        headers.set('content-type', 'application/x-www-form-urlencoded');
      }
      if (opts.includeOrigin) {
        headers.set('origin', this.baseUrl);
      }
      if (this.cookie) {
        headers.set('cookie', this.cookie);
      }
      const dispatcher = getTplinkDispatcher();
      const resp = await undiciFetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        redirect: 'manual',
        body,
        headers,
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {})
      });
      const sysauth = extractSysauthCookie(resp.headers.get('set-cookie'));
      if (sysauth) this.cookie = sysauth;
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
