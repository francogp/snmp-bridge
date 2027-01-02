/**
 * Pure zero-overhead detectors for SNMP sysName drift, managed device identity
 * spoofing (bridge MAC / engine ID mismatch), and access-port MAC cloning/flapping.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { SecurityAnomalyEvent } from '../shared/securityAnomalies.ts';
import type { DbNodeIdentity, DbNodeOverride } from './db.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import {
  collectManualLinkedMacsByNodeId,
  resolveEndpointNodeId
} from './topologyEndpointHelpers.ts';
import { MAX_STALE_MISSES } from './topologyNodeUtils.ts';
import type { ActiveAccessPort } from './topologyPortLookup.ts';

const MAC_FLAP_WINDOW_MS = 300_000;
const MAC_FLAP_THRESHOLD = 4;
const SIMULTANEOUS_MIN_SWITCHES = 2;

export interface MacPortSample {
  readonly portKey: string;
  readonly tsMs: number;
}

export interface MacFlapTrackerState {
  readonly historyByMac: Map<string, MacPortSample[]>;
}

export interface MacSpoofCheckInput {
  readonly nowTsMs: number;
  readonly accessPorts: readonly ActiveAccessPort[];
  readonly managedMacs: ReadonlySet<string>;
  readonly apMacs: ReadonlySet<string>;
  readonly wifiClientMacs: ReadonlySet<string>;
  readonly failingManagedDeviceIds: ReadonlySet<string>;
  readonly nodeIdentities: ReadonlyMap<string, DbNodeIdentity>;
  readonly lanIpByMac: ReadonlyMap<string, string>;
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly nodeNamesById?: ReadonlyMap<string, string>;
}

interface MultiNicSuppressionCtx {
  readonly knownMacsByNodeId: Map<string, Set<string>>;
  readonly observedMacsByNodeId: Map<string, Set<string>>;
  readonly observedSwitchesByNodeId: Map<string, Set<string>>;
}

function buildMultiNicSuppressionCtx(
  nodeIdentities: ReadonlyMap<string, DbNodeIdentity>,
  sightingsByMac: ReadonlyMap<string, readonly PortSighting[]>
): MultiNicSuppressionCtx {
  const knownMacsByNodeId = new Map<string, Set<string>>();
  for (const [nodeId, linkedMacs] of collectManualLinkedMacsByNodeId(nodeIdentities)) {
    const macSet = new Set<string>(linkedMacs);
    if (nodeId.startsWith('dev:')) {
      const primary = normalizeMac(nodeId.slice('dev:'.length));
      if (primary) macSet.add(primary);
    }
    knownMacsByNodeId.set(nodeId, macSet);
  }
  const observedMacsByNodeId = new Map<string, Set<string>>();
  const observedSwitchesByNodeId = new Map<string, Set<string>>();
  for (const [mac, sightings] of sightingsByMac) {
    const nodeId = resolveEndpointNodeId(mac, nodeIdentities);
    let macs = observedMacsByNodeId.get(nodeId);
    if (!macs) {
      macs = new Set<string>();
      observedMacsByNodeId.set(nodeId, macs);
    }
    macs.add(mac);
    let sws = observedSwitchesByNodeId.get(nodeId);
    if (!sws) {
      sws = new Set<string>();
      observedSwitchesByNodeId.set(nodeId, sws);
    }
    for (const s of sightings) sws.add(s.swId);
  }
  return { knownMacsByNodeId, observedMacsByNodeId, observedSwitchesByNodeId };
}

interface PortSighting {
  readonly swId: string;
  readonly portKey: string;
  readonly label: string;
}

export function createMacFlapTrackerState(): MacFlapTrackerState {
  return { historyByMac: new Map() };
}

export function detectSysnameDrift(
  dev: Pick<ManagedDevice, 'id' | 'ip' | 'name' | 'macs'>,
  nextSysName: string | null | undefined,
  nowTsMs: number
): SecurityAnomalyEvent | null {
  const trimmed = (nextSysName ?? '').trim();
  if (!trimmed || dev.name === dev.ip || trimmed === dev.name) {
    return null;
  }
  const primaryMac = dev.macs.values().next().value ?? null;
  return {
    kind: 'sysname_drift',
    severity: 'warn',
    node_id: dev.id,
    node_name: dev.name,
    ip: dev.ip,
    mac: primaryMac,
    detail: `sysName changed from "${dev.name}" to "${trimmed}"`,
    ts: nowTsMs
  };
}

export function detectHostDescriptionDrift(
  node: {
    readonly id: string;
    readonly name: string;
    readonly ip?: string | null;
    readonly mac?: string | null;
    readonly host_description?: string | null;
    readonly host_description_present?: boolean;
  },
  approved: string | null | undefined,
  nowTsMs: number
): SecurityAnomalyEvent | null {
  if (approved === null || approved === undefined) return null;
  if (node.host_description_present !== true) return null;
  const current = (node.host_description ?? '').trim();
  if (current === approved) return null;
  const detail =
    current.length === 0
      ? `Host description cleared (was "${approved}")`
      : `Host description changed from "${approved}" to "${current}"`;
  return {
    kind: 'host_description_changed',
    severity: 'crit',
    node_id: node.id,
    node_name: node.name,
    ip: node.ip ?? null,
    mac: node.mac ?? null,
    detail,
    ts: nowTsMs
  };
}

export function detectManagedIdentityMismatch(
  dev: Pick<ManagedDevice, 'id' | 'ip' | 'name' | 'macs' | 'engine_id'>,
  observed: {
    readonly macs?: readonly string[];
    readonly engine_id?: string | null;
  },
  nowTsMs: number
): SecurityAnomalyEvent | null {
  const obsEngine = observed.engine_id?.trim() || null;
  if (dev.engine_id && obsEngine && obsEngine !== dev.engine_id) {
    return {
      kind: 'managed_identity_mismatch',
      severity: 'crit',
      node_id: dev.id,
      node_name: dev.name,
      ip: dev.ip,
      mac: dev.macs.values().next().value ?? null,
      detail: `SNMP engineID mismatch on ${dev.ip}: expected ${dev.engine_id}, got ${obsEngine}`,
      ts: nowTsMs
    };
  }
  if (dev.macs.size > 0 && observed.macs?.length) {
    for (const rawMac of observed.macs) {
      const mac = normalizeMac(rawMac);
      if (mac && !dev.macs.has(mac)) {
        return {
          kind: 'managed_identity_mismatch',
          severity: 'crit',
          node_id: dev.id,
          node_name: dev.name,
          ip: dev.ip,
          mac,
          detail: `Unexpected MAC ${mac} observed for managed device ${dev.name} (${dev.ip})`,
          ts: nowTsMs
        };
      }
    }
  }
  return null;
}

function pruneExpiredMacHistory(state: MacFlapTrackerState, cutoffMs: number): void {
  for (const [mac, samples] of state.historyByMac) {
    const fresh = samples.filter((s) => s.tsMs >= cutoffMs);
    if (fresh.length === 0) {
      state.historyByMac.delete(mac);
    } else if (fresh.length !== samples.length) {
      state.historyByMac.set(mac, fresh);
    }
  }
}

function collectAccessPortSightings(input: MacSpoofCheckInput): Map<string, PortSighting[]> {
  const sightingsByMac = new Map<string, PortSighting[]>();
  for (const port of input.accessPorts) {
    if (port.sw.miss_count >= MAX_STALE_MISSES) continue;
    if (input.failingManagedDeviceIds.has(port.sw.id)) continue;
    const portLabel = port.portInfo?.display || `if${String(port.ifIdx)}`;
    const portKey = `${port.sw.id}:${String(port.ifIdx)}`;
    for (const rawMac of port.macsOnPort) {
      const mac = normalizeMac(rawMac);
      if (!mac) continue;
      if (input.managedMacs.has(mac) || input.apMacs.has(mac) || input.wifiClientMacs.has(mac)) {
        continue;
      }
      const list = sightingsByMac.get(mac) ?? [];
      list.push({ swId: port.sw.id, portKey, label: `${port.sw.name}:${portLabel}` });
      sightingsByMac.set(mac, list);
    }
  }
  return sightingsByMac;
}

function evaluateMacSightings(
  state: MacFlapTrackerState,
  mac: string,
  sightings: readonly PortSighting[],
  input: MacSpoofCheckInput,
  multiNicCtx: MultiNicSuppressionCtx
): SecurityAnomalyEvent | null {
  const distinctSwitches = new Set(sightings.map((s) => s.swId));
  const nodeId = resolveEndpointNodeId(mac, input.nodeIdentities);
  const override = input.nodeOverrides?.get(nodeId);
  if (override?.alert_mode === 'ignored') return null;

  const nodeName = input.nodeNamesById?.get(nodeId) ?? mac;
  const ip = input.lanIpByMac.get(mac) ?? null;

  if (distinctSwitches.size >= SIMULTANEOUS_MIN_SWITCHES) {
    const knownCount = multiNicCtx.knownMacsByNodeId.get(nodeId)?.size ?? 0;
    const obsMacCount = multiNicCtx.observedMacsByNodeId.get(nodeId)?.size ?? 0;
    const obsSwCount = multiNicCtx.observedSwitchesByNodeId.get(nodeId)?.size ?? 0;
    if (
      override?.saved === true &&
      knownCount >= SIMULTANEOUS_MIN_SWITCHES &&
      obsSwCount <= obsMacCount
    ) {
      return null;
    }
    const portsDesc = sightings.map((s) => s.label).join(' & ');
    return {
      kind: 'mac_spoof_simultaneous',
      severity: 'crit',
      node_id: nodeId,
      node_name: nodeName,
      ip,
      mac,
      detail: `MAC ${mac} seen simultaneously on ${String(distinctSwitches.size)} access switches (${portsDesc})`,
      ts: input.nowTsMs
    };
  }

  const first = sightings[0];
  if (!first) return null;
  const prev = state.historyByMac.get(mac) ?? [];
  const last = prev.at(-1);
  if (!last || last.portKey !== first.portKey) {
    prev.push({ portKey: first.portKey, tsMs: input.nowTsMs });
    state.historyByMac.set(mac, prev);
  }
  if (prev.length - 1 < MAC_FLAP_THRESHOLD) return null;
  return {
    kind: 'mac_spoof_flapping',
    severity: 'crit',
    node_id: nodeId,
    node_name: nodeName,
    ip,
    mac,
    detail: `MAC ${mac} flapped ${String(prev.length - 1)} times in 5m (latest: ${first.label})`,
    ts: input.nowTsMs
  };
}

export function detectMacSpoofAnomalies(
  state: MacFlapTrackerState,
  input: MacSpoofCheckInput
): SecurityAnomalyEvent[] {
  pruneExpiredMacHistory(state, input.nowTsMs - MAC_FLAP_WINDOW_MS);
  const sightingsByMac = collectAccessPortSightings(input);
  const multiNicCtx = buildMultiNicSuppressionCtx(input.nodeIdentities, sightingsByMac);
  const events: SecurityAnomalyEvent[] = [];
  for (const [mac, sightings] of sightingsByMac) {
    const ev = evaluateMacSightings(state, mac, sightings, input, multiNicCtx);
    if (ev) events.push(ev);
  }
  return events;
}
