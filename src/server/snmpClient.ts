/**
 * Safe net-snmp CLI wrapper using execFile, 0700 temp dirs, 0600 snmp.conf, and scrubbed env.
 */
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeMac } from '../shared/format.ts';
import type { HddDisk, StorageVolume } from '../shared/types.ts';
import { snmpPortFor, type Settings } from './config.ts';

// Numeric OIDs (Debian net-snmp ships without IANA/IETF MIB files)
export const OID_SYS_DESCR = '.1.3.6.1.2.1.1.1.0';
export const OID_SYS_UPTIME = '.1.3.6.1.2.1.1.3.0';
export const OID_SYS_NAME = '.1.3.6.1.2.1.1.5.0';
export const OID_IP_FORWARDING = '.1.3.6.1.2.1.4.1.0';
export const OID_BRIDGE_NUM_PORTS = '.1.3.6.1.2.1.17.1.2.0';
export const OID_LLDP_LOC_PORT_DESC = '.1.0.8802.1.1.2.1.3.7.1.4';
export const OID_LLDP_REM_CHASSIS_ID = '.1.0.8802.1.1.2.1.4.1.1.5';
export const OID_LLDP_REM_PORT_ID = '.1.0.8802.1.1.2.1.4.1.1.7';
export const OID_LLDP_REM_SYS_NAME = '.1.0.8802.1.1.2.1.4.1.1.9';
export const OID_QBRIDGE_FDB_PORT = '.1.3.6.1.2.1.17.7.1.2.2.1.2';
export const OID_HR_PROCESSOR_LOAD = '.1.3.6.1.2.1.25.3.3.1.2';
export const OID_HR_STORAGE_TYPE = '.1.3.6.1.2.1.25.2.3.1.2';
export const OID_HR_STORAGE_DESCR = '.1.3.6.1.2.1.25.2.3.1.3';
export const OID_HR_STORAGE_ALLOC_UNITS = '.1.3.6.1.2.1.25.2.3.1.4';
export const OID_HR_STORAGE_SIZE = '.1.3.6.1.2.1.25.2.3.1.5';
export const OID_HR_STORAGE_USED = '.1.3.6.1.2.1.25.2.3.1.6';
export const OID_HR_STORAGE_RAM = '.1.3.6.1.2.1.25.2.1.2';
export const OID_HR_STORAGE_FIXED_DISK = '.1.3.6.1.2.1.25.2.1.4';

export const OID_IF_DESCR = '.1.3.6.1.2.1.2.2.1.2';
export const OID_IF_PHYS_ADDR = '.1.3.6.1.2.1.2.2.1.6';
export const OID_IF_OPER_STATUS = '.1.3.6.1.2.1.2.2.1.8';
export const OID_IF_IN_OCTETS_32 = '.1.3.6.1.2.1.2.2.1.10';
export const OID_IF_OUT_OCTETS_32 = '.1.3.6.1.2.1.2.2.1.16';
export const OID_IF_NAME = '.1.3.6.1.2.1.31.1.1.1.1';
export const OID_IF_HIGH_SPEED = '.1.3.6.1.2.1.31.1.1.1.15';
export const OID_IF_HC_IN_OCTETS = '.1.3.6.1.2.1.31.1.1.1.6';
export const OID_IF_HC_OUT_OCTETS = '.1.3.6.1.2.1.31.1.1.1.10';

export const OID_ARP_PHYS_ADDR = '.1.3.6.1.2.1.4.22.1.2';
export const OID_ARP_TYPE = '.1.3.6.1.2.1.4.22.1.4';
export const OID_CIDR_ROUTE_IFINDEX = '.1.3.6.1.2.1.4.24.4.1.5';

export const OID_BRIDGE_ADDR = '.1.3.6.1.2.1.17.1.1.0';
export const OID_BASE_PORT_IFINDEX = '.1.3.6.1.2.1.17.1.4.1.2';
export const OID_FDB_ADDR = '.1.3.6.1.2.1.17.4.3.1.1';
export const OID_FDB_PORT = '.1.3.6.1.2.1.17.4.3.1.2';
export const OID_FDB_STATUS = '.1.3.6.1.2.1.17.4.3.1.3';

export const OID_LM_TEMP_VAL = '.1.3.6.1.4.1.2021.16.2.1.3';
export const OID_LM_FAN_VAL = '.1.3.6.1.4.1.2021.16.3.1.3';
export const OID_MT_CPU_TEMP = '.1.3.6.1.4.1.14988.1.1.3.11.0';
export const OID_MT_BOARD_TEMP = '.1.3.6.1.4.1.14988.1.1.3.10.0';
export const OID_MT_FAN_RPM = '.1.3.6.1.4.1.14988.1.1.3.17.0';
export const OID_EXT_HW_TEMP = '.1.3.6.1.4.1.8072.1.3.2.3.1.1.7.104.119.95.116.101.109.112';
export const OID_EXT_HW_FAN = '.1.3.6.1.4.1.8072.1.3.2.3.1.1.6.104.119.95.102.97.110';
export const OID_QNAP_CPU_TEMP = '.1.3.6.1.4.1.24681.1.3.5.0';
export const OID_QNAP_SYS_TEMP = '.1.3.6.1.4.1.24681.1.3.6.0';
export const OID_QNAP_HD_DESCR = '.1.3.6.1.4.1.24681.1.3.11.1.2';
export const OID_QNAP_HD_TEMP = '.1.3.6.1.4.1.24681.1.3.11.1.3';
export const OID_QNAP_HD_MODEL = '.1.3.6.1.4.1.24681.1.3.11.1.5';
export const OID_QNAP_HD_SMART = '.1.3.6.1.4.1.24681.1.3.11.1.7';
export const OID_QNAP_FAN_RPM = '.1.3.6.1.4.1.24681.1.3.15.1.3';
export const OID_QNAP_VOL_DESCR = '.1.3.6.1.4.1.24681.1.3.17.1.2';
export const OID_QNAP_VOL_FS = '.1.3.6.1.4.1.24681.1.3.17.1.3';
export const OID_QNAP_VOL_TOTAL_KB = '.1.3.6.1.4.1.24681.1.3.17.1.4';
export const OID_QNAP_VOL_FREE_KB = '.1.3.6.1.4.1.24681.1.3.17.1.5';
export const OID_QNAP_VOL_STATUS = '.1.3.6.1.4.1.24681.1.3.17.1.6';

