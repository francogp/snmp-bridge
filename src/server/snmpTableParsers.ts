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

function isSnmpSentinelValue(val: string): boolean {
  const lower = val.toLowerCase();
  return SNMP_SENTINELS.some((sen) => lower.includes(sen));
}

function parseNumericSortKey(id: string): number {
  if (/^\d+$/.test(id)) {
    return Number.parseInt(id, 10);
  }
  return MIN_SORT_FALLBACK;
}

/**
 * Joins wrapped continuation lines emitted by net-snmp table walks.
 */
export function unfoldSnmpLines(stdout: string): string {
  const unfolded: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (OID_LINE_START_RE.test(trimmed) || unfolded.length === 0) {
      unfolded.push(trimmed);
    } else {
      unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]} ${trimmed}`;
    }
  }
  return unfolded.join('\n');
}

/**
 * Parses OID/value rows from unfolded net-snmp output, discarding sentinel responses.
 */
export function splitKv(lines: string): KvRow[] {
  const out: KvRow[] = [];
  for (const raw of lines.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.startsWith('.')) {
      continue;
    }
    const sp = line.search(/\s/);
    let key = line;
    let val = '';
    if (sp >= 0) {
      key = line.slice(0, sp);
      val = line.slice(sp).trim();
    }
    if (isSnmpSentinelValue(val)) {
      continue;
    }
    out.push([key, val]);
  }
  return out;
}

/**
 * Returns the final dotted segment of an SNMP OID.
 */
export function oidTail(oid: string): string {
  const idx = oid.lastIndexOf('.');
  if (idx >= 0) {
    return oid.slice(idx + 1);
  }
  return oid;
}

/**
 * Indexes walked OID/value rows by trailing index using the given value mapper.
 */
export function rowsToMap<T>(rows: readonly KvRow[], mapVal: (v: string) => T): Map<string, T> {
  const m = new Map<string, T>();
  for (const [k, v] of rows) {
    m.set(oidTail(k), mapVal(v));
  }
  return m;
}

/**
 * Sorts string interface indices numerically, pushing non-numeric ids to the end.
 */
export function sortNumericIds(ids: Iterable<string>): string[] {
  return [...ids].sort((a, b) => parseNumericSortKey(a) - parseNumericSortKey(b));
}

/**
 * Extracts normalized operational state, link speed, and octet counters for an interface index.
 */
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
  const rawStatus = statusM.get(idx);
  const status: 'up' | 'down' = rawStatus === 1 ? 'up' : 'down';
  return {
    status,
    speed_mbps: speedM.get(idx) ?? 0,
    in_octets: inM.get(idx) ?? null,
    out_octets: outM.get(idx) ?? null
  };
}
