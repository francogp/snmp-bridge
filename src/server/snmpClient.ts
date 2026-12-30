/**
 * Safe net-snmp CLI wrapper using execFile, 0700 temp dirs, 0600 snmp.conf, and scrubbed env.
 */
import { type ChildProcess, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isEligiblePhysicalMac, sanitizeSerialNumber } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import type {
  HddDisk,
  LinkDuplexMode,
  OpticalDdmMetrics,
  PrinterTelemetry,
  StorageVolume
} from '../shared/types.ts';
import { snmpCredentialFor, snmpPortFor, type Settings } from './config.ts';
import { normalizeEngineId } from './deviceEngineId.ts';
import type { PrinterSnmpCredential } from './printerConfig.ts';
import {
  buildBrotherMetrics,
  decodeHrPrinterErrorState,
  decodeSnmpText,
  isBrotherPrinter,
  parseHrPrinterStatus,
  parsePrinterAlerts,
  parsePrinterCovers,
  parsePrinterInputTrays,
  parsePrinterLanguages,
  parsePrinterOutputTrays,
  parsePrinterSupplies,
  stripColPrefix,
  sumPrinterNetOctets
} from './printerSnmpParsers.ts';
import { parseLldpRemRows, parseSimpleQueues } from './snmpNeighborParsers.ts';
import {
  assertAllowedOid,
  OID_ARP_PHYS_ADDR,
  OID_ARP_TYPE,
  OID_BASE_PORT_IFINDEX,
  OID_BRIDGE_ADDR,
  OID_BRIDGE_NUM_PORTS,
  OID_SNMP_ENGINE_ID,
  OID_BROTHER_ERROR_HISTORY_TABLE,
  OID_BROTHER_INK_STATUS,
  OID_BROTHER_JOBS_TABLE,
  OID_BROTHER_MEDIA_TABLE,
  OID_BROTHER_PAGE_COUNTER,
  OID_BROTHER_PAGES_TABLE,
  OID_BROTHER_SCANS_TABLE,
  OID_BROTHER_STATUS_CODE,
  OID_CIDR_ROUTE_IFINDEX,
  OID_ENT_PHYSICAL_CLASS,
  OID_ENT_PHYSICAL_SERIAL,
  OID_EXT_HW_FAN,
  OID_EXT_HW_TEMP,
  OID_HPE_TEMP_CELSIUS,
  OID_HPE_TEMP_COND,
  OID_HPE_TEMP_LOCALE,
  OID_FDB_ADDR,
  OID_FDB_PORT,
  OID_FDB_STATUS,
  OID_HR_DEVICE_DESCR_COL,
  OID_HR_PRINTER_ERROR_STATE_COL,
  OID_HR_PRINTER_STATUS_COL,
  OID_HR_PROCESSOR_LOAD,
  OID_HR_STORAGE_ALLOC_UNITS,
  OID_HR_STORAGE_DESCR,
  OID_HR_STORAGE_SIZE,
  OID_HR_STORAGE_TYPE,
  OID_HR_STORAGE_USED,
  IF_TYPE_ETHERNET,
  IF_TYPE_IEEE80211,
  IF_TYPE_ISO_CSMACD,
  OID_DOT3_STATS_DUPLEX_STATUS,
  OID_IF_ALIAS,
  OID_IF_DESCR,
  OID_IF_HC_IN_OCTETS,
  OID_IF_HC_OUT_OCTETS,
  OID_IF_HIGH_SPEED,
  OID_IF_IN_ERRORS,
  OID_IF_IN_OCTETS_LEGACY,
  OID_IF_NAME,
  OID_IF_OPER_STATUS,
  OID_IF_OUT_ERRORS,
  OID_IF_OUT_OCTETS_LEGACY,
  OID_IF_PHYS_ADDR,
  OID_IF_TYPE,
  OID_IP_FORWARDING,
  OID_MT_SERIAL_NUMBER,
  OID_PRT_ALERT_TABLE,
  OID_PRT_COLORANT_TABLE,
  OID_PRT_CONSOLE_DISPLAY_TABLE,
  OID_PRT_COVER_TABLE,
  OID_PRT_GENERAL_NAME_COL,
  OID_PRT_GENERAL_SERIAL_COL,
  OID_PRT_INPUT_TABLE,
  OID_PRT_INTERPRETER_TABLE,
  OID_PRT_MARKER_LIFE_COUNT_COL,
  OID_PRT_MARKER_POWER_ON_COUNT_COL,
  OID_PRT_OUTPUT_TABLE,
  OID_PRT_SUPPLIES_TABLE,
  OID_SYS_LOCATION,
  OID_SYS_OBJECT_ID,
  OID_LLDP_LOC_PORT_DESC,
  OID_LLDP_REM_CHASSIS_ID,
  OID_LLDP_REM_PORT_ID,
  OID_LLDP_REM_SYS_NAME,
  OID_LM_FAN_VAL,
  OID_LM_TEMP_VAL,
  OID_MT_BOARD_TEMP,
  OID_MT_GAUGE_TEMP_VAL,
  OID_MT_CPU_TEMP,
  OID_MT_FAN_RPM,
  OID_MT_OPTICAL_BASE,
  OID_MT_QUEUE_SIMPLE_BYTES_IN,
  OID_MT_QUEUE_SIMPLE_BYTES_OUT,
  OID_MT_QUEUE_SIMPLE_NAME,
  OID_MT_QUEUE_SIMPLE_PACKETS_IN,
  OID_MT_QUEUE_SIMPLE_PACKETS_OUT,
  OID_MT_QUEUE_SIMPLE_QUEUES_IN,
  OID_MT_QUEUE_SIMPLE_QUEUES_OUT,
  OID_QBRIDGE_FDB_PORT,
  OID_QNAP_CPU_TEMP,
  OID_QNAP_FAN_RPM,
  OID_QNAP_HD_DESCR,
  OID_QNAP_HD_MODEL,
  OID_QNAP_HD_SMART,
  OID_QNAP_HD_TEMP,
  OID_QNAP_SYS_TEMP,
  OID_QNAP_VOL_DESCR,
  OID_QNAP_VOL_FREE_KB,
  OID_QNAP_VOL_FS,
  OID_QNAP_VOL_STATUS,
  OID_QNAP_VOL_TOTAL_KB,
  OID_SYS_DESCR,
  OID_SYS_NAME,
  OID_SYS_UPTIME
} from './snmpOids.ts';
import { parseDot3DuplexMap, parseMikrotikOpticalTable } from './snmpOpticalParsers.ts';
import {
  classifyDeviceCapabilities,
  formatSwitchPortName,
  resolveSwosSfpFirst,
  type SwosPortEntry
} from './snmpPortFormat.ts';
import { parseIntVal, parseSizeKb, parseTimeticksSec, unquote } from './snmpScalarParsers.ts';
import { parseHrStorage } from './snmpStorageParsers.ts';
import {
  oidTail,
  readInterfaceRowFields,
  rowsToMap,
  sortNumericIds,
  splitKv,
  unfoldSnmpLines
} from './snmpTableParsers.ts';
import type {
  KvRow,
  LldpNeighbor,
  SnmpInterfaceMetric,
  SnmpProbedDevice,
  SnmpQueueMetric,
  SnmpSensorResult,
  SnmpSwitchPortMetric
} from './snmpTypes.ts';

const KB_PER_GIB = 1024 ** 2;
const MAX_SNMP_STDOUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_SNMP_PORT = 161;
const IPV6_FAMILY = 6;
const PRINTER_LANG_CACHE_TTL_SEC = 21_600;
const MS_PER_SECOND = 1000;
const MIN_OUTER_TIMEOUT_SEC = 15;
const TIMEOUT_PAD_SEC = 2;

interface InterfaceQualityMaps {
  inErrM: Map<string, number | null>;
  outErrM: Map<string, number | null>;
  duplexM: Map<string, LinkDuplexMode>;
  opticalM: Map<string, OpticalDdmMetrics>;
}

function buildPortQualityFields(
  idx: string,
  qMaps: InterfaceQualityMaps
): Pick<SnmpInterfaceMetric, 'in_errors' | 'out_errors' | 'duplex' | 'optical'> {
  const opt = qMaps.opticalM.get(idx);
  return {
    in_errors: qMaps.inErrM.get(idx) ?? null,
    out_errors: qMaps.outErrM.get(idx) ?? null,
    duplex: qMaps.duplexM.get(idx) ?? 'unknown',
    ...(opt ? { optical: opt } : {})
  };
}
const TIMEOUT_MULTIPLIER = 2;
const MAX_ERR_MSG_LEN = 200;
const DIR_MODE_OWNER_ONLY = 0o700;
const FILE_MODE_OWNER_RW = 0o600;
const TENTHS_PER_UNIT = 10;
const HUNDREDTHS_PER_UNIT = 100;
const PERCENT_TENTHS_SCALE = 1000;
const MAX_MT_TEMP_TENTHS = 1500;
const MAX_MILLI_TEMP = 150_000;
const MAX_DIRECT_TEMP = 150;
const HPE_TEMP_LOCALE_SYSTEM = 3;
const HPE_TEMP_LOCALE_CPU = 6;
const HPE_TEMP_LOCALE_AMBIENT = 11;
const HPE_TEMP_COND_OTHER = 1;

function hpeSensorSuffix(oid: string): string {
  const parts = oid.split('.');
  return parts.length >= 2 ? `${parts[parts.length - 2]}.${parts[parts.length - 1]}` : oid;
}

function isHpeIloSysDescr(sysDescr: string): boolean {
  return /integrated lights-out|\bilo\b/i.test(sysDescr);
}

const ARUBA_1960_SYSDESCR_RE = /aruba\b.*\b1960|jl80[5-9]a/i;
const ARUBA_1960_PHYS_PORT_RE = /^1\/\d+$/;

