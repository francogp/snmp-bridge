/**
 * Pure read-only SQLite history queries shared between MetricsDB and historyWorker.ts.
 * Supports adaptive bucketing and gap-free unified reads across raw and hourly rollup tables.
 */
import { createHash } from 'node:crypto';
import type { Database } from 'node:sqlite';

import { numOrNull } from '../shared/format.ts';
import { asText } from '../shared/normalize.ts';
import {
  type HistoryPayload,
  type HistorySeriesKey,
  isPrinterHrStatus,
  type PrinterHistoryPoint
} from '../shared/types.ts';

export const RAW_RETENTION_DAYS = 7;
export const SECONDS_PER_HOUR = 3_600;
export const SECONDS_PER_DAY = 86_400;
const BUCKET_SHORT_SEC = 300;
const BUCKET_MEDIUM_SEC = 1_800;
const BUCKET_LONG_SEC = 3_600;
const BUCKET_DAILY_SEC = 86_400;
const SHORT_RANGE_HOURS = 24;
const RAW_RANGE_HOURS = RAW_RETENTION_DAYS * 24;
const DAILY_PRINTER_RANGE_HOURS = 720;

export interface HistorySampleRouter {
  readonly ts: number;
  readonly cpu_pct_avg: number | null;
  readonly cpu_pct_max: number | null;
  readonly mem_used_pct_avg: number | null;
  readonly temp_c_avg: number | null;
  readonly temp_c_max: number | null;
}

export interface HistorySampleWan {
  readonly ts: number;
  readonly rx_mbps_avg: number | null;
  readonly tx_mbps_avg: number | null;
  readonly rx_mbps_max: number | null;
  readonly tx_mbps_max: number | null;
  readonly in_err_rate_avg: number | null;
  readonly out_err_rate_avg: number | null;
  readonly rx_dbm_avg: number | null;
  readonly tx_dbm_avg: number | null;
  readonly sfp_temp_c_avg: number | null;
}

export interface HistorySamplePort {
  readonly ts: number;
  readonly rx_mbps_avg: number | null;
  readonly tx_mbps_avg: number | null;
  readonly in_err_rate_avg: number | null;
  readonly out_err_rate_avg: number | null;
  readonly rx_dbm_avg: number | null;
  readonly tx_dbm_avg: number | null;
  readonly sfp_temp_c_avg: number | null;
}

export interface DbHistoryPayload {
  readonly bucket_seconds: number;
  readonly hours: number;
  readonly router: HistorySampleRouter[];
  readonly wans: Map<string, HistorySampleWan[]>;
  readonly devices: Map<string, HistorySampleRouter[]>;
  readonly switch_ports: Map<string, HistorySamplePort[]>;
  readonly printers: Map<string, PrinterHistoryPoint[]>;
}

export interface HistoryFormatInput {
  readonly hours: number;
  readonly nowSec: number;
  readonly routerDevice: string;
  readonly switchDevice: string;
  readonly switchName: string;
  readonly wanIfaces: readonly string[];
  readonly switchIds: readonly string[];
  readonly switchPortLabels: ReadonlyArray<readonly [string, string]>;
  readonly allSwitchPortLabels: ReadonlyArray<
    readonly [string, ReadonlyArray<readonly [string, string]>]
  >;
  readonly deviceDisplayNames: ReadonlyArray<readonly [string, string]>;
  readonly printerLabels?: ReadonlyArray<readonly [string, string]>;
}

function resolveHistoryBucketSeconds(hours: number): number {
  if (hours <= SHORT_RANGE_HOURS) return BUCKET_SHORT_SEC;
  if (hours <= RAW_RANGE_HOURS) return BUCKET_MEDIUM_SEC;
  return BUCKET_LONG_SEC;
}

function makeEnsureTsMap<T>(outer: Map<string, Map<number, T>>): (key: string) => Map<number, T> {
  return (key: string): Map<number, T> => {
    let map = outer.get(key);
    if (!map) {
      map = new Map<number, T>();
      outer.set(key, map);
    }
    return map;
  };
}

