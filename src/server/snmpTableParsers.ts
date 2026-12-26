/**
 * Pure key-value and interface row helpers for net-snmp table outputs.
 */
import type { KvRow } from './snmpTypes.ts';

const SNMP_SENTINELS = [
  'no such object',
  'no such instance',
  'no more variables left',
  'end of mib'
] as const;

const MIN_SORT_FALLBACK = 999;
const OID_LINE_START_RE = /^\.\d+\./;

export function unfoldSnmpLines(stdout: string): string {
  const unfolded: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (OID_LINE_START_RE.test(trimmed) || unfolded.length === 0) {
      unfolded.push(trimmed);
    } else {
      unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]} ${trimmed}`;
    }
  }
  return unfolded.join('\n');
}

export function splitKv(lines: string): KvRow[] {
  const out: KvRow[] = [];
  for (const raw of lines.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.startsWith('.')) continue;
    const sp = line.search(/\s/);
    const key = sp >= 0 ? line.slice(0, sp) : line;
    const val = sp >= 0 ? line.slice(sp).trim() : '';
    const vl = val.toLowerCase();
    if (SNMP_SENTINELS.some((sen) => vl.includes(sen))) continue;
    out.push([key, val]);
  }
  return out;
}

export function oidTail(oid: string): string {
  const idx = oid.lastIndexOf('.');
  return idx >= 0 ? oid.slice(idx + 1) : oid;
}

export function rowsToMap<T>(rows: readonly KvRow[], mapVal: (v: string) => T): Map<string, T> {
  const m = new Map<string, T>();
  for (const [k, v] of rows) {
    m.set(oidTail(k), mapVal(v));
  }
  return m;
}

export function sortNumericIds(ids: Iterable<string>): string[] {
  return [...ids].sort((a, b) => {
    const na = /^\d+$/.test(a) ? Number.parseInt(a, 10) : MIN_SORT_FALLBACK;
    const nb = /^\d+$/.test(b) ? Number.parseInt(b, 10) : MIN_SORT_FALLBACK;
    return na - nb;
  });
}

export function readInterfaceRowFields(
  idx: string,
  statusM: ReadonlyMap<string, number | null>,
  speedM: ReadonlyMap<string, number | null>,
  inM: ReadonlyMap<string, number | null>,
  outM: ReadonlyMap<string, number | null>
): {
  status: 'up' | 'down';
  speed_mbps: number;
  in_octets: number | null;
  out_octets: number | null;
} {
  return {
    status: statusM.get(idx) === 1 ? 'up' : 'down',
    speed_mbps: speedM.get(idx) ?? 0,
    in_octets: inM.get(idx) ?? null,
    out_octets: outM.get(idx) ?? null
  };
}
