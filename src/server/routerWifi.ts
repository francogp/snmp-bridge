/**
 * MikroTik RouterOS REST API Wi-Fi registration table collector.
 * Exposes signal (dBm) and band for clients connected directly to a router's Wi-Fi radio.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { WifiBand } from '../shared/types.ts';
import type { RouterRestTarget } from './config.ts';
import { fetchRouterRestArray, toTrimmedOrNull } from './routerRestHttp.ts';

export interface RouterWifiClient {
  readonly mac: string;
  readonly ip: string | null;
  readonly hostname: string | null;
  readonly iface: string | null;
  readonly ssid: string | null;
  readonly band: WifiBand;
  readonly rssi: number | null;
}

function parseBand(raw: unknown, iface: string | null): WifiBand {
  const s = (typeof raw === 'string' ? raw : '').trim().toLowerCase();
  if (s.startsWith('2') || s.includes('2.4')) return '2.4G';
  if (s.startsWith('5')) return '5G';
  if (s.startsWith('6')) return '6G';
  const ifLow = (iface ?? '').toLowerCase();
  if (ifLow.includes('2g') || ifLow.includes('2.4')) return '2.4G';
  if (ifLow.includes('5g')) return '5G';
  if (ifLow.includes('6g')) return '6G';
  return 'unknown';
}

function parseRssi(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function parseRouterWifiClients(rawRows: readonly unknown[]): Map<string, RouterWifiClient> {
  const out = new Map<string, RouterWifiClient>();
  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const mac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
    if (!mac) continue;
    const iface = toTrimmedOrNull(rec.interface);
    out.set(mac, {
      mac,
      ip: toTrimmedOrNull(rec['dhcp-address']),
      hostname: toTrimmedOrNull(rec['dhcp-hostname']),
      iface,
      ssid: toTrimmedOrNull(rec.ssid),
      band: parseBand(rec.band, iface),
      rssi: parseRssi(rec.signal)
    });
  }
  return out;
}

export function mergeRouterWifiMaps(
  maps: ReadonlyArray<ReadonlyMap<string, RouterWifiClient>>
): Map<string, RouterWifiClient> {
  const merged = new Map<string, RouterWifiClient>();
  for (const m of maps) {
    for (const [mac, entry] of m) {
      merged.set(mac, entry);
    }
  }
  return merged;
}

export async function collectRouterWifiClients(
  target: RouterRestTarget
): Promise<Map<string, RouterWifiClient>> {
  const parsed = await fetchRouterRestArray(
    target,
    '/rest/interface/wifi/registration-table',
    'Wi-Fi registration table'
  );
  return parseRouterWifiClients(parsed);
}
