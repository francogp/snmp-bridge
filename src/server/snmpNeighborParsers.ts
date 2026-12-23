/**
 * Pure parsers for LLDP remote neighbors and MikroTik Simple Queue SNMP tables.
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
import { parseIntVal, unquote } from './snmpScalarParsers.ts';
import { oidTail } from './snmpTableParsers.ts';
import type { KvRow, LldpNeighbor, SnmpQueueMetric } from './snmpTypes.ts';

const MIN_LLDP_PARTS = 4;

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
  return Array.from(byName.values());
}