function mapMetricRow<T>(r: Record<string, unknown>, fields: readonly string[]): T {
  const out: Record<string, unknown> = { ts: Number(r.bts ?? r.ts_hour ?? 0) };
  for (const field of fields) {
    out[field] = numOrNull(r[field]);
  }
  return out as T;
}

const ROUTER_METRIC_FIELDS = [
  'cpu_pct_avg',
  'cpu_pct_max',
  'mem_used_pct_avg',
  'temp_c_avg',
  'temp_c_max'
] as const;

const WAN_METRIC_FIELDS = [
  'rx_mbps_avg',
  'tx_mbps_avg',
  'rx_mbps_max',
  'tx_mbps_max',
  'in_err_rate_avg',
  'out_err_rate_avg',
  'rx_dbm_avg',
  'tx_dbm_avg',
  'sfp_temp_c_avg'
] as const;

const PORT_METRIC_FIELDS = [
  'rx_mbps_avg',
  'tx_mbps_avg',
  'in_err_rate_avg',
  'out_err_rate_avg',
  'rx_dbm_avg',
  'tx_dbm_avg',
  'sfp_temp_c_avg'
] as const;

function mapRouterRow(r: Record<string, unknown>): HistorySampleRouter {
  return mapMetricRow<HistorySampleRouter>(r, ROUTER_METRIC_FIELDS);
}

function mapWanRow(r: Record<string, unknown>): HistorySampleWan {
  return mapMetricRow<HistorySampleWan>(r, WAN_METRIC_FIELDS);
}

function sortSeriesByTs<T extends { readonly ts: number }>(map: ReadonlyMap<number, T>): T[] {
  return [...map.values()].sort((a, b) => a.ts - b.ts);
}

function queryRouterSeries(
  db: Database,
  since: number,
  bucketSec: number,
  useHourly: boolean
): HistorySampleRouter[] {
  const byTs = new Map<number, HistorySampleRouter>();
  if (useHourly) {
    const hourlyRows = db
      .prepare(
        `SELECT ts_hour AS bts, cpu_pct_avg, cpu_pct_max, mem_used_pct_avg, temp_c_avg, temp_c_max
         FROM router_samples_hourly
         WHERE ts_hour >= ?
         ORDER BY ts_hour ASC`
      )
      .all(since) as Array<Record<string, unknown>>;
    for (const r of hourlyRows) {
      const sample = mapRouterRow(r);
      byTs.set(sample.ts, sample);
    }
  }
  const rawRows = db
    .prepare(
      `SELECT (ts - (ts % ?)) AS bts,
              ROUND(AVG(cpu_pct), 2) AS cpu_pct_avg,
              ROUND(MAX(cpu_pct), 2) AS cpu_pct_max,
              ROUND(AVG(mem_used_pct), 2) AS mem_used_pct_avg,
              ROUND(AVG(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_avg,
              ROUND(MAX(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_max
       FROM router_samples
       WHERE ts >= ?
       GROUP BY bts
       ORDER BY bts ASC`
    )
    .all(bucketSec, since) as Array<Record<string, unknown>>;
  for (const r of rawRows) {
    const sample = mapRouterRow(r);
    byTs.set(sample.ts, sample);
  }
  return sortSeriesByTs(byTs);
}