function isAruba1960SysDescr(sysDescr: string): boolean {
  return ARUBA_1960_SYSDESCR_RE.test(sysDescr);
}

/**
 * Extracts a representative temperature (in Celsius) from HPE CPQHLTH-MIB
 * temperature sensor tables, prioritizing CPU sensors over hot ioBoard diodes.
 */
export function parseHpeIloTempC(
  localeRows: readonly KvRow[],
  celsiusRows: readonly KvRow[],
  condRows: readonly KvRow[]
): number | null {
  const localeMap = new Map<string, number>();
  for (const [oid, val] of localeRows) {
    const parsed = parseIntVal(val);
    if (parsed !== null) localeMap.set(hpeSensorSuffix(oid), parsed);
  }
  const condMap = new Map<string, number>();
  for (const [oid, val] of condRows) {
    const parsed = parseIntVal(val);
    if (parsed !== null) condMap.set(hpeSensorSuffix(oid), parsed);
  }

  const cpuTemps: number[] = [];
  const sysAmbientTemps: number[] = [];
  const otherTemps: number[] = [];
  for (const [oid, val] of celsiusRows) {
    const temp = parseIntVal(val);
    if (temp === null || temp <= 0 || temp >= MAX_DIRECT_TEMP) continue;
    const key = hpeSensorSuffix(oid);
    if (condMap.get(key) === HPE_TEMP_COND_OTHER) continue;
    const locale = localeMap.get(key);
    if (locale === HPE_TEMP_LOCALE_CPU) cpuTemps.push(temp);
    else if (locale === HPE_TEMP_LOCALE_SYSTEM || locale === HPE_TEMP_LOCALE_AMBIENT) {
      sysAmbientTemps.push(temp);
    } else {
      otherTemps.push(temp);
    }
  }

  if (cpuTemps.length > 0) return Math.max(...cpuTemps);
  if (sysAmbientTemps.length > 0) return Math.max(...sysAmbientTemps);
  return otherTemps.length > 0 ? Math.max(...otherTemps) : null;
}
const MAX_HDD_TEMP = 100;
const ARP_TYPE_INVALID = 2;
const IF_OPER_STATUS_NOT_PRESENT = 6;
const IF_TYPE_IEEE8023AD_LAG = 161;
const PHYSICAL_IF_TYPES = new Set([
  IF_TYPE_ETHERNET,
  IF_TYPE_ISO_CSMACD,
  IF_TYPE_IEEE80211,
  IF_TYPE_IEEE8023AD_LAG
]);
const ENT_CLASS_CHASSIS = 3;

function collectRouterOwnMacs(macRows: ReadonlyArray<readonly [string, string]>): string[] {
  const macs = new Set<string>();
  for (const [, raw] of macRows) {
    const m = normalizeMac(raw);
    if (m && isEligiblePhysicalMac(m)) macs.add(m);
  }
  return [...macs].sort();
}

function filterPhysicalMacs(
  macRows: ReadonlyArray<readonly [string, string]>,
  ifTypeRows: ReadonlyArray<readonly [string, string]>
): string[] {
  const ifTypes = new Map<string, number | null>();
  for (const [k, raw] of ifTypeRows) {
    ifTypes.set(k.slice(OID_IF_TYPE.length + 1), parseIntVal(raw));
  }
  const macs = new Set<string>();
  for (const [k, raw] of macRows) {
    const idx = k.slice(OID_IF_PHYS_ADDR.length + 1);
    const ifType = ifTypes.get(idx);
    if (ifType !== undefined && ifType !== null && !PHYSICAL_IF_TYPES.has(ifType)) continue;
    const m = normalizeMac(raw);
    if (m && isEligiblePhysicalMac(m)) macs.add(m);
  }
  return [...macs].sort();
}
const ARP_SUFFIX_PARTS = 5;
const FDB_STATUS_INVALID = 2;
const FDB_STATUS_SELF = 4;
const FDB_STATUS_LEARNED = 3;
const MIN_QBRIDGE_PARTS = 7;
const MAC_OCTET_COUNT = 6;
const HEX_RADIX = 16;
const HEX_BYTE_WIDTH = 2;

class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  public constructor(limit: number) {
    this.available = Math.max(1, limit);
  }

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.available > 0) {
      this.available -= 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.available += 1;
    }
  }
}

function collectSensorTemps(
  mtValues: readonly (number | null)[],
  lmTempRows: readonly KvRow[],
  extTemp: number | null,
  qnapValues: readonly (number | null)[]
): number[] {
  const temps: number[] = [];
  for (const rawT of mtValues) {
    if (rawT !== null && rawT > 0 && rawT < MAX_MT_TEMP_TENTHS) {
      temps.push(Math.round(rawT) / TENTHS_PER_UNIT);
    }
  }
  for (const [, v] of lmTempRows) {
    const n = parseIntVal(v);
    if (n !== null && n > 0 && n < MAX_MILLI_TEMP) {
      temps.push(Math.round(n / HUNDREDTHS_PER_UNIT) / TENTHS_PER_UNIT);
    }
  }
  if (extTemp !== null && extTemp > 0 && extTemp < MAX_MILLI_TEMP) {
    temps.push(Math.round(extTemp / HUNDREDTHS_PER_UNIT) / TENTHS_PER_UNIT);
  }
  for (const rawT of qnapValues) {
    if (rawT !== null && rawT > 0 && rawT < MAX_DIRECT_TEMP) temps.push(rawT);
  }
  return temps.filter((t) => t > 0);
}

function collectSensorFans(
  scalars: readonly (number | null)[],
  rowSets: readonly (readonly KvRow[])[]
): number[] {
  const fans: number[] = [];
  for (const val of scalars) {
    if (val !== null && val > 0) fans.push(val);
  }
  for (const rows of rowSets) {
    for (const [, v] of rows) {
      const n = parseIntVal(v);
      if (n !== null && n > 0) fans.push(n);
    }
  }
  return fans;
}

function parseQnapHddInfo(
  qHdDescr: readonly KvRow[],
  qHdTemp: readonly KvRow[],
  qHdModel: readonly KvRow[],
  qHdSmart: readonly KvRow[]
): { hddTempC: number | null; hdd: SnmpSensorResult['hdd'] } {
  const descrM = rowsToMap(qHdDescr, unquote);
  const tempM = rowsToMap(qHdTemp, parseIntVal);
  const modelM = rowsToMap(qHdModel, unquote);
  const smartM = rowsToMap(qHdSmart, unquote);
  const diskIds = sortNumericIds(new Set([...descrM.keys(), ...tempM.keys(), ...smartM.keys()]));

  const hddTemps: number[] = [];
  const disks: HddDisk[] = diskIds.map((idx) => {
    const rawDt = tempM.get(idx) ?? null;
    const dt = rawDt !== null && rawDt > 0 && rawDt < MAX_HDD_TEMP ? rawDt : null;
    if (dt !== null) hddTemps.push(dt);
    const smLow = (smartM.get(idx) ?? '').trim().toLowerCase();
    const smOk = smLow === 'good' || smLow === 'ok' || smLow === 'functional' || smLow === '';
    return {
      id: descrM.get(idx) || `HDD${idx}`,
      model: modelM.get(idx) || undefined,
      status: smOk ? 'ok' : 'error',
      temp_c: dt ?? undefined,
      smart_status: smLow === 'good' ? 'ok' : smLow || undefined
    };
  });

  const hddTempC = hddTemps.length > 0 ? Math.max(...hddTemps) : null;
  const hdd = disks.length
    ? {
        status: disks.every((d) => d.status === 'ok') ? 'ok' : 'error',
        temp_c: hddTempC,
        disks
      }
    : null;
  return { hddTempC, hdd };
}

function parseAvgCpuPct(cpuRows: readonly KvRow[]): number | null {
  const vals = cpuRows.map(([, r]) => parseIntVal(r)).filter((v): v is number => v !== null);
  if (vals.length === 0) return null;
  const sum = vals.reduce((a, b) => a + b, 0);
  return Math.round((sum / vals.length) * TENTHS_PER_UNIT) / TENTHS_PER_UNIT;
}

export class SnmpClient {
  private readonly s: Settings;
  private v3Dir: string | null = null;
  private v2Dir: string | null = null;
  private readonly printerConfDirs = new Map<string, string>();
  private readonly printerVersionCache = new Map<string, '2c' | '1'>();
  private readonly printerLangCache = new Map<string, { langs: string[]; expiresAt: number }>();
  private readonly activeProcs = new Set<ChildProcess>();
  private readonly activeExitPromises = new Set<Promise<void>>();
  private closing = false;
  private readonly registeredSecrets = new Set<string>();
  private readonly pollSem: Semaphore;
  private readonly discSem: Semaphore;
  private readonly sensorNoneHosts = new Set<string>();
  private readonly hostVersionCache = new Map<string, '3' | '2c'>();

  public constructor(settings: Settings) {
    this.s = settings;
    this.pollSem = new Semaphore(settings.snmpPollConcurrency);
    this.discSem = new Semaphore(settings.snmpDiscoveryConcurrency);
    for (const sec of [
      settings.routerSnmpAuthPass,
      settings.routerSnmpPrivPass,
      settings.switchSnmpCommunity,
      settings.printerSnmpCommunity
    ]) {
      if (sec) this.registeredSecrets.add(sec);
    }
    for (const cred of [
      ...settings.printerTargets.map((t) => t.credential),
      ...settings.snmpCredentialOverrides.values()
    ]) {
      if (cred.version === '3') {
        this.registeredSecrets.add(cred.authPass);
        this.registeredSecrets.add(cred.privPass);
      } else {
        this.registeredSecrets.add(cred.community);
      }
    }
  }

