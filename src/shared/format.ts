/**
 * Pure port and uptime formatting helpers shared between server and UI.
 */
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_MINUTE = 60;

const GENERIC_PORT_NUM_RE = /^(?:Port|ether|eth)[\s-]*(\d+)/i;
const PHYS_PORT_PREFIX_RE = /^(QSFP(?:\+|28)?|SFP(?:\+|28)?|gi|fa|te|wlan)[\s-]*(\d+)/i;
const PORT_ALIAS_PAREN_RE = /\s*\([^)]*\)/g;
const WHITESPACE_RE = /\s+/g;

export function shortPortLabel(label: string | null | undefined): string {
  if (!label) return '';
  const s = String(label).trim();
  const portMatch = GENERIC_PORT_NUM_RE.exec(s);
  if (portMatch?.[1]) return `Ether ${portMatch[1]}`;
  const m = PHYS_PORT_PREFIX_RE.exec(s);
  if (m?.[1] && m[2]) return `${m[1]} ${m[2]}`;
  return s.split(/\s+/)[0] ?? s;
}

export function normalizeTopologyPortKey(rawLabel: string): string {
  const base = rawLabel.replace(PORT_ALIAS_PAREN_RE, '').trim();
  if (!base) return '';
  return shortPortLabel(base).toLowerCase().replace(WHITESPACE_RE, '');
}

export function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function fmtUptime(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '';
  const total = Math.max(0, Math.floor(sec));
  const d = Math.floor(total / SECONDS_PER_DAY);
  const h = Math.floor((total % SECONDS_PER_DAY) / SECONDS_PER_HOUR);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((total % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