function queryWanSeries(
  db: Database,
  since: number,
  bucketSec: number,
  useHourly: boolean,
  routerDevice: string,
  wanIfaces: readonly string[]
): Map<string, HistorySampleWan[]> {
  const out = new Map<string, HistorySampleWan[]>();
  if (wanIfaces.length === 0) return out;
  const byIface = new Map<string, Map<number, HistorySampleWan>>();
  for (const ifName of wanIfaces) {
    out.set(ifName, []);
    byIface.set(ifName, new Map<number, HistorySampleWan>());
  }
  const placeholders = wanIfaces.map(() => '?').join(', ');
  if (useHourly) {
    const hourlyRows = db
      .prepare(
        `SELECT if_name, ts_hour AS bts, rx_mbps_avg, tx_mbps_avg, rx_mbps_max, tx_mbps_max,
                in_err_rate_avg, out_err_rate_avg, rx_dbm_avg, tx_dbm_avg, sfp_temp_c_avg
         FROM interface_samples_hourly
         WHERE device = ? AND if_name IN (${placeholders}) AND ts_hour >= ?
         ORDER BY if_name ASC, ts_hour ASC`
      )
      .all(routerDevice, ...wanIfaces, since) as Array<Record<string, unknown>>;
    for (const r of hourlyRows) {
      const target = byIface.get(asText(r.if_name));
      if (!target) continue;
      const sample = mapWanRow(r);
      target.set(sample.ts, sample);
    }
  }
  const rawRows = db
    .prepare(
      `SELECT if_name,
              (ts - (ts % ?)) AS bts,
              ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
              ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg,
              ROUND(MAX(rx_mbps), 2) AS rx_mbps_max,
              ROUND(MAX(tx_mbps), 2) AS tx_mbps_max,
              ROUND(AVG(in_err_rate), 2) AS in_err_rate_avg,
              ROUND(AVG(out_err_rate), 2) AS out_err_rate_avg,
              ROUND(AVG(rx_dbm), 2) AS rx_dbm_avg,
              ROUND(AVG(tx_dbm), 2) AS tx_dbm_avg,
              ROUND(AVG(sfp_temp_c), 2) AS sfp_temp_c_avg
       FROM interface_samples
       WHERE device = ? AND if_name IN (${placeholders}) AND ts >= ?
       GROUP BY if_name, bts
       ORDER BY if_name ASC, bts ASC`
    )
    .all(bucketSec, routerDevice, ...wanIfaces, since) as Array<Record<string, unknown>>;
  for (const r of rawRows) {
    const target = byIface.get(asText(r.if_name));
    if (!target) continue;
    const sample = mapWanRow(r);
    target.set(sample.ts, sample);
  }
  for (const [ifName, map] of byIface) {
    out.set(ifName, sortSeriesByTs(map));
  }
  return out;
}

function queryDeviceSeries(
  db: Database,
  since: number,
  bucketSec: number,
  useHourly: boolean
): Map<string, HistorySampleRouter[]> {
  const byDev = new Map<string, Map<number, HistorySampleRouter>>();
  const ensure = makeEnsureTsMap(byDev);
  if (useHourly) {
    const hourlyRows = db
      .prepare(
        `SELECT device, ts_hour AS bts, cpu_pct_avg, cpu_pct_max, mem_used_pct_avg, temp_c_avg, temp_c_max
         FROM device_samples_hourly
         WHERE ts_hour >= ?
         ORDER BY device ASC, ts_hour ASC`
      )
      .all(since) as Array<Record<string, unknown>>;
    for (const r of hourlyRows) {
      const sample = mapRouterRow(r);
      ensure(asText(r.device)).set(sample.ts, sample);
    }
  }
  const rawRows = db
    .prepare(
      `SELECT device,
              (ts - (ts % ?)) AS bts,
              ROUND(AVG(cpu_pct), 2) AS cpu_pct_avg,
              ROUND(MAX(cpu_pct), 2) AS cpu_pct_max,
              ROUND(AVG(mem_used_pct), 2) AS mem_used_pct_avg,
              ROUND(AVG(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_avg,
              ROUND(MAX(CASE WHEN temp_c > 0 THEN temp_c END), 1) AS temp_c_max
       FROM device_samples
       WHERE ts >= ?
       GROUP BY device, bts
       ORDER BY device ASC, bts ASC`
    )
    .all(bucketSec, since) as Array<Record<string, unknown>>;
  for (const r of rawRows) {
    const sample = mapRouterRow(r);
    ensure(asText(r.device)).set(sample.ts, sample);
  }
  const out = new Map<string, HistorySampleRouter[]>();
  for (const [dev, map] of byDev) {
    out.set(dev, sortSeriesByTs(map));
  }
  return out;
}

function appendPortRows(
  rows: ReadonlyArray<Record<string, unknown>>,
  ensure: (ifName: string) => Map<number, HistorySamplePort>
): void {
  for (const r of rows) {
    const sample = mapMetricRow<HistorySamplePort>(r, PORT_METRIC_FIELDS);
    ensure(asText(r.if_name)).set(sample.ts, sample);
  }
}