  private createTempConfDir(prefix: string, lines: readonly string[]): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
      chmodSync(dir, DIR_MODE_OWNER_ONLY);
      writeFileSync(join(dir, 'snmp.conf'), [...lines, ''].join('\n'), {
        mode: FILE_MODE_OWNER_RW,
        encoding: 'utf8'
      });
      return dir;
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  private getOrCreatePrinterConfDir(cred: PrinterSnmpCredential): string {
    const keyPayload =
      cred.version === '3'
        ? ['3', cred.user, cred.authProto, cred.authPass, cred.privProto, cred.privPass]
        : [cred.version, cred.community];
    const cacheKey = createHash('sha256').update(JSON.stringify(keyPayload)).digest('hex');
    const existing = this.printerConfDirs.get(cacheKey);
    if (existing) return existing;
    const lines =
      cred.version === '3'
        ? [
            'defVersion 3',
            'defSecurityLevel authPriv',
            `defSecurityName ${cred.user}`,
            `defAuthType ${cred.authProto}`,
            `defAuthPassphrase ${cred.authPass}`,
            `defPrivType ${cred.privProto}`,
            `defPrivPassphrase ${cred.privPass}`
          ]
        : [`defVersion ${cred.version}`, `defCommunity ${cred.community}`];
    const dir = this.createTempConfDir('snmpprn_', lines);
    this.printerConfDirs.set(cacheKey, dir);
    return dir;
  }

  public evictPrinterVersionCache(ip: string): void {
    this.printerVersionCache.delete(ip);
    this.printerLangCache.delete(ip);
  }

  private redactSecrets(raw: string): string {
    let out = raw;
    const secrets = [...this.registeredSecrets].sort((a, b) => b.length - a.length);
    for (const s of secrets) {
      if (s.length > 0) out = out.replaceAll(s, '[REDACTED]');
    }
    for (const d of [this.v3Dir, this.v2Dir, ...this.printerConfDirs.values()]) {
      if (d) out = out.replaceAll(d, '[CONFDIR]');
    }
    return out;
  }

  public setup(): void {
    const hasV3 = Boolean(
      this.s.routerSnmpUser && this.s.routerSnmpAuthPass && this.s.routerSnmpPrivPass
    );
    const hasV2 = Boolean(this.s.switchSnmpCommunity);
    if (hasV3) {
      for (const [k, v] of [
        ['ROUTER_SNMP_USER', this.s.routerSnmpUser],
        ['ROUTER_SNMP_AUTH_PROTO', this.s.routerSnmpAuthProto],
        ['ROUTER_SNMP_AUTH_PASS', this.s.routerSnmpAuthPass],
        ['ROUTER_SNMP_PRIV_PROTO', this.s.routerSnmpPrivProto],
        ['ROUTER_SNMP_PRIV_PASS', this.s.routerSnmpPrivPass]
      ] as const) {
        if (/[\r\n]/.test(v)) throw new Error(`Invalid newline in SNMP config: ${k}`);
      }
      this.v3Dir = this.createTempConfDir('snmpv3_', [
        'defVersion 3',
        'defSecurityLevel authPriv',
        `defSecurityName ${this.s.routerSnmpUser}`,
        `defAuthType ${this.s.routerSnmpAuthProto}`,
        `defAuthPassphrase ${this.s.routerSnmpAuthPass}`,
        `defPrivType ${this.s.routerSnmpPrivProto}`,
        `defPrivPassphrase ${this.s.routerSnmpPrivPass}`
      ]);
    }
    if (hasV2) {
      if (/[\r\n]/.test(this.s.switchSnmpCommunity)) {
        throw new Error('Invalid newline in SNMP config: SWITCH_SNMP_COMMUNITY');
      }
      this.v2Dir = this.createTempConfDir('snmpv2_', [
        'defVersion 2c',
        `defCommunity ${this.s.switchSnmpCommunity}`
      ]);
    }
  }

