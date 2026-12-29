/**
 * Pure parsers for RFC 2790 (HR-MIB), RFC 3805 (Printer-MIB), IANA-PRINTER-MIB,
 * IF-MIB printer counters, and Brother enterprise 2435 MIB extensions.
 */
import { hasControlChar } from '../shared/normalize.ts';
import type {
  BrotherPrinterMetrics,
  PrinterAlertEntry,
  PrinterAlertSeverity,
  PrinterCover,
  PrinterCoverStatus,
  PrinterErrorFlag,
  PrinterErrorLogEntry,
  PrinterHrStatus,
  PrinterInkColor,
  PrinterPrimaryInkColor,
  PrinterSupply,
  PrinterSupplyClass,
  PrinterSupplyKind,
  PrinterSupplyState,
  PrinterTray
} from '../shared/types.ts';
import { IF_TYPE_ETHERNET, IF_TYPE_IEEE80211, IF_TYPE_ISO_CSMACD } from './snmpOids.ts';
import { parseIntVal, unquote } from './snmpScalarParsers.ts';
import { sortNumericIds } from './snmpTableParsers.ts';
import type { KvRow } from './snmpTypes.ts';

const MAX_TEXT_LEN = 160;
const HEX_BYTE_RE = /^[0-9a-fA-F]{2}$/;
const SNMP_SENTINELS = ['no such instance', 'no such object'] as const;
const BROTHER_ENTERPRISE_OID = '.1.3.6.1.4.1.2435';
const PCT_MAX = 100;
const PCT_MIN = 0;
const COL_COLORANT_VALUE = 4;
const COL_SUPPLY_COLORANT_IDX = 3;
const COL_SUPPLY_CLASS = 4;
const COL_SUPPLY_TYPE = 5;
const COL_SUPPLY_DESCR = 6;
const COL_SUPPLY_UNIT = 7;
const COL_SUPPLY_MAX = 8;
const COL_SUPPLY_LEVEL = 9;
const SUPPLY_CLASS_CONSUMED = 3;
const SUPPLY_CLASS_RECEPTACLE = 4;
const SUPPLY_LEVEL_SOME_REMAINING = -3;
const SUPPLY_LEVEL_UNKNOWN = -2;
const SUPPLY_LEVEL_OTHER = -1;
const COL_INPUT_MAX = 9;
const COL_INPUT_CURRENT = 10;
const COL_INPUT_STATUS = 11;
const COL_INPUT_MEDIA = 12;
const COL_INPUT_NAME = 13;
const COL_OUTPUT_MAX = 4;
const COL_OUTPUT_CURRENT = 5;
const COL_OUTPUT_STATUS = 6;
const COL_OUTPUT_NAME = 7;
const COL_COVER_DESCR = 2;
const COL_COVER_STATUS = 3;
const COL_ALERT_SEVERITY = 2;
const COL_ALERT_GROUP = 5;
const COL_ALERT_CODE = 7;
const COL_ALERT_DESCR = 8;
const COL_LANG_FAMILY = 2;
const COL_LANG_DESCR = 5;
const HEX_RADIX = 16;
const BYTE_SHIFT = 8;
const BROTHER_TLV_HEADER_LEN = 3;
const BROTHER_TLV_MIN_BYTES = 3;
const BROTHER_TAG_TOTAL_PAGES = 0x00;
const BROTHER_TAG_BW_PAGES = 0x01;
const BROTHER_TAG_COLOR_PAGES = 0x02;
const BROTHER_PAGE_ID_BW = 702;
const BROTHER_PAGE_ID_COLOR = 703;
const BROTHER_PAGE_ID_A4_LETTER = 898;
const BROTHER_PAGE_ID_PHOTO_10X15 = 928;
const BROTHER_JOB_ID_PRINT_TOTAL = 1;
const BROTHER_JOB_ID_COPY_TOTAL = 3;
const BROTHER_JOB_ID_COPY_COLOR = 4;
const BROTHER_JOB_ID_PRINT_COLOR = 5;
const BROTHER_JOB_ID_PRINT_BW = 7;
const BROTHER_JOB_ID_COPY_BW = 9;
const BROTHER_MEDIA_ID_PLAIN = 0;
const BROTHER_MEDIA_ID_GLOSSY = 12;
const BROTHER_MEDIA_ID_INKJET = 104;
const BROTHER_SCAN_ID_FLATBED = 2;
const BROTHER_SCAN_ID_ADF = 4;
const MIN_HEX_BYTE_TOKENS = 2;

