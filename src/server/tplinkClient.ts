/**
 * High-level TP-Link EasyMesh collector implementing TplinkClientLike.
 */
import { normalizeMac } from '../shared/format.ts';
import type { Settings } from './config.ts';
import type { TplinkClientLike } from './poller.ts';
import { TplinkRouterSGClient } from './tplinkProtocol.ts';

export function normalizePct(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  const val = raw <= 1 ? raw * 100 : raw;
  if (val > 100) return null;
  return Math.round(val * 10) / 10;
}

export function enumBand(raw: unknown): string {
  const s = String(raw ?? '').toUpperCase();
  if (s.includes('2G')) return '2.4G';
  if (s.includes('5G')) return '5G';
  if (s.includes('6G')) return '6G';
  if (s.includes('WIRED')) return 'wired';
  return 'unknown';
}

export function isPlaceholderMac(mac: string, ip: string | null): boolean {
  return mac.startsWith('02:00:00:00:00:') && !ip;
}

export function filterGhostDuplicates(
  clientsByMac: ReadonlyMap<string, Record<string, unknown>>
): Record<string, unknown>[] {
  const knownNames = new Set<string>();
  const knownLaaTails = new Set<string>();
  for (const [mac, c] of clientsByMac) {
    if (!c.ip) continue;
    const host = String(c.hostname ?? '')
      .toLowerCase()
      .replaceAll(/[^a-z0-9]/g, '');
    if (host) knownNames.add(host);
    const parts = mac.split(':');
    if (parts.length === 6 && parts[0]) {
      const baseB0 = Number.parseInt(parts[0], 16) & ~0x02;
      knownLaaTails.add(`${String(baseB0)}:${parts.slice(1, 5).join(':')}`);
    }
  }

  const out: Record<string, unknown>[] = [];
  for (const [mac, entry] of clientsByMac) {
    const ip = typeof entry.ip === 'string' ? entry.ip : null;
    if (isPlaceholderMac(mac, ip)) continue;
    if (!ip) {
      const normName = String(entry.hostname ?? '')
        .toLowerCase()
        .replaceAll(/[^a-z0-9]/g, '');
      if (normName && knownNames.has(normName)) continue;
      const parts = mac.split(':');
      if (parts.length === 6 && parts[0]) {
        const b0 = Number.parseInt(parts[0], 16);
        if ((b0 & 0x02) !== 0 && knownLaaTails.has(`${String(b0 & ~0x02)}:${parts.slice(1, 5).join(':')}`)) {
          continue;
        }
      }
    }
    out.push(entry);
  }
  return out;
}

export class TplinkClient implements TplinkClientLike {
  private readonly s: Settings;
  private activeClient: TplinkRouterSGClient | null = null;
  private lastOk: { aps: Array<Record<string, unknown>>; clients: Array<Record<string, unknown>>; ts: number } | null = null;

  public constructor(settings: Settings) {
    this.s = settings;
  }

  public async poll(): Promise<{
    aps: Array<Record<string, unknown>>;
    clients: Array<Record<string, unknown>>;
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  }> {
    if (!this.s.tplinkEnabled) {
      return { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };
    }
    const client = new TplinkRouterSGClient(
      this.s.tplinkHost,
      this.s.tplinkPassword,
      this.s.tplinkTimeout
    );
    this.activeClient = client;
    try {
      await client.authorize();
      const status = await client.getStatus();
      const nodesRaw = await client.getMeshNodes();
      const aps: Array<Record<string, unknown>> = [];
      const clientsByMac = new Map<string, Record<string, unknown>>();

      for (const raw of nodesRaw) {
        if (!raw || typeof raw !== 'object') continue;
        const n = raw as Record<string, unknown>;
        const mac = normalizeMac(String(n.mac ?? n.macaddr ?? ''));
        aps.push({
          name: String(n.name ?? n.model ?? 'AP'),
          model: String(n.model ?? ''),
          ip: typeof n.ip === 'string' ? n.ip : null,
          mac,
          cpu_pct: normalizePct(n.cpu_usage ?? status.cpu_usage),
          mem_used_pct: normalizePct(n.mem_usage ?? status.mem_usage)
        });
      }

      const rawClients = Array.isArray(status.client_list) ? status.client_list : [];
      for (const raw of rawClients) {
        if (!raw || typeof raw !== 'object') continue;
        const c = raw as Record<string, unknown>;
        const mac = normalizeMac(String(c.mac ?? c.macaddr ?? ''));
        if (!mac) continue;
        clientsByMac.set(mac, {
          mac,
          ip: typeof c.ip === 'string' && c.ip !== '0.0.0.0' ? c.ip : null,
          hostname: typeof c.hostname === 'string' ? c.hostname : null,
          band: enumBand(c.conn_type ?? c.type),
          rssi: typeof c.signal === 'number' ? c.signal : null
        });
      }

      const ts = Math.floor(Date.now() / 1000);
      const clients = filterGhostDuplicates(clientsByMac);
      this.lastOk = { aps, clients, ts };
      return { aps, clients, stale: false, error: null, last_ok_ts: ts };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.lastOk) {
        return {
          aps: this.lastOk.aps,
          clients: this.lastOk.clients,
          stale: true,
          error: msg,
          last_ok_ts: this.lastOk.ts
        };
      }
      return { aps: [], clients: [], stale: true, error: msg, last_ok_ts: null };
    } finally {
      await client.logout();
      this.activeClient = null;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.activeClient) {
      await this.activeClient.logout();
      this.activeClient = null;
    }
  }
}