  public async cleanup(): Promise<void> {
    this.closing = true;
    for (const proc of this.activeProcs) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already exited
      }
    }
    await Promise.allSettled(this.activeExitPromises);
    for (const dir of [this.v3Dir, this.v2Dir, ...this.printerConfDirs.values()]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
    this.v3Dir = null;
    this.v2Dir = null;
    this.printerConfDirs.clear();
  }

  private resolveHostConf(
    host: string,
    preferredVersion: '3' | '2c'
  ): { version: '3' | '2c'; confDir: string } | null {
    const cred = snmpCredentialFor(this.s, host);
    if (cred && cred.version !== '1') {
      return { version: cred.version, confDir: this.getOrCreatePrinterConfDir(cred) };
    }
    const confDir = preferredVersion === '3' ? this.v3Dir : this.v2Dir;
    return confDir ? { version: preferredVersion, confDir } : null;
  }

  private targetSpec(host: string, portOverride?: number): string {
    const trimmed = host.trim();
    if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) {
      throw new Error('Invalid SNMP target host');
    }
    const bare = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
    const cred = portOverride === undefined ? snmpCredentialFor(this.s, bare) : undefined;
    const credPort = cred && cred.port !== DEFAULT_SNMP_PORT ? cred.port : undefined;
    const port = portOverride ?? credPort ?? snmpPortFor(this.s, bare);
    if (isIP(bare) === IPV6_FAMILY) {
      return port === DEFAULT_SNMP_PORT ? `udp6:[${bare}]` : `udp6:[${bare}]:${String(port)}`;
    }
    if (port === DEFAULT_SNMP_PORT) return bare;
    return `${bare}:${String(port)}`;
  }

  private async runCmd(
    bin: 'snmpget' | 'snmpwalk' | 'snmpbulkwalk',
    args: readonly string[],
    confDir: string,
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore
  ): Promise<string> {
    const t = timeoutSec ?? this.s.snmpTimeout;
    const r = retries ?? this.s.snmpRetries;
    const outerMs =
      (timeoutSec !== undefined || retries !== undefined
        ? Math.max(t + TIMEOUT_PAD_SEC, t * (r + 1) + TIMEOUT_PAD_SEC)
        : Math.max(MIN_OUTER_TIMEOUT_SEC, t * (r + 1) * TIMEOUT_MULTIPLIER)) * MS_PER_SECOND;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      MIBS: '',
      SNMPCONFPATH: confDir
    };
    const activeSem = sem ?? this.pollSem;
    return activeSem.run(() => {
      if (this.closing) {
        return Promise.reject(new Error('SnmpClient is closing'));
      }
      return new Promise<string>((resolve, reject) => {
        const proc = execFile(
          bin,
          [...args],
          {
            env,
            timeout: outerMs,
            killSignal: 'SIGKILL',
            maxBuffer: MAX_SNMP_STDOUT_BYTES,
            encoding: 'utf8'
          },
          (err, stdout, stderr) => {
            if (err) {
              const rawMsg = (stderr || err.message || 'SNMP command failed')
                .replaceAll(/\s+/g, ' ')
                .trim();
              const msg = this.redactSecrets(rawMsg).slice(0, MAX_ERR_MSG_LEN);
              const timedOut =
                Boolean((err as { killed?: boolean }).killed) ||
                /timeout|no response/i.test(rawMsg);
              const outErr = new Error(`SNMP error: ${msg}`);
              if (timedOut) (outErr as { code?: string }).code = 'SNMP_TIMEOUT';
              reject(outErr);
              return;
            }
            resolve(stdout);
          }
        );
        this.activeProcs.add(proc);
        const exitPromise = new Promise<void>((resolveExit) => {
          const done = (): void => {
            this.activeProcs.delete(proc);
            this.activeExitPromises.delete(exitPromise);
            resolveExit();
          };
          proc.once('close', done);
          proc.once('error', done);
        });
        this.activeExitPromises.add(exitPromise);
      });
    });
  }

  private buildSnmpGetArgs(
    version: '3' | '2c' | '1',
    host: string,
    oids: readonly string[],
    extra: readonly string[],
    timeoutSec?: number,
    retries?: number,
    portOverride?: number
  ): string[] {
    const t = timeoutSec ?? this.s.snmpTimeout;
    const r = retries ?? this.s.snmpRetries;
    return [
      '-v',
      version,
      '-t',
      String(t),
      '-r',
      String(r),
      '-On',
      '-Oq',
      ...extra,
      this.targetSpec(host, portOverride),
      ...oids
    ];
  }

  private async getOne(
    version: '3' | '2c' | '1',
    confDir: string,
    host: string,
    oid: string,
    extra: readonly string[] = [],
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore,
    portOverride?: number
  ): Promise<string> {
    assertAllowedOid(oid);
    const args = this.buildSnmpGetArgs(
      version,
      host,
      [oid],
      extra,
      timeoutSec,
      retries,
      portOverride
    );
    const out = await this.runCmd('snmpget', args, confDir, timeoutSec, retries, sem);
    return splitKv(unfoldSnmpLines(out))[0]?.[1] ?? '';
  }

  private async getMulti(
    version: '3' | '2c' | '1',
    confDir: string,
    host: string,
    oids: readonly string[],
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore,
    extra: readonly string[] = [],
    portOverride?: number
  ): Promise<Map<string, string>> {
    for (const oid of oids) assertAllowedOid(oid);
    const args = this.buildSnmpGetArgs(
      version,
      host,
      oids,
      extra,
      timeoutSec,
      retries,
      portOverride
    );
    const out = await this.runCmd('snmpget', args, confDir, timeoutSec, retries, sem);
    const map = new Map<string, string>();
    for (const [k, v] of splitKv(unfoldSnmpLines(out))) map.set(k, v);
    return map;
  }

  private async walk(
    version: '3' | '2c' | '1',
    confDir: string,
    host: string,
    oid: string,
    useBulk = true,
    extra: readonly string[] = [],
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore,
    portOverride?: number
  ): Promise<KvRow[]> {
    assertAllowedOid(oid);
    const t = timeoutSec ?? this.s.snmpTimeout;
    const r = retries ?? this.s.snmpRetries;
    const base = ['-v', version, '-t', String(t), '-r', String(r), '-On', '-Oq', ...extra];
    if (useBulk && version !== '1') {
      try {
        const out = await this.runCmd(
          'snmpbulkwalk',
          [
            `-Cr${String(this.s.snmpBulkMaxRep)}`,
            ...base,
            this.targetSpec(host, portOverride),
            oid
          ],
          confDir,
          timeoutSec,
          retries,
          sem
        );
        return splitKv(unfoldSnmpLines(out));
      } catch (err) {
        if (version !== '2c') throw err;
      }
    }
    const out = await this.runCmd(
      'snmpwalk',
      [...base, this.targetSpec(host, portOverride), oid],
      confDir,
      timeoutSec,
      retries,
      sem
    );
    return splitKv(unfoldSnmpLines(out));
  }

  private async safeGetInt(
    version: '3' | '2c',
    confDir: string,
    host: string,
    oid: string
  ): Promise<number | null> {
    try {
      return parseIntVal(await this.getOne(version, confDir, host, oid));
    } catch {
      return null;
    }
  }

  private async safeWalkRows(
    version: '3' | '2c',
    confDir: string,
    host: string,
    oid: string,
    extra: readonly string[] = []
  ): Promise<KvRow[]> {
    try {
      return await this.walk(version, confDir, host, oid, false, extra);
    } catch {
      return [];
    }
  }

  public async probeSensors(
    version: '3' | '2c',
    confDir: string,
    host: string,
    sysDescr = ''
  ): Promise<SnmpSensorResult> {
    if (this.sensorNoneHosts.has(host)) {
      return { temp_c: null, fan_rpm: null, hdd_temp_c: null, hdd: null };
    }
    const isIlo = isHpeIloSysDescr(sysDescr);
    const [
      mtCpu,
      mtBoard,
      mtGaugeTemp,
      mtFan,
      lmTempRows,
      lmFanRows,
      extTemp,
      extFan,
      qCpu,
      qSys,
      qFanRows,
      qHdDescr,
      qHdTemp,
      qHdModel,
      qHdSmart,
      hpeLocaleRows,
      hpeCelsiusRows,
      hpeCondRows
    ] = await Promise.all([
      this.safeGetInt(version, confDir, host, OID_MT_CPU_TEMP),
      this.safeGetInt(version, confDir, host, OID_MT_BOARD_TEMP),
      this.safeGetInt(version, confDir, host, OID_MT_GAUGE_TEMP_VAL),
      this.safeGetInt(version, confDir, host, OID_MT_FAN_RPM),
      this.safeWalkRows(version, confDir, host, OID_LM_TEMP_VAL),
      this.safeWalkRows(version, confDir, host, OID_LM_FAN_VAL),
      this.safeGetInt(version, confDir, host, OID_EXT_HW_TEMP),
      this.safeGetInt(version, confDir, host, OID_EXT_HW_FAN),
      this.safeGetInt(version, confDir, host, OID_QNAP_CPU_TEMP),
      this.safeGetInt(version, confDir, host, OID_QNAP_SYS_TEMP),
      this.safeWalkRows(version, confDir, host, OID_QNAP_FAN_RPM),
      this.safeWalkRows(version, confDir, host, OID_QNAP_HD_DESCR),
      this.safeWalkRows(version, confDir, host, OID_QNAP_HD_TEMP),
      this.safeWalkRows(version, confDir, host, OID_QNAP_HD_MODEL),
      this.safeWalkRows(version, confDir, host, OID_QNAP_HD_SMART),
      isIlo ? this.safeWalkRows(version, confDir, host, OID_HPE_TEMP_LOCALE) : Promise.resolve([]),
      isIlo ? this.safeWalkRows(version, confDir, host, OID_HPE_TEMP_CELSIUS) : Promise.resolve([]),
      isIlo ? this.safeWalkRows(version, confDir, host, OID_HPE_TEMP_COND) : Promise.resolve([])
    ]);

    const hpeTemp = isIlo ? parseHpeIloTempC(hpeLocaleRows, hpeCelsiusRows, hpeCondRows) : null;
    const temps = collectSensorTemps([mtCpu, mtBoard], lmTempRows, extTemp, [
      qCpu,
      qSys,
      mtGaugeTemp,
      hpeTemp
    ]);
    const fans = collectSensorFans([mtFan, extFan], [lmFanRows, qFanRows]);
    const { hddTempC, hdd } = parseQnapHddInfo(qHdDescr, qHdTemp, qHdModel, qHdSmart);
    const result: SnmpSensorResult = {
      temp_c: temps.length > 0 ? Math.max(...temps) : null,
      fan_rpm: fans.length > 0 ? Math.max(...fans) : null,
      hdd_temp_c: hddTempC,
      hdd
    };
    if (result.temp_c === null && result.fan_rpm === null && result.hdd === null) {
      this.sensorNoneHosts.add(host);
    }
    return result;
  }

  public async probeQnapVolumes(
    confDir: string,
    host: string,
    version: '3' | '2c' = '3'
  ): Promise<StorageVolume[]> {
    const [descrR, fsR, totalR, freeR, statusR] = await Promise.all([
      this.safeWalkRows(version, confDir, host, OID_QNAP_VOL_DESCR),
      this.safeWalkRows(version, confDir, host, OID_QNAP_VOL_FS),
      this.safeWalkRows(version, confDir, host, OID_QNAP_VOL_TOTAL_KB),
      this.safeWalkRows(version, confDir, host, OID_QNAP_VOL_FREE_KB),
      this.safeWalkRows(version, confDir, host, OID_QNAP_VOL_STATUS)
    ]);
    const descrM = rowsToMap(descrR, unquote);
    const fsM = rowsToMap(fsR, unquote);
    const totalM = rowsToMap(totalR, parseSizeKb);
    const freeM = rowsToMap(freeR, parseSizeKb);
    const statusM = rowsToMap(statusR, unquote);

    const out: StorageVolume[] = [];
    for (const idx of sortNumericIds([...descrM.keys()].filter((k) => totalM.has(k)))) {
      const totKb = totalM.get(idx) ?? null;
      const freeKbRaw = freeM.get(idx) ?? null;
      if (totKb === null || totKb <= 0 || freeKbRaw === null || freeKbRaw < 0) continue;
      const freeKb = Math.min(totKb, freeKbRaw);
      let rawName = (descrM.get(idx) ?? '').trim();
      if (rawName.startsWith('[') && rawName.endsWith(']')) rawName = rawName.slice(1, -1).trim();
      out.push({
        name: rawName || `Volume ${idx}`,
        total_gb: Math.round((totKb / KB_PER_GIB) * HUNDREDTHS_PER_UNIT) / HUNDREDTHS_PER_UNIT,
        free_gb: Math.round((freeKb / KB_PER_GIB) * HUNDREDTHS_PER_UNIT) / HUNDREDTHS_PER_UNIT,
        used_pct: Math.round(((totKb - freeKb) / totKb) * PERCENT_TENTHS_SCALE) / TENTHS_PER_UNIT,
        fs: fsM.get(idx) || undefined,
        status: statusM.get(idx) || undefined
      });
    }
    return out;
  }

  private buildProbeCandidates(host: string): Array<readonly ['3' | '2c', string]> {
    const override = snmpCredentialFor(this.s, host);
    if (override && override.version !== '1') {
      return [[override.version, this.getOrCreatePrinterConfDir(override)]];
    }
    const cached = this.hostVersionCache.get(host);
    const candidates: Array<readonly ['3' | '2c', string]> = [];
    if (cached === '3' && this.v3Dir) candidates.push(['3', this.v3Dir]);
    else if (cached === '2c' && this.v2Dir) candidates.push(['2c', this.v2Dir]);
    if (this.v3Dir && !candidates.some(([v]) => v === '3')) candidates.push(['3', this.v3Dir]);
    if (this.v2Dir && !candidates.some(([v]) => v === '2c')) candidates.push(['2c', this.v2Dir]);
    return candidates;
  }

  public async probeDevice(host: string): Promise<SnmpProbedDevice | null> {
    const probeOids = [OID_SYS_NAME, OID_SYS_DESCR, OID_IP_FORWARDING, OID_BRIDGE_NUM_PORTS];
    const candidates = this.buildProbeCandidates(host);
    if (!candidates.length) return null;

    const tryVer = async (
      ver: '3' | '2c',
      cdir: string
    ): Promise<{ ver: '3' | '2c'; cdir: string; kv: Map<string, string> } | null> => {
      try {
        const kv = await this.getMulti(
          ver,
          cdir,
          host,
          probeOids,
          this.s.snmpDiscoveryTimeout,
          this.s.snmpDiscoveryRetries,
          this.discSem
        );
        return kv.size > 0 ? { ver, cdir, kv } : null;
      } catch {
        return null;
      }
    };

    const cached = this.hostVersionCache.get(host);
    let hit: { ver: '3' | '2c'; cdir: string; kv: Map<string, string> } | null = null;
    if (cached && candidates.length > 1) {
      const first = candidates[0];
      if (first) hit = await tryVer(first[0], first[1]);
      if (!hit)
        hit =
          (await Promise.all(candidates.slice(1).map(([v, d]) => tryVer(v, d)))).find(
            (r) => r !== null
          ) ?? null;
    } else {
      const hits = (await Promise.all(candidates.map(([v, d]) => tryVer(v, d)))).filter(
        (r): r is NonNullable<typeof r> => r !== null
      );
      hits.sort((a, b) => (a.ver === '3' ? 0 : 1) - (b.ver === '3' ? 0 : 1));
      hit = hits[0] ?? null;
    }

    if (!hit) return null;
    this.hostVersionCache.set(host, hit.ver);
    const sysName = unquote(hit.kv.get(OID_SYS_NAME) ?? '');
    const sysDescr = unquote(hit.kv.get(OID_SYS_DESCR) ?? '');
    const ipFwd = parseIntVal(hit.kv.get(OID_IP_FORWARDING));
    const bridgePorts = parseIntVal(hit.kv.get(OID_BRIDGE_NUM_PORTS));

    let hasDefaultRoute = false;
    let defaultRouteKnown = ipFwd !== 1;
    if (ipFwd === 1) {
      try {
        const rrows = await this.walk(
          hit.ver,
          hit.cdir,
          host,
          OID_CIDR_ROUTE_IFINDEX,
          false,
          [],
          this.s.snmpTimeout,
          this.s.snmpRetries,
          this.discSem
        );
        hasDefaultRoute = rrows.some(([k]) =>
          k.slice(OID_CIDR_ROUTE_IFINDEX.length + 1).startsWith('0.0.0.0.0.0.0.0.')
        );
        defaultRouteKnown = true;
      } catch {
        hasDefaultRoute = false;
        defaultRouteKnown = false;
      }
    }
    const caps = classifyDeviceCapabilities(sysName, sysDescr, ipFwd, bridgePorts, hasDefaultRoute);
    let engineId: string | null = null;
    let bridgeMac: string | null = null;
    if (caps.role === 'router' || caps.role === 'switch') {
      try {
        const idKv = await this.getMulti(
          hit.ver,
          hit.cdir,
          host,
          [OID_SNMP_ENGINE_ID, OID_BRIDGE_ADDR],
          this.s.snmpDiscoveryTimeout,
          this.s.snmpDiscoveryRetries,
          this.discSem,
          ['-Ox']
        );
        engineId = normalizeEngineId(idKv.get(OID_SNMP_ENGINE_ID));
        const rawBridgeMac = normalizeMac(idKv.get(OID_BRIDGE_ADDR));
        bridgeMac = rawBridgeMac && isEligiblePhysicalMac(rawBridgeMac) ? rawBridgeMac : null;
      } catch {
        engineId = null;
        bridgeMac = null;
      }
    }
    return {
      ip: host,
      version: hit.ver,
      default_route_known: defaultRouteKnown,
      engine_id: engineId,
      bridge_mac: bridgeMac,
      ...caps
    };
  }

  public async collectRouterMetrics(
    host?: string,
    sysDescr = ''
  ): Promise<{
    uptime_sec: number | null;
    sys_name?: string | null;
    cpu_pct: number | null;
    mem_used_pct: number | null;
    temp_c: number | null;
    fan_rpm: number | null;
    interfaces: SnmpInterfaceMetric[];
    queues: SnmpQueueMetric[];
    storage?: StorageVolume[];
    storage_used_pct?: number;
  }> {
    const h = host ?? this.s.routerHost;
    const conf = this.resolveHostConf(h, '3');
    if (!conf) throw new Error('SNMPv3 not configured');
    const { version: v, confDir: d } = conf;
    const [baseMap, cpuRows, stType, stDescr, stUnits, stSize, stUsed] = await Promise.all([
      this.getMulti(v, d, h, [OID_SYS_UPTIME, OID_SYS_NAME], undefined, undefined, undefined, [
        '-Ot'
      ]),
      this.walk(v, d, h, OID_HR_PROCESSOR_LOAD),
      this.walk(v, d, h, OID_HR_STORAGE_TYPE),
      this.walk(v, d, h, OID_HR_STORAGE_DESCR),
      this.walk(v, d, h, OID_HR_STORAGE_ALLOC_UNITS),
      this.walk(v, d, h, OID_HR_STORAGE_SIZE),
      this.walk(v, d, h, OID_HR_STORAGE_USED)
    ]);
    const { memUsedPct, storage, storageUsedPct } = parseHrStorage(
      stType,
      stDescr,
      stUnits,
      stSize,
      stUsed,
      false
    );

    const [names, statuses, speeds, { inM, outM }, qMaps, ifTypeRows, aliasRows] =
      await Promise.all([
        this.walk(v, d, h, OID_IF_NAME),
        this.walk(v, d, h, OID_IF_OPER_STATUS),
        this.walk(v, d, h, OID_IF_HIGH_SPEED),
        this.walkOctetMaps(v, d, h, false),
        this.collectInterfaceQualityMaps(v, d, h, sysDescr),
        this.safeWalkRows(v, d, h, OID_IF_TYPE),
        this.safeWalkRows(v, d, h, OID_IF_ALIAS)
      ]);

    const statusM = rowsToMap(statuses, parseIntVal);
    const speedM = rowsToMap(speeds, parseIntVal);
    const ifTypeM = rowsToMap(ifTypeRows, parseIntVal);
    const aliasM = rowsToMap(aliasRows, (raw) => decodeSnmpText(raw) || null);
    const interfaces: SnmpInterfaceMetric[] = names.map(([k, rawName]) => {
      const idx = oidTail(k);
      const ifName = unquote(rawName);
      const rawAlias = aliasM.get(idx)?.trim() ?? '';
      const alias = rawAlias && rawAlias.toLowerCase() !== ifName.toLowerCase() ? rawAlias : null;
      return {
        if_index: Number.parseInt(idx, 10),
        name: ifName,
        ...(alias ? { alias } : {}),
        if_type: ifTypeM.get(idx) ?? null,
        ...readInterfaceRowFields(idx, statusM, speedM, inM, outM),
        ...buildPortQualityFields(idx, qMaps)
      };
    });
    const sensors = await this.probeSensors(v, d, h);
    let queues: SnmpQueueMetric[] = [];
    if (/mikrotik|routeros/i.test(sysDescr)) {
      try {
        const queueRows = await Promise.all([
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_NAME),
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_BYTES_IN),
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_BYTES_OUT),
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_PACKETS_IN),
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_PACKETS_OUT),
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_QUEUES_IN),
          this.walk(v, d, h, OID_MT_QUEUE_SIMPLE_QUEUES_OUT)
        ]);
        queues = parseSimpleQueues(queueRows.flat());
      } catch {
        queues = [];
      }
    }
    return {
      uptime_sec: parseTimeticksSec(baseMap.get(OID_SYS_UPTIME)),
      sys_name: decodeSnmpText(baseMap.get(OID_SYS_NAME)) || null,
      cpu_pct: parseAvgCpuPct(cpuRows),
      mem_used_pct: memUsedPct,
      temp_c: sensors.temp_c,
      fan_rpm: sensors.fan_rpm,
      interfaces,
      queues,
      ...(storage.length && storageUsedPct !== null
        ? { storage, storage_used_pct: storageUsedPct }
        : {})
    };
  }

  public async collectRouterTopo(host?: string): Promise<{
    router_macs: string[];
    arp: Array<{ if_index: number; ip: string; mac: string }>;
    default_wan_if_indices: number[];
    serial_number?: string | null;
    fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
  }> {
    const h = host ?? this.s.routerHost;
    const conf = this.resolveHostConf(h, '3');
    if (!conf) throw new Error('SNMPv3 not configured');
    const { version: v, confDir: d } = conf;
    const [macRows, arpMacRows, arpTypeRows, routeRows, mtSerial] = await Promise.all([
      this.walk(v, d, h, OID_IF_PHYS_ADDR, true, ['-Ox']),
      this.walk(v, d, h, OID_ARP_PHYS_ADDR, true, ['-Ox']),
      this.walk(v, d, h, OID_ARP_TYPE),
      this.walk(v, d, h, OID_CIDR_ROUTE_IFINDEX),
      this.safeGetOne(v, d, h, OID_MT_SERIAL_NUMBER)
    ]);

    const routerMacs = collectRouterOwnMacs(macRows);
    const serialNumber =
      sanitizeSerialNumber(mtSerial ? unquote(mtSerial) : null) ??
      (await this.probeChassisSerial(v, d, h));
    const arpTypes = new Map<string, number | null>();
    for (const [k, raw] of arpTypeRows)
      arpTypes.set(k.slice(OID_ARP_TYPE.length + 1), parseIntVal(raw));
    const arp: Array<{ if_index: number; ip: string; mac: string }> = [];
    for (const [k, raw] of arpMacRows) {
      const suffix = k.slice(OID_ARP_PHYS_ADDR.length + 1);
      if (arpTypes.get(suffix) === ARP_TYPE_INVALID) continue;
      const parts = suffix.split('.');
      if (parts.length !== ARP_SUFFIX_PARTS || !parts[0]) continue;
      const mac = normalizeMac(raw);
      if (mac)
        arp.push({ if_index: Number.parseInt(parts[0], 10), ip: parts.slice(1).join('.'), mac });
    }
    const defaultWanIf = new Set<number>();
    for (const [k, raw] of routeRows) {
      if (k.slice(OID_CIDR_ROUTE_IFINDEX.length + 1).startsWith('0.0.0.0.0.0.0.0.')) {
        const idx = parseIntVal(raw);
        if (idx !== null && idx > 0) defaultWanIf.add(idx);
      }
    }
    let fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
    try {
      fdb = await this.collectFdbRows(v, d, h, true);
    } catch {
      fdb = [];
    }
    return {
      router_macs: routerMacs,
      arp,
      default_wan_if_indices: [...defaultWanIf].sort((a, b) => a - b),
      ...(serialNumber ? { serial_number: serialNumber } : {}),
      fdb
    };
  }

  private async safeGetOne(
    version: '3' | '2c',
    dir: string,
    host: string,
    oid: string
  ): Promise<string | null> {
    try {
      return await this.getOne(version, dir, host, oid);
    } catch {
      return null;
    }
  }

  private async probeChassisSerial(
    version: '3' | '2c',
    dir: string,
    host: string
  ): Promise<string | null> {
    const [clsRows, serRows] = await Promise.all([
      this.safeWalkRows(version, dir, host, OID_ENT_PHYSICAL_CLASS),
      this.safeWalkRows(version, dir, host, OID_ENT_PHYSICAL_SERIAL)
    ]);
    const serialByIdx = new Map<string, string>();
    for (const [k, raw] of serRows) {
      const idx = k.slice(OID_ENT_PHYSICAL_SERIAL.length + 1);
      const val = sanitizeSerialNumber(unquote(raw));
      if (val) serialByIdx.set(idx, val);
    }
    for (const [k, raw] of clsRows) {
      if (parseIntVal(raw) !== ENT_CLASS_CHASSIS) continue;
      const idx = k.slice(OID_ENT_PHYSICAL_CLASS.length + 1);
      const found = serialByIdx.get(idx);
      if (found) return found;
    }
    return null;
  }

  private resolveSwitchSession(
    host: string | undefined,
    version: '3' | '2c'
  ): { h: string; v: '3' | '2c'; d: string; bulk: boolean } {
    const h = host ?? this.s.switchHost;
    const conf = this.resolveHostConf(h, version);
    if (!conf) throw new Error(`SNMPv${version} not configured`);
    const { version: v, confDir: d } = conf;
    return { h, v, d, bulk: v === '2c' ? this.s.switchUseGetbulk : true };
  }

  private async walkOctetMaps(
    version: '3' | '2c',
    confDir: string,
    host: string,
    bulk: boolean
  ): Promise<{ inM: Map<string, number | null>; outM: Map<string, number | null> }> {
    const [inInit, outInit] = await Promise.all([
      this.walk(version, confDir, host, OID_IF_HC_IN_OCTETS, bulk),
      this.walk(version, confDir, host, OID_IF_HC_OUT_OCTETS, bulk)
    ]);
    const [inRows, outRows] =
      inInit.length && outInit.length
        ? [inInit, outInit]
        : await Promise.all([
            this.walk(version, confDir, host, OID_IF_IN_OCTETS_LEGACY, bulk),
            this.walk(version, confDir, host, OID_IF_OUT_OCTETS_LEGACY, bulk)
          ]);
    return {
      inM: rowsToMap(inRows, parseIntVal),
      outM: rowsToMap(outRows, parseIntVal)
    };
  }

  public async collectSwitchMetrics(
    host?: string,
    version: '3' | '2c' = '2c',
    sysDescr = ''
  ): Promise<{
    uptime_sec: number | null;
    sys_name?: string | null;
    temp_c: number | null;
    fan_rpm: number | null;
    ports: SnmpSwitchPortMetric[];
  }> {
    const { h, v, d, bulk } = this.resolveSwitchSession(host, version);
    const isAruba1960 = isAruba1960SysDescr(sysDescr);
    const [baseMap, descrs, names, statuses, speeds, { inM, outM }, qMaps, ifTypeRows] =
      await Promise.all([
        this.getMulti(v, d, h, [OID_SYS_UPTIME, OID_SYS_NAME], undefined, undefined, undefined, [
          '-Ot'
        ]),
        this.walk(v, d, h, OID_IF_DESCR, bulk),
        this.walk(v, d, h, OID_IF_NAME, bulk),
        this.walk(v, d, h, OID_IF_OPER_STATUS, bulk),
        this.walk(v, d, h, OID_IF_HIGH_SPEED, bulk),
        this.walkOctetMaps(v, d, h, bulk),
        this.collectInterfaceQualityMaps(v, d, h, sysDescr),
        isAruba1960 ? this.safeWalkRows(v, d, h, OID_IF_TYPE) : Promise.resolve([])
      ]);
    const nameM = rowsToMap(names, unquote);
    const descrM = rowsToMap(descrs, unquote);
    const statusM = rowsToMap(statuses, parseIntVal);
    const speedM = rowsToMap(speeds, parseIntVal);
    const ifTypeM = rowsToMap(ifTypeRows, parseIntVal);
    const rawIndices = [...new Set(statuses.map(([k]) => Number.parseInt(oidTail(k), 10)))].sort(
      (a, b) => a - b
    );
    const indices = isAruba1960
      ? rawIndices.filter((i) => {
          const idx = String(i);
          const ifName = (nameM.get(idx) ?? '').trim();
          const ifTypeOk = ifTypeM.size === 0 || ifTypeM.get(idx) === IF_TYPE_ETHERNET;
          const operPresent = statusM.get(idx) !== IF_OPER_STATUS_NOT_PRESENT;
          return ARUBA_1960_PHYS_PORT_RE.test(ifName) && ifTypeOk && operPresent;
        })
      : rawIndices;
    const portEntries: SwosPortEntry[] = indices.map((i) => {
      const idx = String(i);
      return {
        ifIndex: i,
        descr: descrM.get(idx) ?? '',
        name: nameM.get(idx) ?? ''
      };
    });
    const sfpFirstOverride = resolveSwosSfpFirst(sysDescr, portEntries);
    const ports: SnmpSwitchPortMetric[] = portEntries.map((entry) => {
      const idx = String(entry.ifIndex);
      const [phys, label, display] = formatSwitchPortName(
        entry.ifIndex,
        entry.descr,
        entry.name,
        sysDescr,
        sfpFirstOverride
      );
      return {
        if_index: entry.ifIndex,
        port: phys,
        label,
        display,
        ...readInterfaceRowFields(idx, statusM, speedM, inM, outM),
        ...buildPortQualityFields(idx, qMaps)
      };
    });
    const sensors = await this.probeSensors(v, d, h);
    return {
      uptime_sec: parseTimeticksSec(baseMap.get(OID_SYS_UPTIME)),
      sys_name: decodeSnmpText(baseMap.get(OID_SYS_NAME)) || null,
      temp_c: sensors.temp_c,
      fan_rpm: sensors.fan_rpm,
      ports
    };
  }

  private async collectInterfaceQualityMaps(
    version: '3' | '2c',
    confDir: string,
    host: string,
    sysDescr: string
  ): Promise<{
    inErrM: Map<string, number | null>;
    outErrM: Map<string, number | null>;
    duplexM: Map<string, LinkDuplexMode>;
    opticalM: Map<string, OpticalDdmMetrics>;
  }> {
    const isMikrotik = /mikrotik|routeros/i.test(sysDescr);
    const [inErrRows, outErrRows, duplexRows, opticalRows] = await Promise.all([
      this.safeWalkRows(version, confDir, host, OID_IF_IN_ERRORS),
      this.safeWalkRows(version, confDir, host, OID_IF_OUT_ERRORS),
      this.safeWalkRows(version, confDir, host, OID_DOT3_STATS_DUPLEX_STATUS),
      isMikrotik
        ? this.safeWalkRows(version, confDir, host, OID_MT_OPTICAL_BASE)
        : Promise.resolve([])
    ]);
    return {
      inErrM: rowsToMap(inErrRows, parseIntVal),
      outErrM: rowsToMap(outErrRows, parseIntVal),
      duplexM: parseDot3DuplexMap(duplexRows),
      opticalM: parseMikrotikOpticalTable(opticalRows)
    };
  }

  private parseBridgeFdb(
    basePorts: readonly KvRow[],
    fdbAddrs: readonly KvRow[],
    fdbPorts: readonly KvRow[],
    fdbStatus: readonly KvRow[]
  ): {
    portToIf: Map<number, number>;
    fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
  } {
    const portToIf = new Map<number, number>();
    for (const [k, raw] of basePorts) {
      const bp = Number.parseInt(oidTail(k), 10);
      const ifi = parseIntVal(raw);
      if (Number.isFinite(bp) && ifi !== null) portToIf.set(bp, ifi);
    }
    const statusM = new Map<string, number | null>();
    for (const [k, raw] of fdbStatus)
      statusM.set(k.slice(OID_FDB_STATUS.length + 1), parseIntVal(raw));
    const portM = new Map<string, number | null>();
    for (const [k, raw] of fdbPorts) portM.set(k.slice(OID_FDB_PORT.length + 1), parseIntVal(raw));

    const fdb: Array<{
      mac: string;
      bridge_port: number;
      if_index: number;
      status: number | null;
    }> = [];
    for (const [k, raw] of fdbAddrs) {
      const suffix = k.slice(OID_FDB_ADDR.length + 1);
      const st = statusM.get(suffix) ?? null;
      if (st === FDB_STATUS_INVALID || st === FDB_STATUS_SELF) continue;
      const bp = portM.get(suffix) ?? null;
      if (bp === null || bp <= 0) continue;
      const mac = normalizeMac(raw);
      if (mac) fdb.push({ mac, bridge_port: bp, if_index: portToIf.get(bp) ?? bp, status: st });
    }
    return { portToIf, fdb };
  }

  private parseQbridgeFdb(
    qRows: readonly KvRow[],
    portToIf: ReadonlyMap<number, number>
  ): Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }> {
    const out: Array<{
      mac: string;
      bridge_port: number;
      if_index: number;
      status: number | null;
    }> = [];
    for (const [k, raw] of qRows) {
      const parts = k.slice(OID_QBRIDGE_FDB_PORT.length + 1).split('.');
      if (parts.length < MIN_QBRIDGE_PARTS) continue;
      const bp = parseIntVal(raw);
      if (bp === null || bp <= 0) continue;
      const mac = parts
        .slice(-MAC_OCTET_COUNT)
        .map((x) =>
          Number.parseInt(x, 10).toString(HEX_RADIX).padStart(HEX_BYTE_WIDTH, '0').toUpperCase()
        )
        .join(':');
      out.push({
        mac,
        bridge_port: bp,
        if_index: portToIf.get(bp) ?? bp,
        status: FDB_STATUS_LEARNED
      });
    }
    return out;
  }

  private async collectFdbRows(
    version: '3' | '2c',
    confDir: string,
    host: string,
    bulk: boolean
  ): Promise<Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>> {
    const [basePorts, fdbAddrs, fdbPorts, fdbStatus] = await Promise.all([
      this.walk(version, confDir, host, OID_BASE_PORT_IFINDEX, bulk),
      this.walk(version, confDir, host, OID_FDB_ADDR, bulk, ['-Ox']),
      this.walk(version, confDir, host, OID_FDB_PORT, bulk),
      this.walk(version, confDir, host, OID_FDB_STATUS, bulk)
    ]);
    const { portToIf, fdb } = this.parseBridgeFdb(basePorts, fdbAddrs, fdbPorts, fdbStatus);
    if (!fdb.length) {
      try {
        fdb.push(
          ...this.parseQbridgeFdb(
            await this.walk(version, confDir, host, OID_QBRIDGE_FDB_PORT, bulk),
            portToIf
          )
        );
      } catch {
        // Optional Q-BRIDGE fallback
      }
    }
    return fdb;
  }

  public async collectSwitchTopo(
    host?: string,
    version: '3' | '2c' = '2c'
  ): Promise<{
    bridge_mac: string | null;
    serial_number?: string | null;
    fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
  }> {
    const { h, v, d, bulk } = this.resolveSwitchSession(host, version);
    let bridgeMac: string | null;
    try {
      bridgeMac = normalizeMac(await this.getOne(v, d, h, OID_BRIDGE_ADDR, ['-Ox']));
    } catch {
      bridgeMac = null;
    }
    const [fdb, serialNumber] = await Promise.all([
      this.collectFdbRows(v, d, h, bulk),
      this.probeChassisSerial(v, d, h)
    ]);
    return {
      bridge_mac: bridgeMac,
      ...(serialNumber ? { serial_number: serialNumber } : {}),
      fdb
    };
  }

  public async collectLldpNeighbors(
    host?: string,
    version: '3' | '2c' = '2c'
  ): Promise<LldpNeighbor[]> {
    const h = host ?? this.s.switchHost;
    const conf = this.resolveHostConf(h, version);
    if (!conf) return [];
    const { version: v, confDir: d } = conf;
    const [locDesc, remChassis, remPort, remName] = await Promise.all([
      this.safeWalkRows(v, d, h, OID_LLDP_LOC_PORT_DESC),
      this.safeWalkRows(v, d, h, OID_LLDP_REM_CHASSIS_ID, ['-Ox']),
      this.safeWalkRows(v, d, h, OID_LLDP_REM_PORT_ID),
      this.safeWalkRows(v, d, h, OID_LLDP_REM_SYS_NAME)
    ]);
    return parseLldpRemRows(locDesc, remChassis, remPort, remName);
  }

  public async probeHostSnmpv3(host: string): Promise<Record<string, unknown> | null> {
    const conf = this.resolveHostConf(host, '3');
    if (!conf) return null;
    const { version: v, confDir: d } = conf;
    let sysDescr: string;
    try {
      sysDescr = unquote(
        await this.getOne(
          v,
          d,
          host,
          OID_SYS_DESCR,
          [],
          this.s.snmpDiscoveryTimeout,
          this.s.snmpDiscoveryRetries,
          this.discSem
        )
      );
    } catch {
      return null;
    }
    let sysName: string | null = null;
    try {
      const rawName = unquote(
        await this.getOne(
          v,
          d,
          host,
          OID_SYS_NAME,
          [],
          this.s.snmpDiscoveryTimeout,
          this.s.snmpDiscoveryRetries,
          this.discSem
        )
      ).trim();
      sysName = rawName || null;
    } catch {
      // Optional
    }
    let uptimeSec: number | null = null;
    let cpuPct: number | null = null;
    let memUsedPct: number | null = null;
    let storage: StorageVolume[] = [];
    let storageUsedPct: number | null = null;
    try {
      uptimeSec = parseTimeticksSec(await this.getOne(v, d, host, OID_SYS_UPTIME, ['-Ot']));
    } catch {
      // Optional
    }
    try {
      cpuPct = parseAvgCpuPct(await this.walk(v, d, host, OID_HR_PROCESSOR_LOAD));
    } catch {
      // Optional
    }
    try {
      const [stType, stDescr, stUnits, stSize, stUsed] = await Promise.all([
        this.walk(v, d, host, OID_HR_STORAGE_TYPE),
        this.walk(v, d, host, OID_HR_STORAGE_DESCR),
        this.walk(v, d, host, OID_HR_STORAGE_ALLOC_UNITS),
        this.walk(v, d, host, OID_HR_STORAGE_SIZE),
        this.walk(v, d, host, OID_HR_STORAGE_USED)
      ]);
      const parsed = parseHrStorage(stType, stDescr, stUnits, stSize, stUsed, true);
      memUsedPct = parsed.memUsedPct;
      storage = parsed.storage;
      storageUsedPct = parsed.storageUsedPct;
    } catch {
      // Optional
    }
    const sensors = await this.probeSensors(v, d, host, sysDescr);
    const [ifMacRows, ifTypeRows, hostSerial] = await Promise.all([
      this.safeWalkRows(v, d, host, OID_IF_PHYS_ADDR, ['-Ox']),
      this.safeWalkRows(v, d, host, OID_IF_TYPE),
      this.probeChassisSerial(v, d, host)
    ]);
    const hostMacs = filterPhysicalMacs(ifMacRows, ifTypeRows);
    const sdLow = sysDescr.toLowerCase();
    if (sensors.hdd !== null || sdLow.includes('ts-') || sdLow.includes('qnap')) {
      const qVols = await this.probeQnapVolumes(d, host, v);
      if (qVols.length > 0) {
        storage = qVols;
        storageUsedPct = Math.max(...qVols.map((v) => v.used_pct));
      }
    }
    return {
      sys_descr: sysDescr || null,
      sys_name: sysName,
      uptime_sec: uptimeSec,
      cpu_pct: cpuPct,
      mem_used_pct: memUsedPct,
      temp_c: sensors.temp_c,
      fan_rpm: sensors.fan_rpm,
      ...(hostMacs.length > 0 ? { macs: hostMacs } : {}),
      ...(hostSerial ? { serial_number: hostSerial } : {}),
      ...(sensors.hdd_temp_c !== null ? { hdd_temp_c: sensors.hdd_temp_c } : {}),
      ...(sensors.hdd !== null ? { hdd: sensors.hdd } : {}),
      ...(storage.length && storageUsedPct !== null
        ? { storage, storage_used_pct: storageUsedPct }
        : {})
    };
  }

  private async safePrinterWalk(
    version: '3' | '2c' | '1',
    confDir: string,
    host: string,
    oid: string,
    port: number,
    extra: readonly string[] = []
  ): Promise<KvRow[]> {
    try {
      return await this.walk(
        version,
        confDir,
        host,
        oid,
        false,
        extra,
        this.s.printerTimeout,
        this.s.snmpRetries,
        this.pollSem,
        port
      );
    } catch {
      return [];
    }
  }

  private resolvePrinterConfDir(
    cred: PrinterSnmpCredential,
    ver: '3' | '2c' | '1'
  ): { confDir: string; port: number } {
    const effectiveCred: PrinterSnmpCredential =
      cred.version === '3' ? cred : { ...cred, version: ver as '2c' | '1' };
    return {
      confDir: this.getOrCreatePrinterConfDir(effectiveCred),
      port: effectiveCred.port
    };
  }

  private async tryProbePrinterVersion(
    host: string,
    cred: PrinterSnmpCredential,
    ver: '3' | '2c' | '1',
    allowV1Fallback: boolean
  ): Promise<{ result: { version: '3' | '2c' | '1'; hrDevIdx: string } | null; fatal: boolean }> {
    const { confDir, port } = this.resolvePrinterConfDir(cred, ver);
    try {
      const statusRows = await this.walk(
        ver,
        confDir,
        host,
        OID_HR_PRINTER_STATUS_COL,
        false,
        [],
        this.s.snmpDiscoveryTimeout,
        this.s.snmpDiscoveryRetries,
        this.discSem,
        port
      );
      const statusMap = rowsToMap(statusRows, (v) => v);
      if (statusMap.size > 0) {
        const hrDevIdx = statusMap.has('1') ? '1' : (sortNumericIds(statusMap.keys())[0] ?? '1');
        if (allowV1Fallback && (ver === '2c' || ver === '1')) {
          this.printerVersionCache.set(host, ver);
        }
        return { result: { version: ver, hrDevIdx }, fatal: false };
      }
      return { result: null, fatal: false };
    } catch (err) {
      const isTimeout =
        (err as { code?: string }).code === 'SNMP_TIMEOUT' ||
        /timeout|no response/i.test(err instanceof Error ? err.message : '');
      return { result: null, fatal: !isTimeout };
    }
  }

  public async probePrinter(
    host: string,
    cred: PrinterSnmpCredential,
    allowV1Fallback = false
  ): Promise<{ version: '3' | '2c' | '1'; hrDevIdx: string } | null> {
    const cachedVer = allowV1Fallback ? this.printerVersionCache.get(host) : undefined;
    const tryVersions: ReadonlyArray<'3' | '2c' | '1'> = cachedVer
      ? [cachedVer]
      : cred.version === '3'
        ? ['3']
        : allowV1Fallback && cred.version === '2c'
          ? ['2c', '1']
          : [cred.version];

    for (const ver of tryVersions) {
      const outcome = await this.tryProbePrinterVersion(host, cred, ver, allowV1Fallback);
      if (outcome.result) return outcome.result;
      if (outcome.fatal) return null;
    }
    return null;
  }

  public async collectPrinter(
    host: string,
    cred: PrinterSnmpCredential,
    allowV1Fallback = false
  ): Promise<{ telemetry: PrinterTelemetry; mac: string | null } | null> {
    const probe = await this.probePrinter(host, cred, allowV1Fallback);
    if (!probe) return null;
    const ver = probe.version;
    const hrDevIdx = probe.hrDevIdx;
    const { confDir, port } = this.resolvePrinterConfDir(cred, ver);

    let baseMap: Map<string, string>;
    try {
      baseMap = await this.getMulti(
        ver,
        confDir,
        host,
        [
          OID_SYS_DESCR,
          OID_SYS_OBJECT_ID,
          OID_SYS_NAME,
          OID_SYS_LOCATION,
          `${OID_HR_DEVICE_DESCR_COL}.${hrDevIdx}`,
          `${OID_HR_PRINTER_STATUS_COL}.${hrDevIdx}`,
          `${OID_PRT_GENERAL_NAME_COL}.${hrDevIdx}`,
          `${OID_PRT_GENERAL_SERIAL_COL}.${hrDevIdx}`
        ],
        this.s.printerTimeout,
        this.s.snmpRetries,
        this.pollSem,
        [],
        port
      );
    } catch {
      return null;
    }

    const uptimeRaw = await this.getOne(
      ver,
      confDir,
      host,
      OID_SYS_UPTIME,
      ['-Ot'],
      this.s.printerTimeout,
      this.s.snmpRetries,
      this.pollSem,
      port
    ).catch(() => '');
    const errStateRaw = await this.getOne(
      ver,
      confDir,
      host,
      `${OID_HR_PRINTER_ERROR_STATE_COL}.${hrDevIdx}`,
      ['-Ox'],
      this.s.printerTimeout,
      this.s.snmpRetries,
      this.pollSem,
      port
    ).catch(() => '');

    const sysDescr = decodeSnmpText(baseMap.get(OID_SYS_DESCR));
    const sysObjectId = decodeSnmpText(baseMap.get(OID_SYS_OBJECT_ID));
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);

    const [
      lifeRows,
      powerRows,
      displayRows,
      supplyRows,
      colorantRows,
      inputRows,
      outputRows,
      coverRows,
      alertRows,
      ifTypeRows,
      ifMacRows,
      hcInRows,
      hcOutRows,
      legInRows,
      legOutRows
    ] = await Promise.all([
      this.safePrinterWalk(ver, confDir, host, OID_PRT_MARKER_LIFE_COUNT_COL, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_MARKER_POWER_ON_COUNT_COL, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_CONSOLE_DISPLAY_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_SUPPLIES_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_COLORANT_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_INPUT_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_OUTPUT_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_COVER_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_PRT_ALERT_TABLE, port),
      this.safePrinterWalk(ver, confDir, host, OID_IF_TYPE, port),
      this.safePrinterWalk(ver, confDir, host, OID_IF_PHYS_ADDR, port, ['-Ox']),
      this.safePrinterWalk(ver, confDir, host, OID_IF_HC_IN_OCTETS, port),
      this.safePrinterWalk(ver, confDir, host, OID_IF_HC_OUT_OCTETS, port),
      this.safePrinterWalk(ver, confDir, host, OID_IF_IN_OCTETS_LEGACY, port),
      this.safePrinterWalk(ver, confDir, host, OID_IF_OUT_OCTETS_LEGACY, port)
    ]);

    const langCache = this.printerLangCache.get(host);
    let languages: string[];
    if (langCache && langCache.expiresAt > nowSec) {
      languages = langCache.langs;
    } else {
      const langRows = await this.safePrinterWalk(
        ver,
        confDir,
        host,
        OID_PRT_INTERPRETER_TABLE,
        port
      );
      languages = parsePrinterLanguages(OID_PRT_INTERPRETER_TABLE, langRows);
      this.printerLangCache.set(host, {
        langs: languages,
        expiresAt: nowSec + PRINTER_LANG_CACHE_TTL_SEC
      });
    }

    const selectRowKey = (map: ReadonlyMap<string, string>): string | undefined =>
      map.has(`${hrDevIdx}.1`)
        ? `${hrDevIdx}.1`
        : [...map.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[0];
    const lifeMap = stripColPrefix(OID_PRT_MARKER_LIFE_COUNT_COL, lifeRows);
    const lifeKey = selectRowKey(lifeMap);
    const powerMap = stripColPrefix(OID_PRT_MARKER_POWER_ON_COUNT_COL, powerRows);
    const powerKey = selectRowKey(powerMap);
    const displayMap = stripColPrefix(OID_PRT_CONSOLE_DISPLAY_TABLE, displayRows);
    const displayKey = selectRowKey(displayMap);

    const octets = sumPrinterNetOctets(
      rowsToMap(ifTypeRows, parseIntVal),
      rowsToMap(hcInRows, parseIntVal),
      rowsToMap(hcOutRows, parseIntVal),
      rowsToMap(legInRows, parseIntVal),
      rowsToMap(legOutRows, parseIntVal)
    );
    const macs = filterPhysicalMacs(ifMacRows, ifTypeRows);

    let brother = null;
    if (isBrotherPrinter(sysObjectId, sysDescr)) {
      const [
        statusRaw,
        inkRaw,
        pageCounterRaw,
        errorRows,
        pagesRows,
        jobsRows,
        mediaRows,
        scansRows
      ] = await Promise.all([
        this.getOne(
          ver,
          confDir,
          host,
          OID_BROTHER_STATUS_CODE,
          [],
          this.s.printerTimeout,
          this.s.snmpRetries,
          this.pollSem,
          port
        ).catch(() => ''),
        this.getOne(
          ver,
          confDir,
          host,
          OID_BROTHER_INK_STATUS,
          ['-Ox'],
          this.s.printerTimeout,
          this.s.snmpRetries,
          this.pollSem,
          port
        ).catch(() => ''),
        this.getOne(
          ver,
          confDir,
          host,
          OID_BROTHER_PAGE_COUNTER,
          ['-Ox'],
          this.s.printerTimeout,
          this.s.snmpRetries,
          this.pollSem,
          port
        ).catch(() => ''),
        this.safePrinterWalk(ver, confDir, host, OID_BROTHER_ERROR_HISTORY_TABLE, port),
        this.safePrinterWalk(ver, confDir, host, OID_BROTHER_PAGES_TABLE, port),
        this.safePrinterWalk(ver, confDir, host, OID_BROTHER_JOBS_TABLE, port),
        this.safePrinterWalk(ver, confDir, host, OID_BROTHER_MEDIA_TABLE, port),
        this.safePrinterWalk(ver, confDir, host, OID_BROTHER_SCANS_TABLE, port)
      ]);
      brother = buildBrotherMetrics({
        statusRaw,
        inkRaw,
        pageCounterRaw,
        errorTableOid: OID_BROTHER_ERROR_HISTORY_TABLE,
        errorRows,
        pagesTableOid: OID_BROTHER_PAGES_TABLE,
        pagesRows,
        jobsTableOid: OID_BROTHER_JOBS_TABLE,
        jobsRows,
        mediaTableOid: OID_BROTHER_MEDIA_TABLE,
        mediaRows,
        scansTableOid: OID_BROTHER_SCANS_TABLE,
        scansRows
      });
    }

    const serialRaw = decodeSnmpText(baseMap.get(`${OID_PRT_GENERAL_SERIAL_COL}.${hrDevIdx}`));
    const telemetry: PrinterTelemetry = {
      snmp_version: ver,
      ip: host,
      sys_descr: sysDescr,
      sys_object_id: sysObjectId,
      sys_name: decodeSnmpText(baseMap.get(OID_SYS_NAME)),
      location: decodeSnmpText(baseMap.get(OID_SYS_LOCATION)),
      uptime_sec: parseTimeticksSec(uptimeRaw),
      model: decodeSnmpText(baseMap.get(`${OID_HR_DEVICE_DESCR_COL}.${hrDevIdx}`)),
      serial_number: serialRaw ? sanitizeSerialNumber(serialRaw) : null,
      printer_name: decodeSnmpText(baseMap.get(`${OID_PRT_GENERAL_NAME_COL}.${hrDevIdx}`)),
      hr_status: parseHrPrinterStatus(baseMap.get(`${OID_HR_PRINTER_STATUS_COL}.${hrDevIdx}`)),
      error_flags: decodeHrPrinterErrorState(errStateRaw),
      display_text: displayKey ? decodeSnmpText(displayMap.get(displayKey)) : null,
      total_pages: lifeKey ? parseIntVal(lifeMap.get(lifeKey) ?? '') : null,
      power_on_pages: powerKey ? parseIntVal(powerMap.get(powerKey) ?? '') : null,
      supplies: parsePrinterSupplies(
        OID_PRT_SUPPLIES_TABLE,
        supplyRows,
        OID_PRT_COLORANT_TABLE,
        colorantRows
      ),
      input_trays: parsePrinterInputTrays(OID_PRT_INPUT_TABLE, inputRows),
      output_trays: parsePrinterOutputTrays(OID_PRT_OUTPUT_TABLE, outputRows),
      covers: parsePrinterCovers(OID_PRT_COVER_TABLE, coverRows),
      alerts: parsePrinterAlerts(OID_PRT_ALERT_TABLE, alertRows),
      languages,
      net_rx_bytes: octets.rx,
      net_tx_bytes: octets.tx,
      polled_at: nowSec,
      brother
    };
    return { telemetry, mac: macs[0] ?? null };
  }
}