const SKIP_MOUNT_PREFIXES = [
  '/run',
  '/dev',
  '/proc',
  '/sys',
  '/tmp',
  '/boot/efi',
  '/var/lib/docker/',
  '/var/lib/containerd',
  '/snap/'
];

const SNMP_SENTINELS = [
  'no such object',
  'no such instance',
  'no more variables left',
  'end of mib'
];

const PHYS_PORT_RE = /^(?:gi|fa|te|eth|ether|wlan|sfp\+?|port)\d+|^1\/\d+/i;
const MODEL_COPPER_SFP_RE = /(\d+)(?:G|P|C)-(\d+)S/i;
const BYTES_PER_GIB = 1024 ** 3;
const KB_PER_GIB = 1024 ** 2;
const MAX_SNMP_STDOUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_SNMP_PORT = 161;
const SECONDS_PER_DAY = 86400;
const SECONDS_PER_HOUR = 3600;

export type KvRow = readonly [string, string];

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

export function unquote(val: string): string {
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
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
    return Math.floor(Number.parseInt(s, 10) / 100);
  }
  const m = /^(\d+):(\d+):(\d+):(\d+)\.\d+$/.exec(s);
  if (m?.[1] && m[2] && m[3] && m[4]) {
    const d = Number.parseInt(m[1], 10);
    const h = Number.parseInt(m[2], 10);
    const mi = Number.parseInt(m[3], 10);
    const sec = Number.parseInt(m[4], 10);
    return d * SECONDS_PER_DAY + h * SECONDS_PER_HOUR + mi * 60 + sec;
  }
  return parseIntVal(s);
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

function oidTail(oid: string): string {
  const idx = oid.lastIndexOf('.');
  return idx >= 0 ? oid.slice(idx + 1) : oid;
}

function rowsToMap<T>(rows: readonly KvRow[], mapVal: (v: string) => T): Map<string, T> {
  const m = new Map<string, T>();
  for (const [k, v] of rows) {
    m.set(oidTail(k), mapVal(v));
  }
  return m;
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
    ['B', 1 / 1024],
    ['KB', 1],
    ['MB', 1024],
    ['GB', 1024 ** 2],
    ['TB', 1024 ** 3]
  ]);
  const mult = multMap.get(unit) ?? 1;
  return val * mult;
}

function inferSwosPortLayout(sysDescr: string): readonly [number, number, boolean] | null {
  const m = MODEL_COPPER_SFP_RE.exec(sysDescr.toUpperCase());
  if (!m?.[1] || !m[2]) return null;
  const copper = Number.parseInt(m[1], 10);
  const sfp = Number.parseInt(m[2], 10);
  return [copper, sfp, sfp > copper];
}

export function formatSwitchPortName(
  ifIndex: number,
  descr: string,
  name: string,
  sysDescr = ''
): readonly [string, string, string] {
  const rawLabel = (descr || name || `Port${String(ifIndex)}`).trim();
  const candidate = (name || descr || '').trim();

  if (PHYS_PORT_RE.test(candidate) && candidate.toLowerCase() === name.trim().toLowerCase()) {
    const phys = candidate;
    const label =
      descr.trim() && descr.trim().toLowerCase() !== phys.toLowerCase() ? descr.trim() : phys;
    const display = label.toLowerCase() === phys.toLowerCase() ? phys : `${phys} (${label})`;
    return [phys, label, display];
  }
  if (PHYS_PORT_RE.test(rawLabel)) {
    return [rawLabel, rawLabel, rawLabel];
  }

  const layout = inferSwosPortLayout(sysDescr);
  let phys = `Port${String(ifIndex)}`;
  if (layout) {
    const [copperCount, sfpCount, sfpFirst] = layout;
    if (sfpFirst) {
      phys =
        ifIndex <= sfpCount ? `SFP${String(ifIndex)}` : `Port${String(ifIndex - sfpCount)}`;
    } else {
      phys =
        ifIndex <= copperCount
          ? `Port${String(ifIndex)}`
          : `SFP${String(ifIndex - copperCount)}`;
    }
  }
  const display = rawLabel.toLowerCase() === phys.toLowerCase() ? phys : `${phys} (${rawLabel})`;
  return [phys, rawLabel, display];
}

export interface DeviceCapabilities {
  readonly sys_name: string;
  readonly sys_descr: string;
  readonly l3_forwarder: boolean;
  readonly l2_bridge: boolean;
  readonly has_default_route: boolean;
  readonly is_mikrotik: boolean;
  readonly role: 'router' | 'switch' | 'host';
}

export function classifyDeviceCapabilities(
  sysName: string,
  sysDescr: string,
  ipForwarding: number | null,
  bridgeNumPorts: number | null,
  hasDefaultRoute = false
): DeviceCapabilities {
  const sdLow = sysDescr.toLowerCase();
  const l3Forwarder = ipForwarding === 1;
  const l2Bridge = bridgeNumPorts !== null && bridgeNumPorts > 0;
  const isMikrotik =
    sdLow.includes('mikrotik') || sdLow.includes('routeros') || sdLow.includes('swos');
  const isLinux = sdLow.includes('linux') && !isMikrotik;

  let role: 'router' | 'switch' | 'host' = 'host';
  if (l3Forwarder && !l2Bridge && isLinux) {
    role = 'host';
  } else if (
    l3Forwarder &&
    (hasDefaultRoute || (isMikrotik && !l2Bridge) || (!isLinux && !l2Bridge))
  ) {
    role = 'router';
  } else if (l2Bridge) {
    role = 'switch';
  }

  return {
    sys_name: sysName.trim(),
    sys_descr: sysDescr.trim(),
    l3_forwarder: l3Forwarder,
    l2_bridge: l2Bridge,
    has_default_route: hasDefaultRoute,
    is_mikrotik: isMikrotik,
    role
  };
}

