/**
 * MikroTik RouterOS REST API Wi-Fi registration table collector.
 * Exposes signal (dBm) and band for clients connected directly to a router's Wi-Fi radio.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { WifiBand } from '../shared/types.ts';
import type { RouterRestTarget } from './config.ts';
import { fetchRouterRestArray, toTrimmedOrNull } from './routerRestHttp.ts';
import { parseLinkMacs, parseWifiBand, parseWifiRssi } from './routerWifiParsers.ts';

export interface RouterWifiClient {
  readonly mac: string;
  readonly ip: string | null;
  readonly hostname: string | null;
  readonly iface: string | null;
  readonly ssid: string | null;
  readonly band: WifiBand;
  readonly rssi: number | null;
  readonly link_macs?: readonly string[];
}

export function parseRouterWifiClients(rawRows: readonly unknown[]): Map<string, RouterWifiClient> {
  const out = new Map<string, RouterWifiClient>();
  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const mac = normalizeMac(typeof rec['mac-address'] === 'string' ? rec['mac-address'] : null);
    if (!mac) continue;
    const iface = toTrimmedOrNull(rec.interface);
    const linkMacs = parseLinkMacs(rec['mld-link-addresses'], mac);
    out.set(mac, {
      mac,
      ip: toTrimmedOrNull(rec['dhcp-address']),
      hostname: toTrimmedOrNull(rec['dhcp-hostname']),
      iface,
      ssid: toTrimmedOrNull(rec.ssid),
      band: parseWifiBand(rec.band, iface),
      rssi: parseWifiRssi(rec.signal),
      ...(linkMacs.length > 0 ? { link_macs: linkMacs } : {})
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
