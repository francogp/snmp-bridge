/**
 * Shared HTTP helpers and common interface for modular TP-Link router protocol adapters.
 * Kept as a leaf module so `tplinkProvider.ts` and dialect clients remain strictly acyclic.
 */
import { Agent, fetch as undiciFetch } from 'undici';

import { readBoundedText } from './httpClient.ts';

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;
const TPLINK_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const insecureAgent = new Agent({ connect: { rejectUnauthorized: false } });
let tplinkTlsInsecure = false;

export function setTplinkTlsInsecure(insecure: boolean): void {
  tplinkTlsInsecure = insecure;
}

export function getTplinkDispatcher(): Agent | undefined {
  return tplinkTlsInsecure ? insecureAgent : undefined;
}

export interface TplinkHttpClient {
  authorize(): Promise<void>;
  getStatus(): Promise<Record<string, unknown>>;
  getFirmware(): Promise<Record<string, unknown>>;
  getMeshNodes(): Promise<unknown[]>;
  getMeshTopology?(): Promise<Record<string, unknown>>;
  getSmartNetworkDevices?(): Promise<unknown[]>;
  logout(): Promise<void>;
}

/**
 * Shared endpoint template base class eliminating duplicate status/firmware/mesh/logout logic
 * across SG and LuCI (classic / AX) TP-Link adapters.
 */
export abstract class BaseTplinkClient implements TplinkHttpClient {
  protected stok = '';
  public abstract authorize(): Promise<void>;
  protected abstract clearSession(): void;
  protected abstract requestEndpoint(
    path: string,
    operation: string
  ): Promise<Record<string, unknown>>;

  protected hasSession(): boolean {
    return this.stok.length > 0;
  }

  public async getStatus(): Promise<Record<string, unknown>> {
    return this.requestEndpoint('/admin/status?form=all', 'read');
  }

  public async getFirmware(): Promise<Record<string, unknown>> {
    return this.requestEndpoint('/admin/firmware?form=upgrade', 'read');
  }

  public async getMeshNodes(): Promise<unknown[]> {
    const res = await this.requestEndpoint(
      '/admin/easymesh_network?form=mesh_sclient_list_all',
      'read'
    );
    if (Array.isArray(res.data)) return res.data;
    const data = extractTplinkRecord(res.data);
    return Array.isArray(data.mesh_sclient_list) ? data.mesh_sclient_list : [];
  }

  public async logout(): Promise<void> {
    if (!this.hasSession()) return;
    try {
      await this.requestEndpoint('/admin/system?form=logout', 'write');
    } catch {
      // Best-effort logout on tear-down
    } finally {
      this.clearSession();
    }
  }
}

export function extractUrlHostname(hostOrUrl: string): string | null {
  const raw = hostOrUrl.trim();
  if (!raw) return null;
  try {
    const parsed = raw.includes('://') ? new URL(raw) : new URL(`http://${raw}`);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

export function extractSysauthCookie(setCookie: string | null): string | null {
  if (!setCookie) return null;
  const match = /sysauth=[^;]+/.exec(setCookie);
  return match ? match[0] : null;
}

export function trimTplinkBaseUrl(host: string): string {
  const raw = host.trim().replace(/\/+$/, '');
  const candidate = raw.includes('://') ? raw : `http://${raw}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported TP-Link URL protocol: ${parsed.protocol}`);
  }
  return candidate;
}

export function extractTplinkRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export async function postTplinkForm(
  baseUrl: string,
  path: string,
  body: string,
  timeoutMs: number,
  label: string,
  opts?: {
    readonly cookie?: string;
    readonly onCookie?: (cookie: string) => void;
    readonly signal?: AbortSignal;
  }
): Promise<Record<string, unknown>> {
  const targetUrl = new URL(`${baseUrl}${path}`);
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error(`Unsupported TP-Link URL protocol: ${targetUrl.protocol}`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const dispatcher = getTplinkDispatcher();
    const headers = new Headers({
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'x-requested-with': 'XMLHttpRequest',
      accept: 'application/json, text/javascript, */*; q=0.01',
      referer: `${baseUrl}/webpages/login.html`,
      origin: baseUrl
    });
    if (opts?.cookie) headers.set('cookie', opts.cookie);
    const signal = opts?.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;
    const res = await undiciFetch(targetUrl, {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      signal,
      ...(dispatcher ? { dispatcher } : {})
    });
    const sysauth = extractSysauthCookie(res.headers.get('set-cookie'));
    if (sysauth && opts?.onCookie) {
      opts.onCookie(sysauth);
    }
    if (res.status < HTTP_OK_MIN || res.status >= HTTP_OK_MAX) {
      throw new Error(`TP-Link ${label} HTTP ${String(res.status)} on ${path}`);
    }
    const rawText = await readBoundedText(res, TPLINK_MAX_RESPONSE_BYTES);
    return extractTplinkRecord(JSON.parse(rawText));
  } finally {
    clearTimeout(timer);
  }
}
