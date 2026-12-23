/**
 * Pure scalar parsers for net-snmp outputs (strings, integers, timeticks, and sizes).
 */
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_MINUTE = 60;
const HUNDREDTHS_PER_UNIT = 100;
const KB_UNIT = 1024;
const MIN_QUOTED_LEN = 2;

export function unquote(val: string): string {
  const s = val.trim();
  if (s.length >= MIN_QUOTED_LEN && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function parseIntVal(val: string | null | undefined): number | null {
  if (!val) return null;
  const s = unquote(val);
  if (s.includes('No Such') || s.includes('noSuch')) return null;
  const m = /-?\d+/.exec(s);
  return m?.[0] ? Number.parseInt(m[0], 10) : null;
}

export function parseTimeticksSec(val: string | null | undefined): number | null {
  if (!val) return null;
  const s = unquote(val);
  if (/^\d+$/.test(s)) {
    return Math.floor(Number.parseInt(s, 10) / HUNDREDTHS_PER_UNIT);
  }
  const m = /^(\d+):(\d+):(\d+):(\d+)\.\d+$/.exec(s);
  if (m?.[1] && m[2] && m[3] && m[4]) {
    const d = Number.parseInt(m[1], 10);
    const h = Number.parseInt(m[2], 10);
    const mi = Number.parseInt(m[3], 10);
    const sec = Number.parseInt(m[4], 10);
    return d * SECONDS_PER_DAY + h * SECONDS_PER_HOUR + mi * SECONDS_PER_MINUTE + sec;
  }
  return parseIntVal(s);
}

export function parseSizeKb(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const s = unquote(raw).trim();
  if (s.includes('No Such') || s.includes('noSuch')) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|B)?$/i.exec(s);
  if (!m?.[1]) return null;
  const val = Number(m[1]);
  const unit = (m[2] ?? 'KB').toUpperCase();
  const multMap = new Map<string, number>([
    ['B', 1 / KB_UNIT],
    ['KB', 1],
    ['MB', KB_UNIT],
    ['GB', KB_UNIT ** 2],
    ['TB', KB_UNIT ** 3]
  ]);
  const mult = multMap.get(unit) ?? 1;
  return val * mult;
}
