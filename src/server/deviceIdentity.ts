/**
 * Physical device identity matching, IP promotion, and deduplication
 * helpers for managed routers and switches.
 */
import { isEligiblePhysicalMac } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import { normalizeEngineId } from './deviceEngineId.ts';
import { isPublicIp } from './ipUtils.ts';
import type { ManagedDevice } from './pollerUtils.ts';

function isSeedId(id: string): boolean {
  return id === 'router' || id === 'switch';
}

function isPreferredPrimaryIp(
  candidateIp: string,
  currentIp: string,
  isLanIp?: (ip: string) => boolean
): boolean {
  if (isLanIp) {
    const candLan = isLanIp(candidateIp);
    const curLan = isLanIp(currentIp);
    if (candLan !== curLan) return candLan;
  }
  return !isPublicIp(candidateIp) && isPublicIp(currentIp);
}

function addEligibleMac(target: Set<string>, raw: string | null | undefined): void {
  const mac = normalizeMac(raw);
  if (mac && isEligiblePhysicalMac(mac)) target.add(mac);
}

function collectEligibleDeviceMacs(dev: ManagedDevice): Set<string> {
  const out = new Set<string>();
  for (const m of dev.macs) addEligibleMac(out, m);
  addEligibleMac(out, dev.topo?.bridge_mac);
  for (const m of dev.topo?.router_macs ?? []) addEligibleMac(out, m);
  return out;
}

function hasEligibleMacIntersection(
  dev: ManagedDevice,
  candidateMacs: ReadonlySet<string>
): boolean {
  if (candidateMacs.size === 0) return false;
  const devMacs = collectEligibleDeviceMacs(dev);
  for (const m of candidateMacs) {
    if (devMacs.has(m)) return true;
  }
  return false;
}

function compareDevicePriority(
  a: ManagedDevice,
  b: ManagedDevice,
  isLanIp?: (ip: string) => boolean
): number {
  const seedDiff = (isSeedId(a.id) ? 0 : 1) - (isSeedId(b.id) ? 0 : 1);
  if (seedDiff !== 0) return seedDiff;
  if (isLanIp) {
    const lanDiff = (isLanIp(a.ip) ? 0 : 1) - (isLanIp(b.ip) ? 0 : 1);
    if (lanDiff !== 0) return lanDiff;
  }
  const pubDiff = (isPublicIp(a.ip) ? 1 : 0) - (isPublicIp(b.ip) ? 1 : 0);
  if (pubDiff !== 0) return pubDiff;
  const okDiff = (a.last_ok_ts !== null ? 0 : 1) - (b.last_ok_ts !== null ? 0 : 1);
  if (okDiff !== 0) return okDiff;
  return a.id.localeCompare(b.id);
}

export function findExistingDeviceByIdentity(
  devices: Iterable<ManagedDevice>,
  role: ManagedDevice['role'],
  engineId: string | null | undefined,
  macs: Iterable<string>,
  isLanIp?: (ip: string) => boolean
): ManagedDevice | null {
  const normEngineId = normalizeEngineId(engineId);
  const candidateMacs = new Set<string>();
  for (const raw of macs) addEligibleMac(candidateMacs, raw);
  const engineMatches: ManagedDevice[] = [];
  const macMatches: ManagedDevice[] = [];
  for (const dev of devices) {
    if (dev.role !== role) continue;
    const devEngineId = normalizeEngineId(dev.engine_id);
    if (normEngineId && devEngineId) {
      if (devEngineId === normEngineId) engineMatches.push(dev);
      continue;
    }
    if (hasEligibleMacIntersection(dev, candidateMacs)) {
      macMatches.push(dev);
    }
  }
  const matches = engineMatches.length > 0 ? engineMatches : macMatches;
  if (matches.length === 0) return null;
  matches.sort((a, b) => compareDevicePriority(a, b, isLanIp));
  return matches[0] ?? null;
}

