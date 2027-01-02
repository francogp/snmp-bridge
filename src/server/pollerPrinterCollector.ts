/**
 * Optional LAN SNMP printer collector (Printer-MIB + HR-MIB + IF-MIB + Brother 2435).
 * Runs with bounded concurrency, separate positive/negative backoff, and stop/delete guards.
 */
import { normalizeMac } from '../shared/mac.ts';
import {
  type HistorySeriesKey,
  type PrinterTelemetry,
  resolvePrinterTotalPages
} from '../shared/types.ts';
import type { NodeDeviceProtocol } from '../shared/vault.ts';
import { snmpPortFor, type Settings } from './config.ts';
import type { PrinterSampleRow } from './db.ts';
import { negBackoffSec, runWithConcurrency } from './pollerUtils.ts';
import {
  parsePrinterAuthProto,
  parsePrinterPrivProto,
  type PrinterSnmpCredential,
  resolvePrinterCredential
} from './printerConfig.ts';
import type { SnmpClient } from './snmpClient.ts';

export const MAX_PRINTER_MISSES = 3;
const PRINTER_FAIL_BACKOFF_SEC = 300;
const MS_PER_SECOND = 1000;

export interface PrinterDataEntry {
  readonly ip: string;
  readonly mac: string | null;
  readonly serial: string | null;
  readonly telemetry: PrinterTelemetry;
  readonly last_ok_ts: number;
  readonly miss_count: number;
  readonly error: string | null;
}

export interface PrinterCollectorState {
  readonly settings: Settings;
  readonly snmp: SnmpClient;
  readonly printerData: Map<string, PrinterDataEntry>;
  readonly printerBackoffUntil: Map<string, number>;
  readonly printerNegBackoffUntil: Map<string, number>;
  readonly printerNegFails: Map<string, number>;
  readonly deletedPrinterKeys: Set<string>;
  readonly candidateLanIps: readonly string[];
  readonly knownPrinterIps?: ReadonlySet<string>;
  readonly knownPrinterV3Ips?: ReadonlySet<string>;
  readonly isInLanCidrs: (ip: string) => boolean;
  readonly isStopped: () => boolean;
  readonly resolveMacByIp: (ip: string) => string | null;
  readonly onProtocolDiscovered?: (
    mac: string | null,
    ip: string,
    protocol: NodeDeviceProtocol
  ) => void;
  readonly onSamples: (rows: readonly PrinterSampleRow[]) => void;
  readonly nowSec?: number;
}

function buildPrinterSampleRow(
  deviceNodeId: string,
  telemetry: PrinterTelemetry
): PrinterSampleRow {
  const suppliesPct = new Map<HistorySeriesKey, number>();
  for (const s of telemetry.supplies) {
    if (s.level_pct !== null) suppliesPct.set(s.key, s.level_pct);
  }
  const totalPages = resolvePrinterTotalPages(telemetry);
  const colorPages = telemetry.brother?.pages_breakdown?.color ?? null;
  const bwPages = telemetry.brother?.pages_breakdown?.bw ?? null;
  const scanCount =
    telemetry.brother?.scan_counts?.flatbed ??
    telemetry.brother?.scan_counts?.adf_or_page_count ??
    null;
  const alertCount =
    telemetry.alerts.length +
    telemetry.error_flags.filter((f) => f !== 'offline').length +
    telemetry.covers.filter((c) => c.status === 'open' || c.status === 'interlockOpen').length;

  return {
    device: deviceNodeId,
    ts: telemetry.polled_at,
    hr_status: telemetry.hr_status,
    total_pages: totalPages,
    color_pages: colorPages,
    bw_pages: bwPages,
    scan_count: scanCount,
    supplies_json: JSON.stringify(Object.fromEntries(suppliesPct)),
    error_flags_json: JSON.stringify(telemetry.error_flags),
    alert_count: alertCount
  };
}

function recordNegativeBackoff(state: PrinterCollectorState, ip: string, nowSec: number): void {
  const fails = (state.printerNegFails.get(ip) ?? 0) + 1;
  state.printerNegFails.set(ip, fails);
  state.printerNegBackoffUntil.set(ip, nowSec + negBackoffSec(fails));
}

