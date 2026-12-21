/**
 * Pure formatting and normalization helpers shared between server and UI.
 */

export function normalizeMac(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim().replace(/^"+|"+$/g, '');
  if (cleaned.startsWith('Hex-STRING:')) {
    cleaned = cleaned.slice('Hex-STRING:'.length).trim();
  }
  const hex = cleaned.replaceAll(/[^0-9A-Fa-f]/g, '');
  if (hex.length !== 12 || hex === '000000000000') return null;
  const parts: string[] = [];
  for (let i = 0; i < 12; i += 2) {
    parts.push(hex.slice(i, i + 2).toUpperCase());
  }
  return parts.join(':');
}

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
  const volMatch = s.match(/Volume\s*Data(\d+)/i);
  if (volMatch?.[1]) return `V${volMatch[1]}`;
  return s.replace(/^\//, '').slice(0, 4) || 'DSK';
}

export function shortPortLabel(label: string | null | undefined): string {
  if (!label) return '';
  const s = String(label).trim();
  const m = s.match(/^((?:Port|SFP|ether)\s*\d+)/i);
  if (m?.[1]) return m[1].replaceAll(/\s+/g, '');
  return s.split(/\s+/)[0] ?? s;
}

export interface SignalQuality {
  readonly pct: number;
  readonly color: string;
  readonly level: 'good' | 'fair' | 'weak';
}

export function signalQuality(dbm: number): SignalQuality {
  const pct = Math.max(8, Math.min(100, Math.round(((dbm + 92) / 57) * 100)));
  if (dbm >= -65) return { pct, color: '#22c55e', level: 'good' };
  if (dbm >= -79) return { pct, color: '#f59e0b', level: 'fair' };
  return { pct, color: '#ef4444', level: 'weak' };
}

export function fmtUptime(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '';
  const total = Math.max(0, Math.floor(sec));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((total % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function fmtGb(gb: number | null | undefined): string {
  if (gb == null || !Number.isFinite(gb)) return '-';
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)} TB`;
  if (gb >= 100) return `${Math.round(gb)} GB`;
  return `${gb.toFixed(1)} GB`;
}

export function normName(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}
