/**
 * Pure parsers for MIKROTIK-MIB optical DDM telemetry (.1.3.6.1.4.1.14988.1.1.19.1.1)
 * and RFC 3635 EtherLike-MIB dot3StatsDuplexStatus.
 */
import type { LinkDuplexMode, OpticalDdmMetrics } from '../shared/types.ts';
import type { KvRow } from './snmpTypes.ts';

const MT_OPTICAL_PREFIX = '.1.3.6.1.4.1.14988.1.1.19.1.1.';
const SENTINEL_TEMP_MIN = 65_000;
const DBM_SCALE = 1_000;
const DBM_MIN = -50;
const DBM_MAX = 10;
const DUPLEX_HALF = 2;
const DUPLEX_FULL = 3;

const COL_WAVELENGTH = 2;
const COL_TEMP = 3;
const COL_TX_DBM = 6;
const COL_RX_DBM = 7;
const COL_RX_LOSS = 8;
const COL_TX_FAULT = 9;

interface RawOpticalRow {
  wavelength?: number;
  temp_c: number | null;
  tx_dbm: number | null;
  rx_dbm: number | null;
  rx_loss?: boolean;
  tx_fault?: boolean;
}

function parseIntStrict(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) ? n : null;
}

function scaleDbm(rawVal: number | null): number | null {
  if (rawVal === null) return null;
  const dbm = Math.round((rawVal / DBM_SCALE) * 100) / 100;
  return dbm >= DBM_MIN && dbm <= DBM_MAX ? dbm : null;
}

function parseOpticalOidPart(oid: string): { col: number; idx: string } | null {
  if (!oid.startsWith(MT_OPTICAL_PREFIX)) return null;
  const rest = oid.slice(MT_OPTICAL_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return null;
  const idx = rest.slice(dot + 1);
  if (!idx) return null;
  return { col: Number.parseInt(rest.slice(0, dot), 10), idx };
}

function applyOpticalColumn(entry: RawOpticalRow, col: number, val: number): void {
  if (col === COL_WAVELENGTH) entry.wavelength = val;
  else if (col === COL_TEMP) entry.temp_c = val >= SENTINEL_TEMP_MIN ? null : val;
  else if (col === COL_TX_DBM) entry.tx_dbm = scaleDbm(val);
  else if (col === COL_RX_DBM) entry.rx_dbm = scaleDbm(val);
  else if (col === COL_RX_LOSS) entry.rx_loss = val === 1;
  else if (col === COL_TX_FAULT) entry.tx_fault = val === 1;
}

function hasOpticalMetrics(entry: RawOpticalRow): boolean {
  if (entry.wavelength === 0) return false;
  return (
    entry.rx_dbm !== null ||
    entry.tx_dbm !== null ||
    entry.temp_c !== null ||
    Boolean(entry.rx_loss) ||
    Boolean(entry.tx_fault)
  );
}

export function parseMikrotikOpticalTable(rows: readonly KvRow[]): Map<string, OpticalDdmMetrics> {
  const acc = new Map<string, RawOpticalRow>();
  for (const [oid, raw] of rows) {
    const parsed = parseOpticalOidPart(oid);
    if (!parsed) continue;
    const val = parseIntStrict(raw);
    if (val === null) continue;
    let entry = acc.get(parsed.idx);
    if (!entry) {
      entry = { temp_c: null, tx_dbm: null, rx_dbm: null };
      acc.set(parsed.idx, entry);
    }
    applyOpticalColumn(entry, parsed.col, val);
  }

  const out = new Map<string, OpticalDdmMetrics>();
  for (const [idx, entry] of acc) {
    if (!hasOpticalMetrics(entry)) continue;
    out.set(idx, {
      rx_dbm: entry.rx_dbm,
      tx_dbm: entry.tx_dbm,
      temp_c: entry.temp_c,
      ...(entry.rx_loss !== undefined ? { rx_loss: entry.rx_loss } : {}),
      ...(entry.tx_fault !== undefined ? { tx_fault: entry.tx_fault } : {})
    });
  }
  return out;
}

export function parseDot3DuplexMap(rows: readonly KvRow[]): Map<string, LinkDuplexMode> {
  const out = new Map<string, LinkDuplexMode>();
  for (const [oid, raw] of rows) {
    const dot = oid.lastIndexOf('.');
    const idx = dot >= 0 ? oid.slice(dot + 1) : oid;
    const val = parseIntStrict(raw);
    const mode: LinkDuplexMode =
      val === DUPLEX_HALF ? 'half' : val === DUPLEX_FULL ? 'full' : 'unknown';
    out.set(idx, mode);
  }
  return out;
}
