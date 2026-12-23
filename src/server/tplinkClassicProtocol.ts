/**
 * Classic (TplinkRouter / TplinkRouterC6U) HTTP protocol adapter.
 * Targets legacy LuCI JSON endpoints using MD5 password hashing and RSA PKCS#1 v1.5 login.
 */
import { createHash } from 'node:crypto';

import { extractTplinkRecord, postTplinkForm } from './tplinkHttpHelpers.ts';
import { BaseTplinkLuciClient } from './tplinkLuciBase.ts';
import { aesEncryptBase64, generateAesPair, rsaEncryptHex } from './tplinkProtocol.ts';

function md5Hex(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

export class TplinkClassicClient extends BaseTplinkLuciClient {
  public constructor(host: string, password: string, timeoutSec = 10) {
    super(host, password, timeoutSec, 'classic');
  }

  public async authorize(): Promise<void> {
    const keysRes = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=keys',
      new URLSearchParams({ operation: 'read' }).toString(),
      this.timeoutMs,
      this.label
    );
    const data = extractTplinkRecord(keysRes.data);
    const [modHex, expHex] = this.extractRsaPair(data.password);
    if (!modHex || !expHex) {
      throw new Error('TP-Link classic login failed: missing RSA key');
    }

    const { key, iv } = generateAesPair();
    this.aesKey = key;
    this.aesIv = iv;

    const username = typeof data.username === 'string' && data.username ? data.username : 'admin';
    const hashed = md5Hex(`${username}${this.password}`);
    const encPwd = rsaEncryptHex(hashed, modHex, expHex);
    const loginPayload = new URLSearchParams({
      operation: 'login',
      password: encPwd
    }).toString();
    const encData = aesEncryptBase64(loginPayload, key, iv);
    const resp = await postTplinkForm(
      this.baseUrl,
      '/cgi-bin/luci/;stok=/login?form=login',
      new URLSearchParams({ data: encData }).toString(),
      this.timeoutMs,
      this.label
    );
    this.stok = this.extractStokToken(this.unwrapEncrypted(resp));
  }
}
