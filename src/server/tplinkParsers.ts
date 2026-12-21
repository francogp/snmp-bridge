/**
 * Pure parsers and ghost-duplicate filtering helpers for TP-Link EasyMesh responses.
 */
import { normalizeMac } from '../shared/mac.ts';
import { asText } from '../shared/normalize.ts';
import type { MeshAp, MeshClient, WifiBand } from '../shared/types.ts';

const PERCENT_SCALE = 100;
const TENTHS_PER_UNIT = 10;
const MAC_PARTS_COUNT = 6;
const HEX_RADIX = 16;
const LAA_BIT = 0x02;
const LAATAIL_END_INDEX = 5;

export function normalizePct(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  const val = raw <= 1 ? raw * PERCENT_SCALE : raw;
  if (val > PERCENT_SCALE) return null;
  return Math.round(val * TENTHS_PER_UNIT) / TENTHS_PER_UNIT;
}

export function enumBand(raw: unknown): WifiBand {
  const s = asText(raw).toUpperCase();
  if (s.includes('2G')) return '2.4G';
  if (s.includes('5G')) return '5G';
  if (s.includes('6G')) return '6G';
  if (s.includes('WIRED')) return 'wired';
  return 'unknown';
}

export function isPlaceholderMac(mac: string, ip: string | null): boolean {
  return mac.startsWith('02:00:00:00:00:') && !ip;
}

function normalizeHostKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.toLowerCase().replaceAll(/[^a-z0-9]/g, '') : '';
}

function macLaaKey(mac: string): { isLaa: boolean; key: string } | null {
  const parts = mac.split(':');
  if (parts.length !== MAC_PARTS_COUNT || !parts[0]) return null;
  const b0 = Number.parseInt(parts[0], HEX_RADIX);
  return {
    isLaa: (b0 & LAA_BIT) !== 0,
    key: `${String(b0 & ~LAA_BIT)}:${parts.slice(1, LAATAIL_END_INDEX).join(':')}`
  };
}

function isGhostEntry(
  mac: string,
  entry: MeshClient,
  knownNames: ReadonlySet<string>,
  knownLaaTails: ReadonlySet<string>
): boolean {
  if (isPlaceholderMac(mac, entry.ip)) return true;
  if (entry.ip) return false;
  const hostKey = normalizeHostKey(entry.hostname);
  if (hostKey && knownNames.has(hostKey)) return true;
  const laa = macLaaKey(mac);
  return Boolean(laa && laa.isLaa && knownLaaTails.has(laa.key));
}

export function filterGhostDuplicates(clientsByMac: ReadonlyMap<string, MeshClient>): MeshClient[] {
  const knownNames = new Set<string>();
  const knownLaaTails = new Set<string>();
  for (const [mac, c] of clientsByMac) {
    if (!c.ip) continue;
    const hostKey = normalizeHostKey(c.hostname);
    if (hostKey) knownNames.add(hostKey);
    const laa = macLaaKey(mac);
    if (laa) knownLaaTails.add(laa.key);
  }

  const out: MeshClient[] = [];
  for (const [mac, entry] of clientsByMac) {
    if (!isGhostEntry(mac, entry, knownNames, knownLaaTails)) {
      out.push(entry);
    }
  }
  return out;
}

export function parseMeshAps(
  nodesRaw: readonly unknown[],
  status: Record<string, unknown>
): MeshAp[] {
  const aps: MeshAp[] = [];
  for (const raw of nodesRaw) {
    if (!raw || typeof raw !== 'object') continue;
    const n = raw as Record<string, unknown>;
    const mac = normalizeMac(asText(n.mac) || asText(n.macaddr));
    aps.push({
      name: asText(n.name) || asText(n.model) || 'AP',
      model: asText(n.model),
      ip: typeof n.ip === 'string' ? n.ip : null,
      mac,
      cpu_pct: normalizePct(n.cpu_usage ?? status.cpu_usage),
      mem_used_pct: normalizePct(n.mem_usage ?? status.mem_usage)
    });
  }
  return aps;
}

export function parseMeshClients(status: Record<string, unknown>): Map<string, MeshClient> {
  const clientsByMac = new Map<string, MeshClient>();
  const rawClients = Array.isArray(status.client_list) ? status.client_list : [];
  for (const raw of rawClients) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const mac = normalizeMac(asText(c.mac) || asText(c.macaddr));
    if (!mac) continue;
    clientsByMac.set(mac, {
      mac,
      ip: typeof c.ip === 'string' && c.ip !== '0.0.0.0' ? c.ip : null,
      hostname: typeof c.hostname === 'string' ? c.hostname : null,
      band: enumBand(c.conn_type ?? c.type),
      rssi: typeof c.signal === 'number' ? c.signal : null
    });
  }
  return clientsByMac;
}
