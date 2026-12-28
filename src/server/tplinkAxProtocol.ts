/**
 * AX (non-SG) HTTP protocol adapter modeled on tplinkrouterc6u AX variants.
 * Uses RSA PKCS#1 v1.5 password/signature encryption and AES-128-CBC payloads.
 */
import { extractTplinkRecord, postTplinkForm } from './tplinkHttpHelpers.ts';
import { BaseTplinkLuciClient } from './tplinkLuciBase.ts';
import {
  aesEncryptBase64,
  generateAesPair,
  hashTplinkPassword,
  md5TplinkPassword,
  RSA_512_HEX_LEN,
  rsaEncryptHex,
  rsaPkcs1ChunkedHex
} from './tplinkProtocol.ts';

export class TplinkAxClient extends BaseTplinkLuciClient {
  private seq = 0;
  private signMod = '';
  private signExp = '';
  private pwdHash = '';
  private is512Sign = false;

  public constructor(host: string, password: string, timeoutSec = 10) {
    super(host, password, timeoutSec, 'AX');
  }

  private signPayload(encDataLen: number): string {
    const sigPlain = `h=${this.pwdHash}&s=${String(this.seq + encDataLen)}`;
    return this.is512Sign
      ? rsaPkcs1ChunkedHex(sigPlain, this.signMod, this.signExp)
      : rsaEncryptHex(sigPlain, this.signMod, this.signExp);
  }

  protected override buildRequestBody(encData: string): string {
    return this.is512Sign
      ? new URLSearchParams({ sign: this.signPayload(encData.length), data: encData }).toString()
      : super.buildRequestBody(encData);
  }

  public async authorize(): Promise<void> {
    const keysRes = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=keys',
      new URLSearchParams({ operation: 'read' }).toString(),
      this.timeoutMs,
      this.label
    );
    const kData = extractTplinkRecord(keysRes.data);
    const [modHex, expHex] = this.extractRsaPair(kData.password);
    if (!modHex || !expHex) {
      throw new Error('TP-Link AX login failed: missing RSA key');
    }

    const authRes = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=auth',
      new URLSearchParams({ operation: 'read' }).toString(),
      this.timeoutMs,
      this.label
    );
    const aData = extractTplinkRecord(authRes.data);
    const [signMod, signExp] = this.extractRsaPair(aData.key);
    if (!signMod || !signExp || typeof aData.seq !== 'number') {
      throw new Error('TP-Link AX login failed: missing signing key/seq');
    }
    this.seq = aData.seq;
    this.signMod = signMod;
    this.signExp = signExp;

    const { key, iv } = generateAesPair();
    this.aesKey = key;
    this.aesIv = iv;

    const user = typeof kData.username === 'string' ? kData.username : '';
    this.is512Sign = signMod.length <= RSA_512_HEX_LEN;
    this.pwdHash = this.is512Sign
      ? md5TplinkPassword(this.password, user)
      : hashTplinkPassword(this.password, user);
    const payload = new URLSearchParams({
      operation: 'login',
      password: rsaEncryptHex(this.password, modHex, expHex),
      ...(this.is512Sign ? { confirm: 'true' } : {})
    }).toString();
    const encData = aesEncryptBase64(payload, key, iv);
    const sigPlain = `k=${key.toString('utf8')}&i=${iv.toString('utf8')}&h=${this.pwdHash}&s=${String(this.seq + encData.length)}`;
    const sign = this.is512Sign
      ? rsaPkcs1ChunkedHex(sigPlain, signMod, signExp)
      : rsaEncryptHex(sigPlain, signMod, signExp);
    const resp = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=login',
      new URLSearchParams({ sign, data: encData }).toString(),
      this.timeoutMs,
      this.label,
      {
        onCookie: (c) => {
          this.cookie = c;
        }
      }
    );
    this.stok = this.extractStokToken(this.unwrapEncrypted(resp));
  }
}