export interface LldpNeighbor {
  local_port_num: number;
  local_port: string | null;
  rem_chassis_mac?: string | null;
  rem_port_id?: string | null;
  rem_sys_name?: string | null;
}

export function parseLldpRemRows(
  locDescRows: readonly KvRow[],
  remChassisRows: readonly KvRow[],
  remPortRows: readonly KvRow[],
  remNameRows: readonly KvRow[]
): LldpNeighbor[] {
  const locMap = new Map<number, string>();
  for (const [k, raw] of locDescRows) {
    const tail = oidTail(k);
    if (/^\d+$/.test(tail)) {
      locMap.set(Number.parseInt(tail, 10), unquote(raw));
    }
  }

  const parseIdx3 = (oid: string): readonly [string, number] | null => {
    const parts = oid.split('.');
    if (parts.length < 4) return null;
    const p3 = parts.at(-3);
    const p2 = parts.at(-2);
    const p1 = parts.at(-1);
    if (!p3 || !p2 || !p1 || !/^\d+$/.test(p2)) return null;
    return [`${p3}.${p2}.${p1}`, Number.parseInt(p2, 10)];
  };

  const entries = new Map<string, LldpNeighbor>();
  const ensure = (key: string, lport: number): LldpNeighbor => {
    let e = entries.get(key);
    if (!e) {
      e = { local_port_num: lport, local_port: locMap.get(lport) ?? null };
      entries.set(key, e);
    }
    return e;
  };

  for (const [k, raw] of remChassisRows) {
    const p = parseIdx3(k);
    if (p) ensure(p[0], p[1]).rem_chassis_mac = normalizeMac(raw);
  }
  for (const [k, raw] of remPortRows) {
    const p = parseIdx3(k);
    if (p) ensure(p[0], p[1]).rem_port_id = unquote(raw);
  }
  for (const [k, raw] of remNameRows) {
    const p = parseIdx3(k);
    if (p) ensure(p[0], p[1]).rem_sys_name = unquote(raw);
  }

  return [...entries.values()].filter((e) => Boolean(e.rem_chassis_mac || e.rem_sys_name));
}

export function parseHrStorage(
  stType: readonly KvRow[],
  stDescr: readonly KvRow[],
  stUnits: readonly KvRow[],
  stSize: readonly KvRow[],
  stUsed: readonly KvRow[],
  linuxMem = false
): { memUsedPct: number | null; storage: StorageVolume[]; storageUsedPct: number | null } {
  const descrM = rowsToMap(stDescr, unquote);
  const unitM = rowsToMap(stUnits, parseIntVal);
  const sizeM = rowsToMap(stSize, parseIntVal);
  const usedM = rowsToMap(stUsed, parseIntVal);

  let memUsedPct: number | null = null;
  if (linuxMem) {
    let physSize: number | null = null;
    let physUsed: number | null = null;
    let availVal: number | null = null;
    let bufCache = 0;
    for (const [k, v] of stType) {
      const idx = oidTail(k);
      const dl = (descrM.get(idx) ?? '').toLowerCase();
      const sz = sizeM.get(idx) ?? null;
      const us = usedM.get(idx) ?? null;
      if (dl === 'physical memory' && sz !== null && sz > 0) {
        physSize = sz;
        physUsed = us;
      } else if (dl === 'available memory') {
        availVal = sz !== null && sz > 0 ? sz : us;
      } else if ((dl === 'memory buffers' || dl === 'cached memory') && us !== null && us >= 0) {
        bufCache += us;
      } else if (physSize === null && v.trim() === OID_HR_STORAGE_RAM && sz !== null && sz > 0) {
        physSize = sz;
        physUsed = us;
      }
    }
    if (physSize !== null && physSize > 0) {
      if (availVal !== null && availVal >= 0) {
        memUsedPct = Math.round((Math.max(0, physSize - availVal) / physSize) * 1000) / 10;
      } else if (physUsed !== null && physUsed >= 0) {
        memUsedPct = Math.round((Math.max(0, physUsed - bufCache) / physSize) * 1000) / 10;
      }
    }
  } else {
    for (const [k, v] of stType) {
      if (v.trim() === OID_HR_STORAGE_RAM) {
        const idx = oidTail(k);
        const sz = sizeM.get(idx) ?? null;
        const us = usedM.get(idx) ?? null;
        if (sz !== null && sz > 0 && us !== null && us >= 0) {
          memUsedPct = Math.round((us / sz) * 1000) / 10;
        }
        break;
      }
    }
  }

  const storage: StorageVolume[] = [];
  const seenDevs = new Set<string>();
  for (const [k, v] of stType) {
    const idx = oidTail(k);
    const descr = (descrM.get(idx) ?? '').trim();
    const dl = descr.toLowerCase();
    const isFixed = v.trim() === OID_HR_STORAGE_FIXED_DISK || dl === 'system disk';
    if (!isFixed || !descr) continue;
    if (
      SKIP_MOUNT_PREFIXES.some(
        (p) => dl === p.replace(/\/$/, '') || dl.startsWith(p)
      )
    ) {
      continue;
    }
    const units = unitM.get(idx) ?? null;
    const sz = sizeM.get(idx) ?? null;
    const us = usedM.get(idx) ?? null;
    if (units === null || units <= 0 || sz === null || sz <= 0 || us === null || us < 0) continue;
    const totalB = sz * units;
    const usedB = Math.min(totalB, us * units);
    const sig = `${String(totalB)}:${String(usedB)}`;
    if (descr !== '/' && seenDevs.has(sig)) continue;
    seenDevs.add(sig);
    const freeB = Math.max(0, totalB - usedB);
    storage.push({
      name: descr,
      total_gb: Math.round((totalB / BYTES_PER_GIB) * 100) / 100,
      free_gb: Math.round((freeB / BYTES_PER_GIB) * 100) / 100,
      used_pct: Math.round((usedB / totalB) * 1000) / 10
    });
  }

  const storageUsedPct =
    storage.length > 0 ? Math.max(...storage.map((d) => d.used_pct)) : null;
  return { memUsedPct, storage, storageUsedPct };
}

