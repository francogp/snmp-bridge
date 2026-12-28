/**
 * TP-Link HTTP client provider mirroring tplinkrouterc6u's TplinkRouterProvider.get_client().
 * Probes the router dialect once and returns the matching modular protocol client.
 */
import { TplinkAxClient } from './tplinkAxProtocol.ts';
import { TplinkClassicClient } from './tplinkClassicProtocol.ts';
import {
  extractTplinkRecord,
  postTplinkForm,
  type TplinkHttpClient,
  trimTplinkBaseUrl
} from './tplinkHttpHelpers.ts';
import { RSA_512_HEX_LEN, TplinkRouterSGClient } from './tplinkProtocol.ts';

const MS_PER_SECOND = 1000;
const RSA_KEY_PAIR_LEN = 2;

export type { TplinkHttpClient };

async function probePostJson(
  baseUrl: string,
  path: string,
  body: string,
  timeoutMs: number
): Promise<Record<string, unknown> | null> {
  try {
    return await postTplinkForm(baseUrl, path, body, timeoutMs, 'probe');
  } catch {
    return null;
  }
}

export async function createTplinkHttpClient(
  host: string,
  password: string,
  timeoutSec = 10
): Promise<TplinkHttpClient> {
  const baseUrl = trimTplinkBaseUrl(host);
  const timeoutMs = timeoutSec * MS_PER_SECOND;

  const keysRes = await probePostJson(
    baseUrl,
    '/cgi-bin/luci/;stok=/login?form=keys&operation=read',
    '',
    timeoutMs
  );
  if (keysRes) {
    const kData = extractTplinkRecord(keysRes.data);
    const hasPwdKey = Array.isArray(kData.password) && kData.password.length >= RSA_KEY_PAIR_LEN;
    const authRes = await probePostJson(
      baseUrl,
      '/cgi-bin/luci/;stok=/login?form=auth&operation=read',
      '',
      timeoutMs
    );
    const aData = authRes ? extractTplinkRecord(authRes.data) : {};
    const hasAuthKey = Array.isArray(aData.key) && aData.key.length >= RSA_KEY_PAIR_LEN;
    const hasSeq = typeof aData.seq === 'number';
    if (hasPwdKey && hasAuthKey && hasSeq) {
      const signMod = (aData.key as readonly unknown[])[0];
      if (
        kData.protocol === 'ax' ||
        (typeof signMod === 'string' &&
          signMod.length <= RSA_512_HEX_LEN &&
          kData.protocol !== 'sg')
      ) {
        return new TplinkAxClient(baseUrl, password, timeoutSec);
      }
      return new TplinkRouterSGClient(baseUrl, password, timeoutSec);
    }
    if (hasPwdKey && !hasAuthKey) {
      return new TplinkClassicClient(baseUrl, password, timeoutSec);
    }
  }

  const classicRes = await probePostJson(
    baseUrl,
    '/cgi-bin/luci/;stok=/login?form=keys',
    new URLSearchParams({ operation: 'read' }).toString(),
    timeoutMs
  );
  if (classicRes) {
    const cData = extractTplinkRecord(classicRes.data);
    if (Array.isArray(cData.password) && cData.password.length >= RSA_KEY_PAIR_LEN) {
      return new TplinkClassicClient(baseUrl, password, timeoutSec);
    }
  }

  throw new Error(`Unsupported TP-Link router dialect at ${baseUrl}`);
}