const ERROR_FLAG_BYTES: ReadonlyArray<ReadonlyArray<readonly [number, PrinterErrorFlag]>> = [
  [
    [0x80, 'lowPaper'],
    [0x40, 'noPaper'],
    [0x20, 'lowToner'],
    [0x10, 'noToner'],
    [0x08, 'doorOpen'],
    [0x04, 'jammed'],
    [0x02, 'offline'],
    [0x01, 'serviceRequested']
  ],
  [
    [0x80, 'inputTrayMissing'],
    [0x40, 'outputTrayMissing'],
    [0x20, 'markerSupplyMissing'],
    [0x10, 'outputNearFull'],
    [0x08, 'outputFull'],
    [0x04, 'inputTrayEmpty'],
    [0x02, 'overduePreventiveMaint']
  ]
];

const HR_STATUS_MAP: ReadonlyMap<number, PrinterHrStatus> = new Map([
  [1, 'other'],
  [2, 'unknown'],
  [3, 'idle'],
  [4, 'printing'],
  [5, 'warmup']
]);

const SUPPLY_UNIT_MAP: ReadonlyMap<number, string> = new Map([
  [3, 'tenThousandthsOfInches'],
  [4, 'micrometers'],
  [7, 'impressions'],
  [8, 'sheets'],
  [11, 'hours'],
  [12, 'thousandthsOfOunces'],
  [13, 'tenthsOfGrams'],
  [14, 'hundrethsOfFluidOunces'],
  [15, 'tenthsOfMilliliters'],
  [16, 'feet'],
  [17, 'meters'],
  [18, 'items'],
  [19, 'percent']
]);

const SUPPLY_TYPE_MAP: ReadonlyMap<number, PrinterSupplyKind> = new Map([
  [3, 'toner'],
  [21, 'toner'],
  [5, 'ink'],
  [6, 'ink'],
  [9, 'drum'],
  [15, 'fuser'],
  [4, 'waste'],
  [8, 'waste'],
  [14, 'waste'],
  [24, 'waste'],
  [18, 'maintenance'],
  [19, 'maintenance'],
  [20, 'maintenance']
]);

const COVER_STATUS_MAP: ReadonlyMap<number, PrinterCoverStatus> = new Map([
  [1, 'other'],
  [2, 'unknown'],
  [3, 'open'],
  [4, 'closed'],
  [5, 'interlockOpen'],
  [6, 'interlockClosed']
]);

const ALERT_SEVERITY_MAP: ReadonlyMap<number, PrinterAlertSeverity> = new Map([
  [1, 'other'],
  [3, 'critical'],
  [4, 'warning'],
  [5, 'warningBinaryChangeEvent']
]);

const LANG_FAMILY_MAP: ReadonlyMap<number, string> = new Map([
  [3, 'PCL'],
  [5, 'PJL'],
  [6, 'PostScript'],
  [47, 'PCLXL'],
  [54, 'PDF'],
  [55, 'RPDL'],
  [60, 'CGM'],
  [61, 'JPEG'],
  [84, 'PWG']
]);

const BROTHER_INK_TAGS: ReadonlyMap<number, PrinterPrimaryInkColor> = new Map([
  [0x31, 'black'],
  [0x32, 'yellow'],
  [0x33, 'cyan'],
  [0x34, 'magenta']
]);

