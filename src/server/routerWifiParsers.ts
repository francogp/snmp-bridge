/**
 * Pure field parsers for MikroTik RouterOS REST API Wi-Fi registration rows.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { WifiBand } from '../shared/types.ts';

export function parseLinkMacs(raw: unknown, primaryMac: string): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const out = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const nm = normalizeMac(item);
    if (nm && nm !== primaryMac) out.add(nm);
  }
  return [...out].sort();
}

export function parseWifiBand(raw: unknown, iface: string | null): WifiBand {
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

export function parseWifiRssi(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
