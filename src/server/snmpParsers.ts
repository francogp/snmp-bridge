/**
 * Pure parsers and type definitions for net-snmp table and scalar outputs.
 */
import { normalizeMac } from '../shared/mac.ts';
import {
  OID_MT_QUEUE_SIMPLE_BYTES_IN,
  OID_MT_QUEUE_SIMPLE_BYTES_OUT,
  OID_MT_QUEUE_SIMPLE_NAME,
  OID_MT_QUEUE_SIMPLE_PACKETS_IN,
  OID_MT_QUEUE_SIMPLE_PACKETS_OUT,
  OID_MT_QUEUE_SIMPLE_QUEUES_IN,
  OID_MT_QUEUE_SIMPLE_QUEUES_OUT
} from './snmpOids.ts';
import type { DeviceCapabilities, KvRow, LldpNeighbor, SnmpQueueMetric } from './snmpTypes.ts';

const SNMP_SENTINELS = [
  'no such object',
  'no such instance',
  'no more variables left',
  'end of mib'
] as const;

const PHYS_PORT_RE = /^(?:gi|fa|te|eth|ether|wlan|sfp\+?|port)\d+|^1\/\d+/i;
const MODEL_COPPER_SFP_RE = /(\d+)(?:G|P|C)-(\d+)S/i;
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_MINUTE = 60;
const HUNDREDTHS_PER_UNIT = 100;
const MIN_SORT_FALLBACK = 999;
const KB_UNIT = 1024;
const MIN_LLDP_PARTS = 4;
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
      phys = ifIndex <= sfpCount ? `SFP${String(ifIndex)}` : `Port${String(ifIndex - sfpCount)}`;
    } else {
      phys =
        ifIndex <= copperCount ? `Port${String(ifIndex)}` : `SFP${String(ifIndex - copperCount)}`;
    }
  }
  const display = rawLabel.toLowerCase() === phys.toLowerCase() ? phys : `${phys} (${rawLabel})`;
  return [phys, rawLabel, display];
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

function parseLldpIdx3(oid: string): readonly [string, number] | null {
  const parts = oid.split('.');
  if (parts.length < MIN_LLDP_PARTS) return null;
  const p3 = parts.at(-3);
  const p2 = parts.at(-2);
  const p1 = parts.at(-1);
  if (!p3 || !p2 || !p1 || !/^\d+$/.test(p2)) return null;
  return [`${p3}.${p2}.${p1}`, Number.parseInt(p2, 10)];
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
    const p = parseLldpIdx3(k);
    if (p) ensure(p[0], p[1]).rem_chassis_mac = normalizeMac(raw);
  }
  for (const [k, raw] of remPortRows) {
    const p = parseLldpIdx3(k);
    if (p) ensure(p[0], p[1]).rem_port_id = unquote(raw);
  }
  for (const [k, raw] of remNameRows) {
    const p = parseLldpIdx3(k);
    if (p) ensure(p[0], p[1]).rem_sys_name = unquote(raw);
  }

  return [...entries.values()].filter((e) => Boolean(e.rem_chassis_mac || e.rem_sys_name));
}

function matchOidPrefix(oid: string, prefix: string): string | null {
  const normOid = oid.startsWith('.') ? oid : `.${oid}`;
  const fullPrefix = `${prefix}.`;
  return normOid.startsWith(fullPrefix) ? normOid.slice(fullPrefix.length) : null;
}

export function parseSimpleQueues(rows: readonly KvRow[]): SnmpQueueMetric[] {
  const names = new Map<string, string>();
  const bytesIn = new Map<string, number | null>();
  const bytesOut = new Map<string, number | null>();
  const packetsIn = new Map<string, number | null>();
  const packetsOut = new Map<string, number | null>();
  const queuesIn = new Map<string, number | null>();
  const queuesOut = new Map<string, number | null>();
  const numericCols: ReadonlyArray<readonly [string, Map<string, number | null>]> = [
    [OID_MT_QUEUE_SIMPLE_BYTES_IN, bytesIn],
    [OID_MT_QUEUE_SIMPLE_BYTES_OUT, bytesOut],
    [OID_MT_QUEUE_SIMPLE_PACKETS_IN, packetsIn],
    [OID_MT_QUEUE_SIMPLE_PACKETS_OUT, packetsOut],
    [OID_MT_QUEUE_SIMPLE_QUEUES_IN, queuesIn],
    [OID_MT_QUEUE_SIMPLE_QUEUES_OUT, queuesOut]
  ];

  for (const [k, raw] of rows) {
    const nameIdx = matchOidPrefix(k, OID_MT_QUEUE_SIMPLE_NAME);
    if (nameIdx !== null) {
      const name = unquote(raw).trim();
      if (name) names.set(nameIdx, name);
      continue;
    }
    for (const [prefix, target] of numericCols) {
      const idx = matchOidPrefix(k, prefix);
      if (idx !== null) {
        target.set(idx, parseIntVal(raw));
        break;
      }
    }
  }

  const byName = new Map<string, SnmpQueueMetric>();
  for (const [idx, name] of names) {
    byName.set(name, {
      name,
      bytes_in: bytesIn.get(idx) ?? null,
      bytes_out: bytesOut.get(idx) ?? null,
      packets_in: packetsIn.get(idx) ?? null,
      packets_out: packetsOut.get(idx) ?? null,
      queues_in: queuesIn.get(idx) ?? null,
      queues_out: queuesOut.get(idx) ?? null
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