function parseHexBytes(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  if (SNMP_SENTINELS.some((s) => lower.includes(s))) return null;
  const cleaned = unquote(raw)
    .replace(/^hex-string:\s*/i, '')
    .trim();
  if (!cleaned) return [];
  const tokens = cleaned.split(/\s+/);
  const bytes: number[] = [];
  for (const tok of tokens) {
    if (!HEX_BYTE_RE.test(tok)) return null;
    bytes.push(Number.parseInt(tok, HEX_RADIX));
  }
  return bytes;
}

function decodeByteArrayText(bytes: readonly number[]): string {
  const buf = Uint8Array.from(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('iso-8859-1').decode(buf);
  }
}

export function decodeSnmpText(raw: string | undefined, maxLen = MAX_TEXT_LEN): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (SNMP_SENTINELS.some((s) => lower.includes(s))) return null;
  const trimmed = raw.trim();
  let text: string;
  if (/^hex-string:\s*/i.test(trimmed)) {
    const bytes = parseHexBytes(trimmed);
    if (!bytes) return null;
    text = decodeByteArrayText(bytes);
  } else {
    const inner = unquote(trimmed).trim();
    const hexCandidate =
      trimmed.startsWith('"') &&
      trimmed.endsWith('"') &&
      inner.split(/\s+/).length >= MIN_HEX_BYTE_TOKENS
        ? parseHexBytes(inner)
        : null;
    text = hexCandidate ? decodeByteArrayText(hexCandidate) : unquote(raw);
  }
  let sanitized = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    sanitized += hasControlChar(ch) ? ' ' : ch;
  }
  const normalized = sanitized.replaceAll(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > maxLen ? normalized.slice(0, maxLen) : normalized;
}

export function groupTableByRow(
  tableOid: string,
  rows: readonly KvRow[]
): Map<string, Map<number, string>> {
  const prefix = tableOid.endsWith('.') ? tableOid : `${tableOid}.`;
  const table = new Map<string, Map<number, string>>();
  for (const [k, v] of rows) {
    if (!k.startsWith(prefix)) continue;
    const rest = k.slice(prefix.length);
    const dot = rest.indexOf('.');
    if (dot <= 0) continue;
    const colStr = rest.slice(0, dot);
    const rowKey = rest.slice(dot + 1);
    if (!/^\d+$/.test(colStr) || !rowKey) continue;
    const col = Number.parseInt(colStr, 10);
    let row = table.get(rowKey);
    if (!row) {
      row = new Map<number, string>();
      table.set(rowKey, row);
    }
    row.set(col, v);
  }
  return table;
}

export function stripColPrefix(colOid: string, rows: readonly KvRow[]): Map<string, string> {
  const prefix = colOid.endsWith('.') ? colOid : `${colOid}.`;
  const out = new Map<string, string>();
  for (const [k, v] of rows) {
    if (k.startsWith(prefix)) {
      out.set(k.slice(prefix.length), v);
    }
  }
  return out;
}

export function isBrotherPrinter(sysObjectId: string | null, sysDescr: string | null): boolean {
  if (sysObjectId && sysObjectId.trim().startsWith(BROTHER_ENTERPRISE_OID)) return true;
  return Boolean(sysDescr && /brother/i.test(sysDescr));
}

export function parseHrPrinterStatus(raw: string | undefined): PrinterHrStatus {
  const num = raw === undefined ? null : parseIntVal(raw);
  if (num === null) return 'unknown';
  return HR_STATUS_MAP.get(num) ?? 'unknown';
}

