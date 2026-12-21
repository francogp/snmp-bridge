/**
 * MikroTik RouterOS REST API DHCP lease collector.
 */
import { normalizeMac } from '../shared/format.ts';
import type { Settings } from './config.ts';
import { httpGetText } from './httpClient.ts';

export interface DhcpLeaseEntry {
  readonly ip: string | null;
  readonly hostname: string | null;
  readonly comment: string | null;
  readonly status: string;
}

export function parseDhcpLeases(rawLeases: readonly unknown[]): Map<string, DhcpLeaseEntry> {
  const result = new Map<string, DhcpLeaseEntry>();
  for (const row of rawLeases) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const status = String(rec.status ?? '').trim().toLowerCase();
    if (status === 'conflict' || status === 'busy') continue;
    const mac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
    if (!mac) continue;
    const comment = String(rec.comment ?? '').trim() || null;
    const hostname = String(rec['host-name'] ?? '').trim() || null;
    const ip = String(rec.address ?? '').trim() || null;

    const existing = result.get(mac);
    if (!existing) {
      if (status === 'bound' || comment) {
        result.set(mac, { ip, hostname, comment, status });
      }
    } else if (status === 'bound' && existing.status !== 'bound') {
      result.set(mac, {
        ip: ip ?? existing.ip,
        hostname: hostname ?? existing.hostname,
        comment: comment ?? existing.comment,
        status
      });
    } else if (status === 'bound' && existing.status === 'bound') {
      result.set(mac, {
        ip: existing.ip,
        hostname: existing.hostname ?? hostname,
        comment: existing.comment ?? comment,
        status
      });
    }
  }
  return result;
}

export async function collectDhcpLeases(settings: Settings): Promise<Map<string, DhcpLeaseEntry>> {
  const url = `${settings.routerRestUrl}/rest/ip/dhcp-server/lease?.proplist=address,mac-address,host-name,comment,status`;
  const basic = Buffer.from(
    `${settings.routerRestUser}:${settings.routerRestPass}`,
    'utf8'
  ).toString('base64');
  const { status, text } = await httpGetText(
    url,
    {
      verifyTls: settings.routerRestVerifyTls,
      timeoutMs: settings.routerRestTimeout * 1000
    },
    { authorization: `Basic ${basic}` }
  );
  if (status < 200 || status >= 300) {
    throw new Error(`Router REST HTTP ${String(status)}`);
  }
  const parsed: unknown = JSON.parse(text);
  return parseDhcpLeases(Array.isArray(parsed) ? parsed : []);
}