function resolveEffectivePrinterCredential(
  settings: Settings,
  targetsByHost: ReadonlyMap<string, PrinterSnmpCredential>,
  ip: string,
  preferV3Template: boolean
): { readonly cred: PrinterSnmpCredential; readonly allowV1Fallback: boolean } | null {
  const explicitCred = targetsByHost.get(ip) ?? settings.snmpCredentialOverrides.get(ip);
  if (explicitCred) {
    return { cred: explicitCred, allowV1Fallback: false };
  }
  if (
    preferV3Template &&
    settings.routerEnabled &&
    settings.routerSnmpUser &&
    settings.routerSnmpAuthPass &&
    settings.routerSnmpPrivPass
  ) {
    return {
      cred: {
        version: '3',
        user: settings.routerSnmpUser,
        authProto: parsePrinterAuthProto(settings.routerSnmpAuthProto),
        authPass: settings.routerSnmpAuthPass,
        privProto: parsePrinterPrivProto(settings.routerSnmpPrivProto),
        privPass: settings.routerSnmpPrivPass,
        port: snmpPortFor(settings, ip)
      },
      allowV1Fallback: false
    };
  }
  const fallback = resolvePrinterCredential(targetsByHost, settings.printerSnmpCommunity, ip);
  if (!fallback) return null;
  return { cred: fallback, allowV1Fallback: fallback.version === '2c' };
}

function handlePrinterMiss(
  state: PrinterCollectorState,
  ip: string,
  prev: PrinterDataEntry | undefined,
  isExplicit: boolean,
  nowSec: number,
  reason = 'unreachable'
): { changed: boolean; lastError: string | null } {
  if (!prev && !isExplicit) {
    if (state.knownPrinterIps?.has(ip)) {
      state.printerNegBackoffUntil.set(ip, nowSec + PRINTER_FAIL_BACKOFF_SEC);
    } else {
      recordNegativeBackoff(state, ip, nowSec);
    }
    return { changed: false, lastError: null };
  }
  const nextMiss = (prev?.miss_count ?? 0) + 1;
  state.printerBackoffUntil.set(ip, nowSec + PRINTER_FAIL_BACKOFF_SEC);
  let changed = false;
  if (nextMiss >= MAX_PRINTER_MISSES) {
    if (prev) {
      state.printerData.delete(ip);
      changed = true;
    }
    state.snmp.evictPrinterVersionCache(ip);
  } else if (prev) {
    state.printerData.set(ip, { ...prev, miss_count: nextMiss, error: reason });
  }
  return { changed, lastError: `${ip}: ${reason}` };
}

function isDeletedTarget(
  deletedKeys: ReadonlySet<string>,
  ip: string,
  mac: string | null
): boolean {
  if (deletedKeys.has(ip)) return true;
  if (mac && (deletedKeys.has(mac) || deletedKeys.has(`dev:${mac}`))) return true;
  return false;
}

export interface CollectPrintersResult {
  readonly onlineCount: number;
  readonly totalCount: number;
  readonly collectedAt: number;
  readonly lastError: string | null;
  readonly changed: boolean;
  readonly samplesWritten: number;
}

async function pollSinglePrinterHost(
  state: PrinterCollectorState,
  ip: string,
  targetsByHost: ReadonlyMap<string, Settings['printerTargets'][number]['credential']>,
  explicitSet: ReadonlySet<string>,
  nowSec: number,
  samples: PrinterSampleRow[]
): Promise<{ changed: boolean; lastError: string | null }> {
  if (state.isStopped()) return { changed: false, lastError: null };
  const resolvedCred = resolveEffectivePrinterCredential(
    state.settings,
    targetsByHost,
    ip,
    Boolean(state.knownPrinterV3Ips?.has(ip))
  );
  if (!resolvedCred) return { changed: false, lastError: null };
  const { cred, allowV1Fallback } = resolvedCred;
  const isExplicit = explicitSet.has(ip);
  const prev = state.printerData.get(ip);

  try {
    const res = await state.snmp.collectPrinter(ip, cred, allowV1Fallback);
    if (state.isStopped()) return { changed: false, lastError: null };
    if (!res) return handlePrinterMiss(state, ip, prev, isExplicit, nowSec);

    const resolvedMac = normalizeMac(state.resolveMacByIp(ip)) ?? normalizeMac(res.mac);
    if (isDeletedTarget(state.deletedPrinterKeys, ip, resolvedMac)) {
      return { changed: false, lastError: null };
    }
    const proto: NodeDeviceProtocol =
      cred.version === '3' ? 'snmp_v3' : cred.version === '1' ? 'snmp_v1' : 'snmp_v2c';
    state.onProtocolDiscovered?.(resolvedMac, ip, proto);

    const identityChanged =
      prev !== undefined &&
      ((resolvedMac && prev.mac && resolvedMac !== prev.mac) ||
        (res.telemetry.serial_number &&
          prev.serial &&
          res.telemetry.serial_number !== prev.serial));
    if (identityChanged) {
      state.snmp.evictPrinterVersionCache(ip);
    }

    const nextEntry: PrinterDataEntry = {
      ip,
      mac: resolvedMac ?? (identityChanged ? null : (prev?.mac ?? null)),
      serial: res.telemetry.serial_number,
      telemetry: res.telemetry,
      last_ok_ts: nowSec,
      miss_count: 0,
      error: null
    };
    state.printerData.set(ip, nextEntry);
    state.printerBackoffUntil.delete(ip);
    state.printerNegBackoffUntil.delete(ip);
    state.printerNegFails.delete(ip);
    if (nextEntry.mac) {
      samples.push(buildPrinterSampleRow(`dev:${nextEntry.mac}`, res.telemetry));
    }
    return { changed: true, lastError: null };
  } catch (err) {
    if (state.isStopped()) return { changed: false, lastError: null };
    const msg = err instanceof Error ? err.message : 'printer poll error';
    return handlePrinterMiss(state, ip, prev, isExplicit, nowSec, msg);
  }
}