export function decodeHrPrinterErrorState(raw: string | undefined): PrinterErrorFlag[] {
  if (!raw) return [];
  const bytes = parseHexBytes(raw);
  if (!bytes || bytes.length === 0) return [];
  const flags: PrinterErrorFlag[] = [];
  for (let byteIdx = 0; byteIdx < ERROR_FLAG_BYTES.length && byteIdx < bytes.length; byteIdx += 1) {
    const val = bytes[byteIdx] ?? 0;
    const defs = ERROR_FLAG_BYTES[byteIdx] ?? [];
    for (const [mask, flag] of defs) {
      if ((val & mask) !== 0) flags.push(flag);
    }
  }
  return flags;
}

function matchInkColor(source: string): PrinterInkColor {
  if (source.includes('cyan') || source.includes('cian')) return 'cyan';
  if (source.includes('magenta')) return 'magenta';
  if (source.includes('yellow') || source.includes('amarillo')) return 'yellow';
  if (/\b(black|negro|k)\b/.test(source) || source.includes('black')) return 'black';
  return 'other';
}

function inferInkColor(rawColorant: string | null, descr: string): PrinterInkColor {
  if (rawColorant) {
    const fromColorant = matchInkColor(rawColorant.toLowerCase());
    if (fromColorant !== 'other') return fromColorant;
  }
  return matchInkColor(descr.toLowerCase());
}

function parseRowIndex(rowKey: string, fallback: number): number {
  const tail = rowKey.slice(rowKey.lastIndexOf('.') + 1);
  return /^\d+$/.test(tail) ? Number.parseInt(tail, 10) : fallback;
}

function parseHrDevIdx(rowKey: string): string {
  const dot = rowKey.indexOf('.');
  return dot > 0 ? rowKey.slice(0, dot) : '1';
}

function resolveSupplyClass(classNum: number | null): PrinterSupplyClass {
  if (classNum === SUPPLY_CLASS_RECEPTACLE) return 'receptacle';
  if (classNum === SUPPLY_CLASS_CONSUMED) return 'consumed';
  return 'other';
}

function resolveSupplyState(rawLevel: number, supplyClass: PrinterSupplyClass): PrinterSupplyState {
  if (rawLevel === SUPPLY_LEVEL_SOME_REMAINING) return 'some_remaining';
  if (rawLevel === SUPPLY_LEVEL_UNKNOWN || rawLevel === SUPPLY_LEVEL_OTHER) return 'unknown';
  if (rawLevel === 0 && supplyClass !== 'receptacle') return 'empty';
  return 'ok';
}

function computeSupplyLevelPct(rawLevel: number, maxCapacity: number): number | null {
  if (maxCapacity <= 0 || rawLevel < 0) return null;
  return Math.min(PCT_MAX, Math.max(PCT_MIN, Math.round((rawLevel / maxCapacity) * PCT_MAX)));
}

function resolveColorantValue(
  row: ReadonlyMap<number, string>,
  rowKey: string,
  colorantMap: ReadonlyMap<string, ReadonlyMap<number, string>>
): string | null {
  const colorantIdxRaw = row.get(COL_SUPPLY_COLORANT_IDX);
  const colorantIdx = colorantIdxRaw ? parseIntVal(colorantIdxRaw) : null;
  if (!colorantIdx || colorantIdx <= 0) return null;
  const hrDevIdx = parseHrDevIdx(rowKey);
  return decodeSnmpText(
    colorantMap.get(`${hrDevIdx}.${String(colorantIdx)}`)?.get(COL_COLORANT_VALUE)
  );
}