export interface SnmpInterfaceMetric {
  readonly if_index: number;
  readonly name: string;
  readonly status: 'up' | 'down';
  readonly speed_mbps: number;
  readonly in_octets: number | null;
  readonly out_octets: number | null;
}

export interface SnmpSwitchPortMetric {
  readonly if_index: number;
  readonly port: string;
  readonly label: string;
  readonly display: string;
  readonly status: 'up' | 'down';
  readonly speed_mbps: number;
  readonly in_octets: number | null;
  readonly out_octets: number | null;
}

export interface SnmpSensorResult {
  readonly temp_c: number | null;
  readonly fan_rpm: number | null;
  readonly hdd_temp_c: number | null;
  readonly hdd: {
    readonly status: string;
    readonly temp_c: number | null;
    readonly disks: HddDisk[];
  } | null;
}

export interface SnmpProbedDevice extends DeviceCapabilities {
  readonly ip: string;
  readonly version: '3' | '2c';
}

export class SnmpClient {
  private readonly s: Settings;
  private v3Dir: string | null = null;
  private v2Dir: string | null = null;
  private readonly pollSem: Semaphore;
  private readonly discSem: Semaphore;
  private readonly sensorNoneHosts = new Set<string>();
  private readonly hostVersionCache = new Map<string, '3' | '2c'>();

  public constructor(settings: Settings) {
    this.s = settings;
    this.pollSem = new Semaphore(settings.snmpPollConcurrency);
    this.discSem = new Semaphore(settings.snmpDiscoveryConcurrency);
  }

  public setup(): void {
    const hasV3 = Boolean(
      this.s.routerSnmpUser && this.s.routerSnmpAuthPass && this.s.routerSnmpPrivPass
    );
    const hasV2 = Boolean(this.s.switchSnmpCommunity);
    if (hasV3) {
      const dir = mkdtempSync(join(tmpdir(), 'snmpv3_'));
      chmodSync(dir, 0o700);
      writeFileSync(
        join(dir, 'snmp.conf'),
        [
          'defVersion 3',
          'defSecurityLevel authPriv',
          `defSecurityName ${this.s.routerSnmpUser}`,
          `defAuthType ${this.s.routerSnmpAuthProto}`,
          `defAuthPassphrase ${this.s.routerSnmpAuthPass}`,
          `defPrivType ${this.s.routerSnmpPrivProto}`,
          `defPrivPassphrase ${this.s.routerSnmpPrivPass}`,
          ''
        ].join('\n'),
        { mode: 0o600, encoding: 'utf8' }
      );
      this.v3Dir = dir;
    }
    if (hasV2) {
      const dir = mkdtempSync(join(tmpdir(), 'snmpv2_'));
      chmodSync(dir, 0o700);
      writeFileSync(
        join(dir, 'snmp.conf'),
        ['defVersion 2c', `defCommunity ${this.s.switchSnmpCommunity}`, ''].join('\n'),
        { mode: 0o600, encoding: 'utf8' }
      );
      this.v2Dir = dir;
    }
  }