function collectDuePrinterIps(
  state: PrinterCollectorState,
  explicitSet: ReadonlySet<string>,
  nowSec: number
): string[] {
  const candidateSet = new Set<string>(explicitSet);
  const addIfInLan = (ips: Iterable<string>, filter?: (ip: string) => boolean): void => {
    for (const ip of ips) {
      if (state.isInLanCidrs(ip) && (!filter || filter(ip))) candidateSet.add(ip);
    }
  };
  addIfInLan(state.printerData.keys());
  if (state.settings.printerSnmpCommunity) {
    addIfInLan(state.candidateLanIps);
  } else if (state.settings.snmpCredentialOverrides.size > 0) {
    addIfInLan(state.candidateLanIps, (ip) => state.settings.snmpCredentialOverrides.has(ip));
  }
  addIfInLan(state.knownPrinterIps ?? []);

  const dueIps: string[] = [];
  for (const ip of candidateSet) {
    if (isDeletedTarget(state.deletedPrinterKeys, ip, state.resolveMacByIp(ip))) continue;
    const isKnown = state.printerData.has(ip) || explicitSet.has(ip);
    const backoffUntil = isKnown
      ? (state.printerBackoffUntil.get(ip) ?? 0)
      : (state.printerNegBackoffUntil.get(ip) ?? 0);
    if (nowSec < backoffUntil) continue;
    dueIps.push(ip);
  }
  return dueIps;
}

export async function collectAllPrinters(
  state: PrinterCollectorState
): Promise<CollectPrintersResult> {
  const nowSec =
    state.nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  if (!state.settings.printerEnabled) {
    return {
      onlineCount: 0,
      totalCount: 0,
      collectedAt: nowSec,
      lastError: null,
      changed: false,
      samplesWritten: 0
    };
  }

  const targetsByHost = new Map(state.settings.printerTargets.map((t) => [t.host, t.credential]));
  const explicitSet = new Set<string>([...state.settings.printerHosts, ...targetsByHost.keys()]);
  const dueIps = collectDuePrinterIps(state, explicitSet, nowSec);

  const samples: PrinterSampleRow[] = [];
  let changed = false;
  let lastError: string | null = null;

  await runWithConcurrency(dueIps, state.settings.snmpDiscoveryConcurrency, async (ip) => {
    const outcome = await pollSinglePrinterHost(
      state,
      ip,
      targetsByHost,
      explicitSet,
      nowSec,
      samples
    );
    if (outcome.changed) changed = true;
    if (outcome.lastError !== null) lastError = outcome.lastError;
  });

  if (!state.isStopped() && samples.length > 0) {
    state.onSamples(samples);
  }

  let onlineCount = 0;
  for (const e of state.printerData.values()) {
    if (e.miss_count < MAX_PRINTER_MISSES) onlineCount += 1;
  }
  const totalCount = Math.max(state.printerData.size, explicitSet.size);

  return {
    onlineCount,
    totalCount,
    collectedAt: nowSec,
    lastError,
    changed,
    samplesWritten: state.isStopped() ? 0 : samples.length
  };
}