function querySwitchPortsSingle(
  db: Database,
  since: number,
  bucketSec: number,
  useHourly: boolean,
  switchDevice: string
): Map<string, HistorySamplePort[]> {
  const byPort = new Map<string, Map<number, HistorySamplePort>>();
  const ensure = makeEnsureTsMap(byPort);
  if (useHourly) {
    const hourlyRows = db
      .prepare(
        `SELECT if_name, ts_hour AS bts, rx_mbps_avg, tx_mbps_avg,
                in_err_rate_avg, out_err_rate_avg, rx_dbm_avg, tx_dbm_avg, sfp_temp_c_avg
         FROM interface_samples_hourly
         WHERE device = ? AND ts_hour >= ?
         ORDER BY if_name ASC, ts_hour ASC`
      )
      .all(switchDevice, since) as Array<Record<string, unknown>>;
    appendPortRows(hourlyRows, ensure);
  }
  const rawRows = db
    .prepare(
      `SELECT if_name,
              (ts - (ts % ?)) AS bts,
              ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
              ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg,
              ROUND(AVG(in_err_rate), 2) AS in_err_rate_avg,
              ROUND(AVG(out_err_rate), 2) AS out_err_rate_avg,
              ROUND(AVG(rx_dbm), 2) AS rx_dbm_avg,
              ROUND(AVG(tx_dbm), 2) AS tx_dbm_avg,
              ROUND(AVG(sfp_temp_c), 2) AS sfp_temp_c_avg
       FROM interface_samples
       WHERE device = ? AND ts >= ?
       GROUP BY if_name, bts
       ORDER BY if_name ASC, bts ASC`
    )
    .all(bucketSec, switchDevice, since) as Array<Record<string, unknown>>;
  appendPortRows(rawRows, ensure);
  const out = new Map<string, HistorySamplePort[]>();
  for (const [ifName, map] of byPort) {
    out.set(ifName, sortSeriesByTs(map));
  }
  return out;
}

function parseSuppliesJson(raw: unknown): Readonly<Record<HistorySeriesKey, number>> {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Corrupt printer_samples.supplies_json: expected JSON object');
  }
  const out = new Map<HistorySeriesKey, number>();
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'number' && Number.isFinite(v)) out.set(k, v);
  }
  return Object.fromEntries(out);
}

function queryPrinterSeries(
  db: Database,
  since: number,
  hours: number
): Map<string, PrinterHistoryPoint[]> {
  const printerBucketSec =
    hours > DAILY_PRINTER_RANGE_HOURS ? BUCKET_DAILY_SEC : resolveHistoryBucketSeconds(hours);
  const rows = db
    .prepare(
      `WITH agg AS (
         SELECT device, (ts - (ts % ?)) AS bts,
           MAX(ts) AS max_ts,
           MAX(total_pages) AS total_pages,
           MAX(color_pages) AS color_pages,
           MAX(bw_pages) AS bw_pages,
           MAX(scan_count) AS scan_count,
           MAX(alert_count) AS alert_count
         FROM printer_samples WHERE ts >= ?
         GROUP BY device, bts
       )
       SELECT a.device, a.bts AS ts, p.hr_status,
         a.total_pages, a.color_pages, a.bw_pages, a.scan_count, p.supplies_json, a.alert_count
       FROM agg a
       JOIN printer_samples p ON p.device = a.device AND p.ts = a.max_ts
       ORDER BY a.device, a.bts`
    )
    .all(printerBucketSec, since) as Array<Record<string, unknown>>;

  const out = new Map<string, PrinterHistoryPoint[]>();
  for (const r of rows) {
    const device = asText(r.device);
    if (!device) continue;
    let list = out.get(device);
    if (!list) {
      list = [];
      out.set(device, list);
    }
    list.push({
      ts: Number(r.ts),
      hr_status: isPrinterHrStatus(r.hr_status) ? r.hr_status : null,
      total_pages: numOrNull(r.total_pages),
      color_pages: numOrNull(r.color_pages),
      bw_pages: numOrNull(r.bw_pages),
      scan_count: numOrNull(r.scan_count),
      supplies_pct: parseSuppliesJson(r.supplies_json),
      alert_count: Number(r.alert_count ?? 0)
    });
  }
  return out;
}

