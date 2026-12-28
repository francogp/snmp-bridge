/**
 * Shared LuCI AES/stok session base class for classic and AX TP-Link HTTP protocol adapters.
 */
import {
  BaseTplinkClient,
  extractTplinkRecord,
  postTplinkForm,
  trimTplinkBaseUrl
} from './tplinkHttpHelpers.ts';
import { aesDecryptBase64, aesEncryptBase64 } from './tplinkProtocol.ts';

const MS_PER_SECOND = 1000;

export abstract class BaseTplinkLuciClient extends BaseTplinkClient {
  protected readonly baseUrl: string;
  protected readonly password: string;
  protected readonly timeoutMs: number;
  protected readonly label: string;
  protected aesKey: Buffer | null = null;
  protected aesIv: Buffer | null = null;
  protected cookie = '';

  public constructor(host: string, password: string, timeoutSec = 10, label = 'LuCI') {
    super();
    this.baseUrl = trimTplinkBaseUrl(host);
    this.password = password;
    this.timeoutMs = timeoutSec * MS_PER_SECOND;
    this.label = label;
  }

  protected clearSession(): void {
    this.stok = '';
    this.cookie = '';
  }

  protected buildRequestBody(encData: string): string {
    return new URLSearchParams({ data: encData }).toString();
  }

  protected extractRsaPair(raw: unknown): readonly [string, string] {
    const arr = Array.isArray(raw) ? raw : [];
    const modHex = typeof arr[0] === 'string' ? arr[0] : '';
    const expHex = typeof arr[1] === 'string' ? arr[1] : '';
    return [modHex, expHex];
  }

  protected extractStokToken(parsed: Record<string, unknown>): string {
    const pData = extractTplinkRecord(parsed.data);
    const stok =
      typeof pData.stok === 'string'
        ? pData.stok
        : typeof parsed.stok === 'string'
          ? parsed.stok
          : '';
    if (!stok) {
      throw new Error(`TP-Link ${this.label} login failed: missing stok token`);
    }
    return stok;
  }

  protected async requestEndpoint(
    path: string,
    operation = 'read'
  ): Promise<Record<string, unknown>> {
    if (!this.stok || !this.aesKey || !this.aesIv) {
      throw new Error(`TP-Link ${this.label} client is not authorized`);
    }
    const encData = aesEncryptBase64(
      new URLSearchParams({ operation }).toString(),
      this.aesKey,
      this.aesIv
    );
    const raw = await postTplinkForm(
      this.baseUrl,
      `/cgi-bin/luci/;stok=${this.stok}${path}`,
      this.buildRequestBody(encData),
      this.timeoutMs,
      this.label,
      {
        cookie: this.cookie,
        onCookie: (c) => {
          this.cookie = c;
        }
      }
    );
    return this.unwrapEncrypted(raw);
  }

  protected unwrapEncrypted(raw: Record<string, unknown>): Record<string, unknown> {
    if (typeof raw.data === 'string' && this.aesKey && this.aesIv) {
      const text = aesDecryptBase64(raw.data, this.aesKey, this.aesIv);
      return extractTplinkRecord(JSON.parse(text));
    }
    return raw;
  }
}
