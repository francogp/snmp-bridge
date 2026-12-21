/**
 * Pure disk name formatting, size formatting, and fullest-volume helpers shared across server and UI.
 */
import type { StorageVolume, TopologyNode } from './types.ts';

const SHORT_DISK_MAX_LEN = 4;
const GB_PER_TB = 1024;
const GB_ROUND_THRESHOLD = 100;

export function cleanDiskName(name: string | null | undefined): string {
  const s = String(name ?? '').trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function shortDiskLabel(name: string | null | undefined, multi: boolean): string {
  if (!multi || !name) return 'DSK';
  const s = cleanDiskName(name);
  if (/^[A-Z]:$/.test(s)) return s;
  if (s === '/') return '/';
  const volMatch = /Volume\s*Data(\d+)/i.exec(s);
  if (volMatch?.[1]) return `V${volMatch[1]}`;
  return s.replace(/^\//, '').slice(0, SHORT_DISK_MAX_LEN) || 'DSK';
}

export function fmtGb(gb: number | null | undefined): string {
  if (gb === null || gb === undefined || !Number.isFinite(gb)) return '-';
  if (gb >= GB_PER_TB) return `${(gb / GB_PER_TB).toFixed(1)} TB`;
  if (gb >= GB_ROUND_THRESHOLD) return `${Math.round(gb)} GB`;
  return `${gb.toFixed(1)} GB`;
}

export function fullestDisk(node: TopologyNode): StorageVolume | null {
  const list = node.storage ?? [];
  if (!list.length) return null;
  let best = list[0];
  if (!best) return null;
  for (let i = 1; i < list.length; i += 1) {
    const cur = list[i];
    if (cur && cur.used_pct > best.used_pct) best = cur;
  }
  return best;
}