export function queryHistory(
  db: Database,
  hours: number,
  wanIfaces: readonly string[],
  routerDevice = 'router',
  switchDevice = 'switch',
  nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
): DbHistoryPayload {
  const bucketSec = resolveHistoryBucketSeconds(hours);
  const useHourly = hours > RAW_RANGE_HOURS;
  const since = nowSec - hours * SECONDS_PER_HOUR;

  return {
    bucket_seconds: bucketSec,
    hours,
    router: queryRouterSeries(db, since, bucketSec, useHourly),
    wans: queryWanSeries(db, since, bucketSec, useHourly, routerDevice, wanIfaces),
    devices: queryDeviceSeries(db, since, bucketSec, useHourly),
    switch_ports: querySwitchPortsSingle(db, since, bucketSec, useHourly, switchDevice),
    printers: queryPrinterSeries(db, since, hours)
  };
}

function querySwitchPortHistoryAll(
  db: Database,
  hours: number,
  deviceIds: readonly string[],
  nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000)
): Map<string, Map<string, HistorySamplePort[]>> {
  const out = new Map<string, Map<string, HistorySamplePort[]>>();
  if (!deviceIds.length) return out;
  const bucketSec = resolveHistoryBucketSeconds(hours);
  const useHourly = hours > RAW_RANGE_HOURS;
  const since = nowSec - hours * SECONDS_PER_HOUR;
  const placeholders = deviceIds.map(() => '?').join(', ');

  const activeKeys = new Set<string>();
  const grouped = new Map<string, Map<number, HistorySamplePort>>();
  const recordRow = (r: Record<string, unknown>): void => {
    const dev = asText(r.device);
    const ifName = asText(r.if_name);
    const sample = mapMetricRow<HistorySamplePort>(r, PORT_METRIC_FIELDS);
    const key = `${dev}\u0000${ifName}`;
    if (
      (sample.rx_mbps_avg ?? 0) > 0 ||
      (sample.tx_mbps_avg ?? 0) > 0 ||
      (sample.in_err_rate_avg ?? 0) > 0 ||
      (sample.out_err_rate_avg ?? 0) > 0 ||
      sample.rx_dbm_avg !== null ||
      sample.tx_dbm_avg !== null ||
      sample.sfp_temp_c_avg !== null
    ) {
      activeKeys.add(key);
    }
    let map = grouped.get(key);
    if (!map) {
      map = new Map<number, HistorySamplePort>();
      grouped.set(key, map);
    }
    map.set(sample.ts, sample);
  };

  if (useHourly) {
    const hourlyRows = db
      .prepare(
        `SELECT device, if_name, ts_hour AS bts, rx_mbps_avg, tx_mbps_avg,
                in_err_rate_avg, out_err_rate_avg, rx_dbm_avg, tx_dbm_avg, sfp_temp_c_avg
         FROM interface_samples_hourly
         WHERE device IN (${placeholders}) AND ts_hour >= ?
         ORDER BY device ASC, if_name ASC, ts_hour ASC`
      )
      .all(...deviceIds, since) as Array<Record<string, unknown>>;
    for (const r of hourlyRows) recordRow(r);
  }

  const rawRows = db
    .prepare(
      `SELECT device,
              if_name,
              (ts - (ts % ?)) AS bts,
              ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
              ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg,
              ROUND(AVG(in_err_rate), 2) AS in_err_rate_avg,
              ROUND(AVG(out_err_rate), 2) AS out_err_rate_avg,
              ROUND(AVG(rx_dbm), 2) AS rx_dbm_avg,
              ROUND(AVG(tx_dbm), 2) AS tx_dbm_avg,
              ROUND(AVG(sfp_temp_c), 2) AS sfp_temp_c_avg
       FROM interface_samples
       WHERE device IN (${placeholders}) AND ts >= ?
       GROUP BY device, if_name, bts
       ORDER BY device ASC, if_name ASC, bts ASC`
    )
    .all(bucketSec, ...deviceIds, since) as Array<Record<string, unknown>>;
  for (const r of rawRows) recordRow(r);

  for (const [key, map] of grouped) {
    if (!activeKeys.has(key)) continue;
    const sepIdx = key.indexOf('\u0000');
    const dev = key.slice(0, sepIdx);
    const ifName = key.slice(sepIdx + 1);
    let devMap = out.get(dev);
    if (!devMap) {
      devMap = new Map<string, HistorySamplePort[]>();
      out.set(dev, devMap);
    }
    devMap.set(ifName, sortSeriesByTs(map));
  }
  return out;
}