export function registerDeviceIp(
  dev: ManagedDevice,
  ip: string,
  ipToDevId: Map<string, string>,
  isLanIp?: (ip: string) => boolean
): void {
  const trimmed = ip.trim();
  if (!trimmed) return;
  if (trimmed === dev.ip) {
    ipToDevId.set(trimmed, dev.id);
    return;
  }
  const alts = dev.alt_ips ?? [];
  if (isPreferredPrimaryIp(trimmed, dev.ip, isLanIp)) {
    const oldIp = dev.ip;
    const nextAlts = alts.filter((a) => a !== trimmed && a !== oldIp);
    if (oldIp) {
      nextAlts.push(oldIp);
      ipToDevId.set(oldIp, dev.id);
    }
    dev.ip = trimmed;
    dev.alt_ips = nextAlts;
    ipToDevId.set(trimmed, dev.id);
    return;
  }
  if (!alts.includes(trimmed)) {
    dev.alt_ips = [...alts, trimmed];
  }
  ipToDevId.set(trimmed, dev.id);
}

function mergeDeviceInto(
  winner: ManagedDevice,
  loser: ManagedDevice,
  ipToDevId: Map<string, string>,
  isLanIp?: (ip: string) => boolean
): void {
  const prevWinnerIp = winner.ip;
  registerDeviceIp(winner, loser.ip, ipToDevId, isLanIp);
  for (const altIp of loser.alt_ips ?? []) {
    registerDeviceIp(winner, altIp, ipToDevId, isLanIp);
  }
  for (const m of loser.macs) winner.macs.add(m);
  if (!winner.engine_id && loser.engine_id) {
    winner.engine_id = loser.engine_id;
  }
  const loserNewer = (loser.last_ok_ts ?? 0) > (winner.last_ok_ts ?? 0);
  if ((!winner.metrics && loser.metrics) || (loser.metrics && loserNewer)) {
    winner.metrics = loser.metrics;
  }
  if ((!winner.topo && loser.topo) || (loser.topo && loserNewer)) {
    winner.topo = loser.topo;
  }
  if (loser.last_ok_ts !== null && (winner.last_ok_ts === null || loserNewer)) {
    winner.last_ok_ts = loser.last_ok_ts;
  }
  if (!winner.sys_descr.trim() && loser.sys_descr.trim()) {
    winner.sys_descr = loser.sys_descr;
  }
  if (
    (!winner.name.trim() || winner.name === prevWinnerIp) &&
    loser.name.trim() &&
    loser.name !== loser.ip
  ) {
    winner.name = loser.name;
  }
}

function devicesMatchIdentity(a: ManagedDevice, b: ManagedDevice): boolean {
  if (a.id === b.id || a.role !== b.role) return false;
  const engA = normalizeEngineId(a.engine_id);
  const engB = normalizeEngineId(b.engine_id);
  if (engA && engB) return engA === engB;
  return hasEligibleMacIntersection(a, collectEligibleDeviceMacs(b));
}

export function deduplicateManagedDevices(
  devices: Map<string, ManagedDevice>,
  ipToDevId: Map<string, string>,
  isLanIp?: (ip: string) => boolean
): string[] {
  const removedIds: string[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    const ordered = [...devices.values()].sort((a, b) => compareDevicePriority(a, b, isLanIp));
    for (let i = 0; i < ordered.length; i++) {
      const winner = ordered[i];
      if (!winner || !devices.has(winner.id)) continue;
      for (let j = i + 1; j < ordered.length; j++) {
        const loser = ordered[j];
        if (!loser || !devices.has(loser.id)) continue;
        if (!devicesMatchIdentity(winner, loser)) continue;
        mergeDeviceInto(winner, loser, ipToDevId, isLanIp);
        devices.delete(loser.id);
        removedIds.push(loser.id);
        changed = true;
      }
    }
  }
  for (const dev of devices.values()) {
    ipToDevId.set(dev.ip, dev.id);
    for (const altIp of dev.alt_ips ?? []) ipToDevId.set(altIp, dev.id);
  }
  return removedIds;
}