function parsePrinterSupplyRow(
  rowKey: string,
  index: number,
  row: ReadonlyMap<number, string>,
  colorantMap: ReadonlyMap<string, ReadonlyMap<number, string>>
): PrinterSupply {
  const colorantValue = resolveColorantValue(row, rowKey, colorantMap);
  const supplyClass = resolveSupplyClass(parseIntVal(row.get(COL_SUPPLY_CLASS) ?? ''));
  const typeNum = parseIntVal(row.get(COL_SUPPLY_TYPE) ?? '');
  const kind: PrinterSupplyKind = (typeNum !== null && SUPPLY_TYPE_MAP.get(typeNum)) || 'other';
  const name = decodeSnmpText(row.get(COL_SUPPLY_DESCR)) ?? `Supply ${String(index)}`;
  const unitNum = parseIntVal(row.get(COL_SUPPLY_UNIT) ?? '');
  const unit = unitNum !== null ? (SUPPLY_UNIT_MAP.get(unitNum) ?? null) : null;
  const maxCapacity = parseIntVal(row.get(COL_SUPPLY_MAX) ?? '') ?? SUPPLY_LEVEL_OTHER;
  const rawLevel = parseIntVal(row.get(COL_SUPPLY_LEVEL) ?? '') ?? SUPPLY_LEVEL_UNKNOWN;
  const color = inferInkColor(colorantValue, name);
  return {
    index,
    key: `${supplyClass}:${kind}:${color}:${String(index)}`,
    name,
    supply_class: supplyClass,
    kind,
    color,
    raw_level: rawLevel,
    max_capacity: maxCapacity,
    level_pct: computeSupplyLevelPct(rawLevel, maxCapacity),
    unit,
    state: resolveSupplyState(rawLevel, supplyClass)
  };
}