  public cleanup(): void {
    for (const dir of [this.v3Dir, this.v2Dir]) {
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    this.v3Dir = null;
    this.v2Dir = null;
  }

  private targetSpec(host: string): string {
    const port = snmpPortFor(this.s, host);
    if (port === DEFAULT_SNMP_PORT) return host;
    if (host.includes(':') && !host.startsWith('[')) {
      return `[${host}]:${String(port)}`;
    }
    return `${host}:${String(port)}`;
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
        ? Math.max(t + 2, t * (r + 1) + 2)
        : Math.max(15, t * (r + 1) * 2)) * 1000;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      MIBS: '',
      SNMPCONFPATH: confDir
    };
    const activeSem = sem ?? this.pollSem;
    return activeSem.run(
      () =>
        new Promise<string>((resolve, reject) => {
          execFile(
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
                const msg = (stderr || err.message || 'SNMP command failed')
                  .replaceAll(/\s+/g, ' ')
                  .trim()
                  .slice(0, 200);
                reject(new Error(`SNMP error: ${msg}`));
                return;
              }
              resolve(stdout);
            }
          );
        })
    );
  }

  private async getOne(
    version: '3' | '2c',
    confDir: string,
    host: string,
    oid: string,
    extra: readonly string[] = [],
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore
  ): Promise<string> {
    const t = timeoutSec ?? this.s.snmpTimeout;
    const r = retries ?? this.s.snmpRetries;
    const args = ['-v', version, '-t', String(t), '-r', String(r), '-On', '-Oq', ...extra, this.targetSpec(host), oid];
    const out = await this.runCmd('snmpget', args, confDir, timeoutSec, retries, sem);
    return splitKv(out)[0]?.[1] ?? '';
  }

  private async getMulti(
    version: '3' | '2c',
    confDir: string,
    host: string,
    oids: readonly string[],
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore
  ): Promise<Map<string, string>> {
    const t = timeoutSec ?? this.s.snmpTimeout;
    const r = retries ?? this.s.snmpRetries;
    const args = ['-v', version, '-t', String(t), '-r', String(r), '-On', '-Oq', this.targetSpec(host), ...oids];
    const out = await this.runCmd('snmpget', args, confDir, timeoutSec, retries, sem);
    const map = new Map<string, string>();
    for (const [k, v] of splitKv(out)) map.set(k, v);
    return map;
  }

  private async walk(
    version: '3' | '2c',
    confDir: string,
    host: string,
    oid: string,
    useBulk = true,
    extra: readonly string[] = [],
    timeoutSec?: number,
    retries?: number,
    sem?: Semaphore
  ): Promise<KvRow[]> {
    const t = timeoutSec ?? this.s.snmpTimeout;
    const r = retries ?? this.s.snmpRetries;
    const base = ['-v', version, '-t', String(t), '-r', String(r), '-On', '-Oq', ...extra];
    if (useBulk) {
      try {
        const out = await this.runCmd(
          'snmpbulkwalk',
          [`-Cr${String(this.s.snmpBulkMaxRep)}`, ...base, this.targetSpec(host), oid],
          confDir,
          timeoutSec,
          retries,
          sem
        );
        return splitKv(out);
      } catch (err) {
        if (version !== '2c') throw err;
      }
    }
    const out = await this.runCmd(
      'snmpwalk',
      [...base, this.targetSpec(host), oid],
      confDir,
      timeoutSec,
      retries,
      sem
    );
    return splitKv(out);
  }

  private async safeGetInt(version: '3' | '2c', confDir: string, host: string, oid: string): Promise<number | null> {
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

  public async probeSensors(version: '3' | '2c', confDir: string, host: string): Promise<SnmpSensorResult> {
    if (this.sensorNoneHosts.has(host)) {
      return { temp_c: null, fan_rpm: null, hdd_temp_c: null, hdd: null };
    }
    const [
      mtCpu, mtBoard, mtFan,
      lmTempRows, lmFanRows,
      extTemp, extFan,
      qCpu, qSys, qFanRows,
      qHdDescr, qHdTemp, qHdModel, qHdSmart
    ] = await Promise.all([
      this.safeGetInt(version, confDir, host, OID_MT_CPU_TEMP),
      this.safeGetInt(version, confDir, host, OID_MT_BOARD_TEMP),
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
      this.safeWalkRows(version, confDir, host, OID_QNAP_HD_SMART)
    ]);

    const temps: number[] = [];
    for (const rawT of [mtCpu, mtBoard]) {
      if (rawT !== null && rawT > 0 && rawT < 1500) temps.push(Math.round(rawT) / 10);
    }
    for (const [, v] of lmTempRows) {
      const n = parseIntVal(v);
      if (n !== null && n > 0 && n < 150000) temps.push(Math.round(n / 100) / 10);
    }
    if (extTemp !== null && extTemp > 0 && extTemp < 150000) {
      temps.push(Math.round(extTemp / 100) / 10);
    }
    for (const rawT of [qCpu, qSys]) {
      if (rawT !== null && rawT > 0 && rawT < 150) temps.push(rawT);
    }

    const fans: number[] = [];
    if (mtFan !== null && mtFan > 0) fans.push(mtFan);
    if (extFan !== null && extFan > 0) fans.push(extFan);
    for (const rows of [lmFanRows, qFanRows]) {
      for (const [, v] of rows) {
        const n = parseIntVal(v);
        if (n !== null && n > 0) fans.push(n);
      }
    }

    const descrM = rowsToMap(qHdDescr, unquote);
    const tempM = rowsToMap(qHdTemp, parseIntVal);
    const modelM = rowsToMap(qHdModel, unquote);
    const smartM = rowsToMap(qHdSmart, unquote);
    const idSet = new Set([...descrM.keys(), ...tempM.keys(), ...smartM.keys()]);
    const diskIds = [...idSet].sort((a, b) => {
      const na = /^\d+$/.test(a) ? Number.parseInt(a, 10) : 999;
      const nb = /^\d+$/.test(b) ? Number.parseInt(b, 10) : 999;
      return na - nb;
    });

    const hddTemps: number[] = [];
    const disks: HddDisk[] = diskIds.map((idx) => {
      const rawDt = tempM.get(idx) ?? null;
      const dt = rawDt !== null && rawDt > 0 && rawDt < 100 ? rawDt : null;
      if (dt !== null) hddTemps.push(dt);
      const rawSm = (smartM.get(idx) ?? '').trim();
      const smLow = rawSm.toLowerCase();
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

    const validTemps = temps.filter((t) => t > 0);
    const result: SnmpSensorResult = {
      temp_c: validTemps.length > 0 ? Math.max(...validTemps) : null,
      fan_rpm: fans.length > 0 ? Math.max(...fans) : null,
      hdd_temp_c: hddTempC,
      hdd
    };
    if (result.temp_c === null && result.fan_rpm === null && result.hdd === null) {
      this.sensorNoneHosts.add(host);
    }
    return result;
  }

  public async probeQnapVolumes(confDir: string, host: string): Promise<StorageVolume[]> {
    const [descrR, fsR, totalR, freeR, statusR] = await Promise.all([
      this.safeWalkRows( '3', confDir, host, OID_QNAP_VOL_DESCR),
      this.safeWalkRows('3', confDir, host, OID_QNAP_VOL_FS),
      this.safeWalkRows('3', confDir, host, OID_QNAP_VOL_TOTAL_KB),
      this.safeWalkRows('3', confDir, host, OID_QNAP_VOL_FREE_KB),
      this.safeWalkRows('3', confDir, host, OID_QNAP_VOL_STATUS)
    ]);
    const descrM = rowsToMap(descrR, unquote);
    const fsM = rowsToMap(fsR, unquote);
    const totalM = rowsToMap(totalR, parseSizeKb);
    const freeM = rowsToMap(freeR, parseSizeKb);
    const statusM = rowsToMap(statusR, unquote);

    const ids = [...descrM.keys()]
      .filter((k) => totalM.has(k))
      .sort((a, b) => {
        const na = /^\d+$/.test(a) ? Number.parseInt(a, 10) : 999;
        const nb = /^\d+$/.test(b) ? Number.parseInt(b, 10) : 999;
        return na - nb;
      });
    const out: StorageVolume[] = [];
    for (const idx of ids) {
      const totKb = totalM.get(idx) ?? null;
      const freeKbRaw = freeM.get(idx) ?? null;
      if (totKb === null || totKb <= 0 || freeKbRaw === null || freeKbRaw < 0) continue;
      const freeKb = Math.min(totKb, freeKbRaw);
      let rawName = (descrM.get(idx) ?? '').trim();
      if (rawName.startsWith('[') && rawName.endsWith(']')) {
        rawName = rawName.slice(1, -1).trim();
      }
      out.push({
        name: rawName || `Volume ${idx}`,
        total_gb: Math.round((totKb / KB_PER_GIB) * 100) / 100,
        free_gb: Math.round((freeKb / KB_PER_GIB) * 100) / 100,
        used_pct: Math.round(((totKb - freeKb) / totKb) * 1000) / 10,
        fs: fsM.get(idx) || undefined,
        status: statusM.get(idx) || undefined
      });
    }
    return out;
  }

  public async probeDevice(host: string): Promise<SnmpProbedDevice | null> {
    const probeOids = [OID_SYS_NAME, OID_SYS_DESCR, OID_IP_FORWARDING, OID_BRIDGE_NUM_PORTS];
    const cached = this.hostVersionCache.get(host);
    const candidates: Array<readonly ['3' | '2c', string]> = [];
    if (cached === '3' && this.v3Dir) candidates.push(['3', this.v3Dir]);
    else if (cached === '2c' && this.v2Dir) candidates.push(['2c', this.v2Dir]);
    if (this.v3Dir && !candidates.some(([v]) => v === '3')) candidates.push(['3', this.v3Dir]);
    if (this.v2Dir && !candidates.some(([v]) => v === '2c')) candidates.push(['2c', this.v2Dir]);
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
          0,
          this.discSem
        );
        return kv.size > 0 ? { ver, cdir, kv } : null;
      } catch {
        return null;
      }
    };

    let hit: { ver: '3' | '2c'; cdir: string; kv: Map<string, string> } | null = null;
    if (cached && candidates.length > 1) {
      hit = await tryVer(candidates[0]![0], candidates[0]![1]);
      if (!hit) {
        const rest = await Promise.all(candidates.slice(1).map(([v, d]) => tryVer(v, d)));
        hit = rest.find((r) => r !== null) ?? null;
      }
    } else {
      const results = await Promise.all(candidates.map(([v, d]) => tryVer(v, d)));
      const hits = results.filter((r): r is NonNullable<typeof r> => r !== null);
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
    if (ipFwd === 1) {
      try {
        const rrows = await this.walk(
          hit.ver,
          hit.cdir,
          host,
          OID_CIDR_ROUTE_IFINDEX,
          false,
          [],
          this.s.snmpDiscoveryTimeout,
          0,
          this.discSem
        );
        hasDefaultRoute = rrows.some(([k]) =>
          k.slice(OID_CIDR_ROUTE_IFINDEX.length + 1).startsWith('0.0.0.0.0.0.0.0.')
        );
      } catch {
        hasDefaultRoute = false;
      }
    }

    const caps = classifyDeviceCapabilities(sysName, sysDescr, ipFwd, bridgePorts, hasDefaultRoute);
    return { ip: host, version: hit.ver, ...caps };
  }

  public async collectRouterMetrics(host?: string): Promise<{
    uptime_sec: number | null;
    cpu_pct: number | null;
    mem_used_pct: number | null;
    temp_c: number | null;
    fan_rpm: number | null;
    interfaces: SnmpInterfaceMetric[];
    storage?: StorageVolume[];
    storage_used_pct?: number;
  }> {
    if (!this.v3Dir) throw new Error('SNMPv3 not configured');
    const h = host ?? this.s.routerHost;
    const d = this.v3Dir;
    const [uptimeRaw, cpuRows, stType, stDescr, stUnits, stSize, stUsed] = await Promise.all([
      this.getOne('3', d, h, OID_SYS_UPTIME, ['-Ot']),
      this.walk('3', d, h, OID_HR_PROCESSOR_LOAD),
      this.walk('3', d, h, OID_HR_STORAGE_TYPE),
      this.walk('3', d, h, OID_HR_STORAGE_DESCR),
      this.walk('3', d, h, OID_HR_STORAGE_ALLOC_UNITS),
      this.walk('3', d, h, OID_HR_STORAGE_SIZE),
      this.walk('3', d, h, OID_HR_STORAGE_USED)
    ]);
    const cpuVals = cpuRows.map(([, r]) => parseIntVal(r)).filter((v): v is number => v !== null);
    const cpuPct =
      cpuVals.length > 0
        ? Math.round((cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length) * 10) / 10
        : null;
    const { memUsedPct, storage, storageUsedPct } = parseHrStorage(
      stType,
      stDescr,
      stUnits,
      stSize,
      stUsed,
      false
    );

    const [names, statuses, speeds, inHcInit, outHcInit] = await Promise.all([
      this.walk('3', d, h, OID_IF_NAME),
      this.walk('3', d, h, OID_IF_OPER_STATUS),
      this.walk('3', d, h, OID_IF_HIGH_SPEED),
      this.walk('3', d, h, OID_IF_HC_IN_OCTETS),
      this.walk('3', d, h, OID_IF_HC_OUT_OCTETS)
    ]);
    const [inRows, outRows] =
      inHcInit.length && outHcInit.length
        ? [inHcInit, outHcInit]
        : await Promise.all([
            this.walk('3', d, h, OID_IF_IN_OCTETS_32),
            this.walk('3', d, h, OID_IF_OUT_OCTETS_32)
          ]);

    const statusM = rowsToMap(statuses, parseIntVal);
    const speedM = rowsToMap(speeds, parseIntVal);
    const inM = rowsToMap(inRows, parseIntVal);
    const outM = rowsToMap(outRows, parseIntVal);
    const interfaces: SnmpInterfaceMetric[] = names.map(([k, rawName]) => {
      const idx = oidTail(k);
      return {
        if_index: Number.parseInt(idx, 10),
        name: unquote(rawName),
        status: statusM.get(idx) === 1 ? 'up' : 'down',
        speed_mbps: speedM.get(idx) ?? 0,
        in_octets: inM.get(idx) ?? null,
        out_octets: outM.get(idx) ?? null
      };
    });
    const sensors = await this.probeSensors('3', d, h);
    return {
      uptime_sec: parseTimeticksSec(uptimeRaw),
      cpu_pct: cpuPct,
      mem_used_pct: memUsedPct,
      temp_c: sensors.temp_c,
      fan_rpm: sensors.fan_rpm,
      interfaces,
      ...(storage.length && storageUsedPct !== null
        ? { storage, storage_used_pct: storageUsedPct }
        : {})
    };
  }

  public async collectRouterTopo(host?: string): Promise<{
    router_macs: string[];
    arp: Array<{ if_index: number; ip: string; mac: string }>;
    default_wan_if_indices: number[];
  }> {
    if (!this.v3Dir) throw new Error('SNMPv3 not configured');
    const h = host ?? this.s.routerHost;
    const d = this.v3Dir;
    const [macRows, arpMacRows, arpTypeRows, routeRows] = await Promise.all([
      this.walk('3', d, h, OID_IF_PHYS_ADDR, true, ['-Ox']),
      this.walk('3', d, h, OID_ARP_PHYS_ADDR, true, ['-Ox']),
      this.walk('3', d, h, OID_ARP_TYPE),
      this.walk('3', d, h, OID_CIDR_ROUTE_IFINDEX)
    ]);

    const routerMacs = new Set<string>();
    for (const [, raw] of macRows) {
      const m = normalizeMac(raw);
      if (m) routerMacs.add(m);
    }
    const arpTypes = new Map<string, number | null>();
    for (const [k, raw] of arpTypeRows) {
      arpTypes.set(k.slice(OID_ARP_TYPE.length + 1), parseIntVal(raw));
    }
    const arp: Array<{ if_index: number; ip: string; mac: string }> = [];
    for (const [k, raw] of arpMacRows) {
      const suffix = k.slice(OID_ARP_PHYS_ADDR.length + 1);
      if (arpTypes.get(suffix) === 2) continue;
      const parts = suffix.split('.');
      if (parts.length !== 5 || !parts[0]) continue;
      const mac = normalizeMac(raw);
      if (mac) {
        arp.push({
          if_index: Number.parseInt(parts[0], 10),
          ip: parts.slice(1).join('.'),
          mac
        });
      }
    }
    const defaultWanIf = new Set<number>();
    for (const [k, raw] of routeRows) {
      if (k.slice(OID_CIDR_ROUTE_IFINDEX.length + 1).startsWith('0.0.0.0.0.0.0.0.')) {
        const idx = parseIntVal(raw);
        if (idx !== null && idx > 0) defaultWanIf.add(idx);
      }
    }
    return {
      router_macs: [...routerMacs].sort(),
      arp,
      default_wan_if_indices: [...defaultWanIf].sort((a, b) => a - b)
    };
  }

  public async collectSwitchMetrics(
    host?: string,
    version: '3' | '2c' = '2c',
    sysDescr = ''
  ): Promise<{
    uptime_sec: number | null;
    temp_c: number | null;
    fan_rpm: number | null;
    ports: SnmpSwitchPortMetric[];
  }> {
    const d = version === '3' ? this.v3Dir : this.v2Dir;
    if (!d) throw new Error(`SNMPv${version} not configured`);
    const h = host ?? this.s.switchHost;
    const bulk = version === '2c' ? this.s.switchUseGetbulk : true;
    const [uptimeRaw, descrs, names, statuses, speeds, inInit, outInit] = await Promise.all([
      this.getOne(version, d, h, OID_SYS_UPTIME, ['-Ot']),
      this.walk(version, d, h, OID_IF_DESCR, bulk),
      this.walk(version, d, h, OID_IF_NAME, bulk),
      this.walk(version, d, h, OID_IF_OPER_STATUS, bulk),
      this.walk(version, d, h, OID_IF_HIGH_SPEED, bulk),
      this.walk(version, d, h, OID_IF_HC_IN_OCTETS, bulk),
      this.walk(version, d, h, OID_IF_HC_OUT_OCTETS, bulk)
    ]);
    const [inRows, outRows] =
      inInit.length && outInit.length
        ? [inInit, outInit]
        : await Promise.all([
            this.walk(version, d, h, OID_IF_IN_OCTETS_32, bulk),
            this.walk(version, d, h, OID_IF_OUT_OCTETS_32, bulk)
          ]);
    const nameM = rowsToMap(names, unquote);
    const descrM = rowsToMap(descrs, unquote);
    const statusM = rowsToMap(statuses, parseIntVal);
    const speedM = rowsToMap(speeds, parseIntVal);
    const inM = rowsToMap(inRows, parseIntVal);
    const outM = rowsToMap(outRows, parseIntVal);
    const indices = [...new Set(statuses.map(([k]) => Number.parseInt(oidTail(k), 10)))].sort(
      (a, b) => a - b
    );
    const ports: SnmpSwitchPortMetric[] = indices.map((i) => {
      const idx = String(i);
      const [phys, label, display] = formatSwitchPortName(
        i,
        descrM.get(idx) ?? '',
        nameM.get(idx) ?? '',
        sysDescr
      );
      return {
        if_index: i,
        port: phys,
        label,
        display,
        status: statusM.get(idx) === 1 ? 'up' : 'down',
        speed_mbps: speedM.get(idx) ?? 0,
        in_octets: inM.get(idx) ?? null,
        out_octets: outM.get(idx) ?? null
      };
    });
    const sensors = await this.probeSensors(version, d, h);
    return {
      uptime_sec: parseTimeticksSec(uptimeRaw),
      temp_c: sensors.temp_c,
      fan_rpm: sensors.fan_rpm,
      ports
    };
  }

  public async collectSwitchTopo(
    host?: string,
    version: '3' | '2c' = '2c'
  ): Promise<{
    bridge_mac: string | null;
    fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
  }> {
    const d = version === '3' ? this.v3Dir : this.v2Dir;
    if (!d) throw new Error(`SNMPv${version} not configured`);
    const h = host ?? this.s.switchHost;
    const bulk = version === '2c' ? this.s.switchUseGetbulk : true;
    let bridgeMac: string | null = null;
    try {
      bridgeMac = normalizeMac(await this.getOne(version, d, h, OID_BRIDGE_ADDR, ['-Ox']));
    } catch {
      bridgeMac = null;
    }
    const [basePorts, fdbAddrs, fdbPorts, fdbStatus] = await Promise.all([
      this.walk(version, d, h, OID_BASE_PORT_IFINDEX, bulk),
      this.walk(version, d, h, OID_FDB_ADDR, bulk, ['-Ox']),
      this.walk(version, d, h, OID_FDB_PORT, bulk),
      this.walk(version, d, h, OID_FDB_STATUS, bulk)
    ]);
    const portToIf = new Map<number, number>();
    for (const [k, raw] of basePorts) {
      const bp = Number.parseInt(oidTail(k), 10);
      const ifi = parseIntVal(raw);
      if (Number.isFinite(bp) && ifi !== null) portToIf.set(bp, ifi);
    }
    const statusM = new Map<string, number | null>();
    for (const [k, raw] of fdbStatus) statusM.set(k.slice(OID_FDB_STATUS.length + 1), parseIntVal(raw));
    const portM = new Map<string, number | null>();
    for (const [k, raw] of fdbPorts) portM.set(k.slice(OID_FDB_PORT.length + 1), parseIntVal(raw));

    const fdb: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }> = [];
    for (const [k, raw] of fdbAddrs) {
      const suffix = k.slice(OID_FDB_ADDR.length + 1);
      const st = statusM.get(suffix) ?? null;
      if (st === 2 || st === 4) continue;
      const bp = portM.get(suffix) ?? null;
      if (bp === null || bp <= 0) continue;
      const mac = normalizeMac(raw);
      if (!mac) continue;
      fdb.push({ mac, bridge_port: bp, if_index: portToIf.get(bp) ?? bp, status: st });
    }
    if (!fdb.length) {
      try {
        const qRows = await this.walk(version, d, h, OID_QBRIDGE_FDB_PORT, bulk);
        for (const [k, raw] of qRows) {
          const parts = k.slice(OID_QBRIDGE_FDB_PORT.length + 1).split('.');
          if (parts.length < 7) continue;
          const bp = parseIntVal(raw);
          if (bp === null || bp <= 0) continue;
          const mac = parts
            .slice(-6)
            .map((x) => Number.parseInt(x, 10).toString(16).padStart(2, '0').toUpperCase())
            .join(':');
          fdb.push({ mac, bridge_port: bp, if_index: portToIf.get(bp) ?? bp, status: 3 });
        }
      } catch {
        // Optional Q-BRIDGE fallback
      }
    }
    return { bridge_mac: bridgeMac, fdb };
  }

  public async collectLldpNeighbors(
    host?: string,
    version: '3' | '2c' = '2c'
  ): Promise<LldpNeighbor[]> {
    const d = version === '3' ? this.v3Dir : this.v2Dir;
    if (!d) return [];
    const h = host ?? this.s.switchHost;
    const [locDesc, remChassis, remPort, remName] = await Promise.all([
      this.safeWalkRows(version, d, h, OID_LLDP_LOC_PORT_DESC),
      this.safeWalkRows(version, d, h, OID_LLDP_REM_CHASSIS_ID, ['-Ox']),
      this.safeWalkRows(version, d, h, OID_LLDP_REM_PORT_ID),
      this.safeWalkRows(version, d, h, OID_LLDP_REM_SYS_NAME)
    ]);
    return parseLldpRemRows(locDesc, remChassis, remPort, remName);
  }

  public async probeHostSnmpv3(host: string): Promise<Record<string, unknown> | null> {
    if (!this.v3Dir) return null;
    const d = this.v3Dir;
    let sysDescr = '';
    try {
      sysDescr = unquote(
        await this.getOne('3', d, host, OID_SYS_DESCR, [], this.s.snmpDiscoveryTimeout, 0, this.discSem)
      );
    } catch {
      return null;
    }
    let uptimeSec: number | null = null;
    let cpuPct: number | null = null;
    let memUsedPct: number | null = null;
    let storage: StorageVolume[] = [];
    let storageUsedPct: number | null = null;

    try {
      uptimeSec = parseTimeticksSec(await this.getOne('3', d, host, OID_SYS_UPTIME, ['-Ot']));
    } catch {
      // Optional
    }
    try {
      const cpuRows = await this.walk('3', d, host, OID_HR_PROCESSOR_LOAD);
      const cpuVals = cpuRows.map(([, r]) => parseIntVal(r)).filter((v): v is number => v !== null);
      if (cpuVals.length > 0) {
        cpuPct = Math.round((cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length) * 10) / 10;
      }
    } catch {
      // Optional
    }
    try {
      const [stType, stDescr, stUnits, stSize, stUsed] = await Promise.all([
        this.walk('3', d, host, OID_HR_STORAGE_TYPE),
        this.walk('3', d, host, OID_HR_STORAGE_DESCR),
        this.walk('3', d, host, OID_HR_STORAGE_ALLOC_UNITS),
        this.walk('3', d, host, OID_HR_STORAGE_SIZE),
        this.walk('3', d, host, OID_HR_STORAGE_USED)
      ]);
      const parsed = parseHrStorage(stType, stDescr, stUnits, stSize, stUsed, true);
      memUsedPct = parsed.memUsedPct;
      storage = parsed.storage;
      storageUsedPct = parsed.storageUsedPct;
    } catch {
      // Optional
    }
    const sensors = await this.probeSensors('3', d, host);
    const sdLow = sysDescr.toLowerCase();
    if (sensors.hdd !== null || sdLow.includes('ts-') || sdLow.includes('qnap')) {
      const qVols = await this.probeQnapVolumes(d, host);
      if (qVols.length > 0) {
        storage = qVols;
        storageUsedPct = Math.max(...qVols.map((v) => v.used_pct));
      }
    }
    return {
      sys_descr: sysDescr || null,
      uptime_sec: uptimeSec,
      cpu_pct: cpuPct,
      mem_used_pct: memUsedPct,
      temp_c: sensors.temp_c,
      fan_rpm: sensors.fan_rpm,
      ...(sensors.hdd_temp_c !== null ? { hdd_temp_c: sensors.hdd_temp_c } : {}),
      ...(sensors.hdd !== null ? { hdd: sensors.hdd } : {}),
      ...(storage.length && storageUsedPct !== null
        ? { storage, storage_used_pct: storageUsedPct }
        : {})
    };
  }
}