function makeUniqueKeyAssigner(): (base: string, rawKey: string) => string {
  const seen = new Map<string, number>();
  return (base: string, rawKey: string): string => {
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} (${rawKey})`;
  };
}

const ETAG_HEX_LEN = 16;

export function computeHistoryEtag(raw: Buffer): string {
  return `"${createHash('sha256').update(raw).digest('hex').slice(0, ETAG_HEX_LEN)}"`;
}

export function buildFormattedHistoryPayload(
  db: Database,
  input: HistoryFormatInput
): HistoryPayload {
  const raw = queryHistory(
    db,
    input.hours,
    input.wanIfaces,
    input.routerDevice,
    input.switchDevice,
    input.nowSec
  );
  const labels = new Map<string, string>(input.switchPortLabels);
  const switchPorts = new Map<string, HistorySamplePort[]>();
  const hasLabels = labels.size > 0;
  for (const [portKey, samples] of raw.switch_ports) {
    if (hasLabels) {
      const display = labels.get(portKey);
      if (display) switchPorts.set(display, samples);
    } else {
      switchPorts.set(portKey, samples);
    }
  }

  const displayNames = new Map<string, string>(input.deviceDisplayNames);
  const nextDevKey = makeUniqueKeyAssigner();
  const devices = new Map<string, HistorySampleRouter[]>();
  for (const [devKey, samples] of raw.devices) {
    devices.set(nextDevKey(displayNames.get(devKey) ?? devKey, devKey), samples);
  }

  const allPortHistory = querySwitchPortHistoryAll(db, input.hours, input.switchIds, input.nowSec);
  const allPortLabels = new Map<string, Map<string, string>>();
  for (const [swId, entries] of input.allSwitchPortLabels) {
    allPortLabels.set(swId, new Map<string, string>(entries));
  }
  const nextSwKey = makeUniqueKeyAssigner();
  const switchPortsByDevice = new Map<string, Record<HistorySeriesKey, HistorySamplePort[]>>();
  for (const [swId, portsMap] of allPortHistory) {
    const swName = nextSwKey(displayNames.get(swId) ?? swId, swId);
    const swLabels = allPortLabels.get(swId);
    const outPorts = new Map<string, HistorySamplePort[]>();
    for (const [portKey, samples] of portsMap) {
      const display = swLabels?.get(portKey) ?? portKey;
      outPorts.set(display, samples);
    }
    if (outPorts.size > 0) {
      switchPortsByDevice.set(swName, Object.fromEntries(outPorts));
    }
  }

  const printerLabels = new Map<string, string>(input.printerLabels ?? []);
  const printersOut = new Map<
    HistorySeriesKey,
    { label: string; points: readonly PrinterHistoryPoint[] }
  >();
  for (const [devKey, points] of raw.printers) {
    printersOut.set(devKey, {
      label: printerLabels.get(devKey) ?? devKey,
      points
    });
  }

  return {
    bucket_seconds: raw.bucket_seconds,
    hours: raw.hours,
    router: raw.router,
    wans: Object.fromEntries(raw.wans),
    devices: Object.fromEntries(devices),
    switch_ports: Object.fromEntries(switchPorts),
    switch_ports_by_device: Object.fromEntries(switchPortsByDevice),
    switch_name: input.switchName,
    ...(printersOut.size > 0 ? { printers: Object.fromEntries(printersOut) } : {})
  };
}