export function parsePrinterSupplies(
  suppliesTableOid: string,
  supplyRows: readonly KvRow[],
  colorantTableOid: string,
  colorantRows: readonly KvRow[]
): PrinterSupply[] {
  const suppliesMap = groupTableByRow(suppliesTableOid, supplyRows);
  const colorantMap = groupTableByRow(colorantTableOid, colorantRows);
  const keys = [...suppliesMap.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const out: PrinterSupply[] = [];
  let seq = 1;
  for (const rowKey of keys) {
    const row = suppliesMap.get(rowKey);
    if (!row) continue;
    out.push(parsePrinterSupplyRow(rowKey, parseRowIndex(rowKey, seq++), row, colorantMap));
  }
  return out;
}

interface TrayColumnSpec {
  readonly prefix: string;
  readonly nameCol: number;
  readonly mediaCol: number | null;
  readonly maxCol: number;
  readonly currentCol: number;
  readonly statusCol: number;
}

const INPUT_TRAY_COLS: TrayColumnSpec = {
  prefix: 'Tray',
  nameCol: COL_INPUT_NAME,
  mediaCol: COL_INPUT_MEDIA,
  maxCol: COL_INPUT_MAX,
  currentCol: COL_INPUT_CURRENT,
  statusCol: COL_INPUT_STATUS
};

const OUTPUT_TRAY_COLS: TrayColumnSpec = {
  prefix: 'Output',
  nameCol: COL_OUTPUT_NAME,
  mediaCol: null,
  maxCol: COL_OUTPUT_MAX,
  currentCol: COL_OUTPUT_CURRENT,
  statusCol: COL_OUTPUT_STATUS
};

function parsePrinterTrays(
  tableOid: string,
  rows: readonly KvRow[],
  cols: TrayColumnSpec
): PrinterTray[] {
  const table = groupTableByRow(tableOid, rows);
  const keys = [...table.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const out: PrinterTray[] = [];
  let seq = 1;
  for (const rowKey of keys) {
    const row = table.get(rowKey);
    if (!row) continue;
    const index = parseRowIndex(rowKey, seq++);
    out.push({
      index,
      name: decodeSnmpText(row.get(cols.nameCol)) ?? `${cols.prefix} ${String(index)}`,
      media_name: cols.mediaCol !== null ? decodeSnmpText(row.get(cols.mediaCol)) : null,
      max_capacity: parseIntVal(row.get(cols.maxCol) ?? ''),
      current_or_remaining: parseIntVal(row.get(cols.currentCol) ?? ''),
      status_code: parseIntVal(row.get(cols.statusCol) ?? '')
    });
  }
  return out;
}

export function parsePrinterInputTrays(tableOid: string, rows: readonly KvRow[]): PrinterTray[] {
  return parsePrinterTrays(tableOid, rows, INPUT_TRAY_COLS);
}

export function parsePrinterOutputTrays(tableOid: string, rows: readonly KvRow[]): PrinterTray[] {
  return parsePrinterTrays(tableOid, rows, OUTPUT_TRAY_COLS);
}

export function parsePrinterCovers(tableOid: string, rows: readonly KvRow[]): PrinterCover[] {
  const table = groupTableByRow(tableOid, rows);
  const keys = [...table.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const out: PrinterCover[] = [];
  let seq = 1;
  for (const rowKey of keys) {
    const row = table.get(rowKey);
    if (!row) continue;
    const index = parseRowIndex(rowKey, seq++);
    const st = parseIntVal(row.get(COL_COVER_STATUS) ?? '');
    out.push({
      index,
      descr: decodeSnmpText(row.get(COL_COVER_DESCR)) ?? `Cover ${String(index)}`,
      status: (st !== null && COVER_STATUS_MAP.get(st)) || 'unknown'
    });
  }
  return out;
}

export function parsePrinterAlerts(tableOid: string, rows: readonly KvRow[]): PrinterAlertEntry[] {
  const table = groupTableByRow(tableOid, rows);
  const keys = [...table.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const out: PrinterAlertEntry[] = [];
  let seq = 1;
  for (const rowKey of keys) {
    const row = table.get(rowKey);
    if (!row) continue;
    const index = parseRowIndex(rowKey, seq++);
    const sev = parseIntVal(row.get(COL_ALERT_SEVERITY) ?? '');
    out.push({
      index,
      severity: (sev !== null && ALERT_SEVERITY_MAP.get(sev)) || 'other',
      group: parseIntVal(row.get(COL_ALERT_GROUP) ?? ''),
      code: parseIntVal(row.get(COL_ALERT_CODE) ?? ''),
      description: decodeSnmpText(row.get(COL_ALERT_DESCR)) ?? ''
    });
  }
  return out;
}

export function parsePrinterLanguages(tableOid: string, rows: readonly KvRow[]): string[] {
  const table = groupTableByRow(tableOid, rows);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of table.values()) {
    const fam = parseIntVal(row.get(COL_LANG_FAMILY) ?? '');
    const famLabel = fam !== null ? (LANG_FAMILY_MAP.get(fam) ?? null) : null;
    const rawDesc = decodeSnmpText(row.get(COL_LANG_DESCR));
    const descLabel = rawDesc && !/^\d+$/.test(rawDesc) ? rawDesc : null;
    const label = famLabel ?? descLabel;
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

export function sumPrinterNetOctets(
  ifTypeMap: ReadonlyMap<string, number | null>,
  hcInMap: ReadonlyMap<string, number | null>,
  hcOutMap: ReadonlyMap<string, number | null>,
  legInMap: ReadonlyMap<string, number | null>,
  legOutMap: ReadonlyMap<string, number | null>
): { rx: number | null; tx: number | null } {
  const physIfs = sortNumericIds(
    [...ifTypeMap.entries()]
      .filter(
        ([, t]) => t === IF_TYPE_ETHERNET || t === IF_TYPE_ISO_CSMACD || t === IF_TYPE_IEEE80211
      )
      .map(([idx]) => idx)
  );
  if (physIfs.length === 0) return { rx: null, tx: null };
  const allHaveHc = physIfs.every(
    (idx) =>
      hcInMap.get(idx) !== undefined &&
      hcInMap.get(idx) !== null &&
      hcOutMap.get(idx) !== undefined &&
      hcOutMap.get(idx) !== null
  );
  const inM = allHaveHc ? hcInMap : legInMap;
  const outM = allHaveHc ? hcOutMap : legOutMap;
  let rxSum = 0;
  let txSum = 0;
  let hasRx = false;
  let hasTx = false;
  for (const idx of physIfs) {
    const r = inM.get(idx);
    const t = outM.get(idx);
    if (typeof r === 'number') {
      rxSum += r;
      hasRx = true;
    }
    if (typeof t === 'number') {
      txSum += t;
      hasTx = true;
    }
  }
  return { rx: hasRx ? rxSum : null, tx: hasTx ? txSum : null };
}

function decodeBigEndianUint(bytes: readonly number[], start: number, len: number): number {
  let acc = 0;
  for (let i = 0; i < len; i += 1) {
    acc = acc * 2 ** BYTE_SHIFT + (bytes[start + i] ?? 0);
  }
  return acc;
}

/**
 * Parses Brother enterprise 2435 octet-string TLV records terminated by 0xFF.
 * Real Brother firmware emits `[tag, subtype(0x01), len, ...beValue]` (e.g. `31 01 04 00 00 00 01`).
 */
function parseBrotherTlvValues(raw: string | undefined): Map<number, number> {
  const out = new Map<number, number>();
  if (!raw) return out;
  const bytes = parseHexBytes(raw);
  if (!bytes || bytes.length === 0) return out;
  let offset = 0;
  while (offset < bytes.length) {
    const tag = bytes[offset];
    if (tag === undefined || tag === 0xff) {
      offset += 1;
      continue;
    }
    if (tag === 0x00 && bytes[offset + 1] !== 0x01) {
      offset += 1;
      continue;
    }
    if (offset + BROTHER_TLV_MIN_BYTES > bytes.length) break;
    const len = bytes[offset + 2] ?? 0;
    const valStart = offset + BROTHER_TLV_HEADER_LEN;
    if (len === 0 || valStart + len > bytes.length) break;
    out.set(tag, decodeBigEndianUint(bytes, valStart, len));
    offset = valStart + len;
  }
  return out;
}

export function parseBrotherInkStatusOctet(
  raw: string | undefined
): Readonly<Partial<Record<PrinterPrimaryInkColor, boolean>>> {
  const tlv = parseBrotherTlvValues(raw);
  const out: Partial<Record<PrinterPrimaryInkColor, boolean>> = {};
  for (const [tag, val] of tlv) {
    const color = BROTHER_INK_TAGS.get(tag);
    if (color) out[color] = val > 0;
  }
  return out;
}

function parseBrotherPageCounterOctet(raw: string | undefined): {
  total: number | null;
  color: number | null;
  bw: number | null;
} {
  if (!raw) return { total: null, color: null, bw: null };
  const tlv = parseBrotherTlvValues(raw);
  if (tlv.size > 0) {
    return {
      total: tlv.get(BROTHER_TAG_TOTAL_PAGES) ?? null,
      color: tlv.get(BROTHER_TAG_COLOR_PAGES) ?? null,
      bw: tlv.get(BROTHER_TAG_BW_PAGES) ?? null
    };
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return { total: parseIntVal(trimmed), color: null, bw: null };
  }
  return { total: null, color: null, bw: null };
}

function parseBrotherRecentErrors(
  tableOid: string,
  rows: readonly KvRow[]
): PrinterErrorLogEntry[] {
  const table = groupTableByRow(tableOid, rows);
  const keys = sortNumericIds(table.keys());
  const out: PrinterErrorLogEntry[] = [];
  for (const k of keys) {
    const row = table.get(k);
    if (!row) continue;
    const message = decodeSnmpText(row.get(2));
    if (!message) continue;
    const idx = /^\d+$/.test(k) ? Number.parseInt(k, 10) : out.length + 1;
    out.push({
      index: idx,
      message,
      page: parseIntVal(row.get(3) ?? '')
    });
  }
  return out;
}

function parseBrotherNumericCounters(
  tableOid: string,
  rows: readonly KvRow[]
): Map<number, number> {
  const table = groupTableByRow(tableOid, rows);
  const out = new Map<number, number>();
  for (const k of sortNumericIds(table.keys())) {
    const row = table.get(k);
    if (!row) continue;
    const rawId = row.get(2);
    const rawValue = row.get(3);
    if (rawId === undefined || rawValue === undefined) continue;
    const id = parseIntVal(rawId);
    const value = parseIntVal(rawValue);
    if (id !== null && value !== null) out.set(id, value);
  }
  return out;
}

export function buildBrotherMetrics(input: {
  readonly statusRaw?: string;
  readonly inkRaw?: string;
  readonly pageCounterRaw?: string;
  readonly errorTableOid: string;
  readonly errorRows: readonly KvRow[];
  readonly pagesTableOid: string;
  readonly pagesRows: readonly KvRow[];
  readonly jobsTableOid: string;
  readonly jobsRows: readonly KvRow[];
  readonly mediaTableOid: string;
  readonly mediaRows: readonly KvRow[];
  readonly scansTableOid: string;
  readonly scansRows: readonly KvRow[];
}): BrotherPrinterMetrics {
  const tlvPages = parseBrotherPageCounterOctet(input.pageCounterRaw);
  const pages = parseBrotherNumericCounters(input.pagesTableOid, input.pagesRows);
  const jobs = parseBrotherNumericCounters(input.jobsTableOid, input.jobsRows);
  const media = parseBrotherNumericCounters(input.mediaTableOid, input.mediaRows);
  const scans = parseBrotherNumericCounters(input.scansTableOid, input.scansRows);

  const pagesBreakdown =
    pages.size > 0 || tlvPages.total !== null
      ? {
          total: tlvPages.total,
          color: pages.get(BROTHER_PAGE_ID_COLOR) ?? tlvPages.color,
          bw: pages.get(BROTHER_PAGE_ID_BW) ?? tlvPages.bw,
          a4_letter: pages.get(BROTHER_PAGE_ID_A4_LETTER) ?? null,
          photo_10x15: pages.get(BROTHER_PAGE_ID_PHOTO_10X15) ?? null
        }
      : null;

  const jobBreakdown =
    jobs.size > 0
      ? {
          print_color: jobs.get(BROTHER_JOB_ID_PRINT_COLOR) ?? null,
          print_bw: jobs.get(BROTHER_JOB_ID_PRINT_BW) ?? null,
          print_total: jobs.get(BROTHER_JOB_ID_PRINT_TOTAL) ?? null,
          copy_color: jobs.get(BROTHER_JOB_ID_COPY_COLOR) ?? null,
          copy_bw: jobs.get(BROTHER_JOB_ID_COPY_BW) ?? null,
          copy_total: jobs.get(BROTHER_JOB_ID_COPY_TOTAL) ?? null
        }
      : null;

  const mediaBreakdown =
    media.size > 0
      ? {
          plain: media.get(BROTHER_MEDIA_ID_PLAIN) ?? null,
          glossy: media.get(BROTHER_MEDIA_ID_GLOSSY) ?? null,
          inkjet: media.get(BROTHER_MEDIA_ID_INKJET) ?? null
        }
      : null;

  const scanCounts =
    scans.size > 0
      ? {
          flatbed: scans.get(BROTHER_SCAN_ID_FLATBED) ?? null,
          adf_or_page_count: scans.get(BROTHER_SCAN_ID_ADF) ?? null
        }
      : null;

  return {
    status_code: input.statusRaw ? parseIntVal(input.statusRaw) : null,
    ink_ok_by_color: parseBrotherInkStatusOctet(input.inkRaw),
    page_counter: tlvPages.total,
    pages_breakdown: pagesBreakdown,
    job_breakdown: jobBreakdown,
    media_breakdown: mediaBreakdown,
    scan_counts: scanCounts,
    refill_counts: null,
    recent_errors: parseBrotherRecentErrors(input.errorTableOid, input.errorRows)
  };
}
