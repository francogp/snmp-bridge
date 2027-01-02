/**
 * Optional HTTP Digest /sfp.b collector for MikroTik SwOS and SwOS Lite switches.
 * Falls back cleanly to SNMP-only when credentials are absent or HTTP fails.
 */
import type { OpticalDdmMetrics } from '../shared/types.ts';
import { DigestHttpSession } from './httpClient.ts';

const SWOS_HTTP_TIMEOUT_MS = 2_000;
const UW_TENTH_TO_MW_DIVISOR = 10_000;
const DBM_SCALE_FACTOR = 10;
const DBM_MIN = -50;
const DBM_MAX = 10;
const SENTINEL_TEMP_MIN = 65_000;

function parseNumberArray(body: string, key: string): number[] {
  const re = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`, 'i');
  const match = re.exec(body);
  if (!match?.[1]) return [];
  return match[1]
    .split(',')
    .map((tok) => tok.trim())
    .filter((tok) => tok.length > 0)
    .map((tok) =>
      tok.startsWith('0x') || tok.startsWith('0X')
        ? Number.parseInt(tok, 16)
        : Number.parseInt(tok, 10)
    )
    .map((n) => (Number.isFinite(n) ? n : 0));
}

export function uwTenthToDbm(rawVal: number): number | null {
  if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
  const dbm =
    Math.round(DBM_SCALE_FACTOR * Math.log10(rawVal / UW_TENTH_TO_MW_DIVISOR) * 100) / 100;
  return dbm >= DBM_MIN && dbm <= DBM_MAX ? dbm : null;
}

export function parseSwosSfpBody(body: string): OpticalDdmMetrics[] {
  const tpw = parseNumberArray(body, 'tpw');
  const rpw = parseNumberArray(body, 'rpw');
  const tmp = parseNumberArray(body, 'tmp');
  const i08 = parseNumberArray(body, 'i08');
  const i0b = parseNumberArray(body, 'i0b');
  const i0c = parseNumberArray(body, 'i0c');
  const txArr = tpw.length > 0 ? tpw : i0b;
  const rxArr = rpw.length > 0 ? rpw : i0c;
  const tempArr = tmp.length > 0 ? tmp : i08;
  const len = Math.max(txArr.length, rxArr.length, tempArr.length);
  const out: OpticalDdmMetrics[] = [];
  for (let i = 0; i < len; i++) {
    const tx_dbm = uwTenthToDbm(txArr[i] ?? 0);
    const rx_dbm = uwTenthToDbm(rxArr[i] ?? 0);
    const rawTemp = tempArr[i] ?? 0;
    const temp_c = rawTemp > 0 && rawTemp < SENTINEL_TEMP_MIN ? rawTemp : null;
    out.push({ rx_dbm, tx_dbm, temp_c });
  }
  return out;
}

export interface SwosOpticalResult {
  readonly ok: boolean;
  readonly entries: OpticalDdmMetrics[];
}

export async function fetchSwosOpticalStatus(
  ip: string,
  username: string,
  password: string,
  opts?: { readonly requestFn?: (url: string) => Promise<string> }
): Promise<SwosOpticalResult> {
  const url = `http://${ip}/sfp.b`;
  if (opts?.requestFn) {
    try {
      const body = await opts.requestFn(url);
      return { ok: true, entries: parseSwosSfpBody(body) };
    } catch (err) {
      console.warn(`[swos] /sfp.b failed for ${ip}: ${String(err)}`);
      return { ok: false, entries: [] };
    }
  }
  const session = new DigestHttpSession(username, password, false, SWOS_HTTP_TIMEOUT_MS);
  try {
    const body = await session.getText(url);
    return { ok: true, entries: parseSwosSfpBody(body) };
  } catch (err) {
    console.warn(`[swos] /sfp.b failed for ${ip}: ${String(err)}`);
    return { ok: false, entries: [] };
  } finally {
    await session.close();
  }
}

export async function fetchSwosOpticalMetrics(
  ip: string,
  username: string,
  password: string,
  opts?: { readonly requestFn?: (url: string) => Promise<string> }
): Promise<OpticalDdmMetrics[]> {
  const result = await fetchSwosOpticalStatus(ip, username, password, opts);
  return result.entries;
}
