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
  rsaEncryptHex
} from './tplinkProtocol.ts';

export class TplinkAxClient extends BaseTplinkLuciClient {
  private seq = 0;

  public constructor(host: string, password: string, timeoutSec = 10) {
    super(host, password, timeoutSec, 'AX');
  }

  public async authorize(): Promise<void> {
    const keysRes = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=keys&operation=read',
      '',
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
      '/cgi-bin/luci/;stok=/login?form=auth&operation=read',
      '',
      this.timeoutMs,
      this.label
    );
    const aData = extractTplinkRecord(authRes.data);
    const [signMod, signExp] = this.extractRsaPair(aData.key);
    if (!signMod || !signExp || typeof aData.seq !== 'number') {
      throw new Error('TP-Link AX login failed: missing signing key/seq');
    }
    this.seq = aData.seq;

    const { key, iv } = generateAesPair();
    this.aesKey = key;
    this.aesIv = iv;

    const pwdHash = hashTplinkPassword(
      this.password,
      typeof kData.username === 'string' ? kData.username : ''
    );
    const payload = new URLSearchParams({
      operation: 'login',
      password: rsaEncryptHex(this.password, modHex, expHex)
    }).toString();
    const encData = aesEncryptBase64(payload, key, iv);
    const sigPlain = `k=${key.toString('utf8')}&i=${iv.toString('utf8')}&h=${pwdHash}&s=${String(this.seq + encData.length)}`;
    const sign = rsaEncryptHex(sigPlain, signMod, signExp);
    const resp = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=login',
      new URLSearchParams({ sign, data: encData }).toString(),
      this.timeoutMs,
      this.label
    );
    this.stok = this.extractStokToken(this.unwrapEncrypted(resp));
  }
}
