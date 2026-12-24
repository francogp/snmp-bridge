/**
 * Pure parsers, client merging, and ghost-duplicate filtering helpers for TP-Link EasyMesh responses.
 */
import { macLaaKey, mergeLinkedMacs, normalizeMac } from '../shared/mac.ts';
import { asText } from '../shared/normalize.ts';
import type {
  BackhaulBandInfo,
  BackhaulInfo,
  MeshAp,
  MeshClient,
  WifiBand
} from '../shared/types.ts';

const PERCENT_SCALE = 100;
const TENTHS_PER_UNIT = 10;
const KBPS_PER_MBPS = 1000;

export interface FirmwareInfo {
  readonly model: string | null;
  readonly firmware_version: string | null;
  readonly hardware_version: string | null;
}

export interface ParsedMeshTopology {
  readonly nodes: unknown[];
  readonly backhaulByMac: Map<string, BackhaulInfo>;
  readonly backhaulMacs: Set<string>;
  readonly nodeMacs: Set<string>;
  readonly clientsByMac: Map<string, MeshClient>;
}

export function normalizePct(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  const val = raw <= 1 ? raw * PERCENT_SCALE : raw;
  if (val > PERCENT_SCALE) return null;
  return Math.round(val * TENTHS_PER_UNIT) / TENTHS_PER_UNIT;
}

function roundMbps(raw: unknown, divideBy1000: boolean): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const scaled = divideBy1000 ? raw / KBPS_PER_MBPS : raw;
  return Math.round(scaled * TENTHS_PER_UNIT) / TENTHS_PER_UNIT;
}

export function enumBand(raw: unknown): WifiBand {
  const s = asText(raw).toUpperCase();
  if (s.includes('2G') || s.includes('2.4')) return '2.4G';
  if (s.includes('5G')) return '5G';
  if (s.includes('6G')) return '6G';
  if (s.includes('WIRED')) return 'wired';
  return 'unknown';
}

export function isPlaceholderMac(mac: string, ip: string | null): boolean {
  return mac.startsWith('02:00:00:00:00:') && !ip;
}

function normalizeHostKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.toLowerCase().replaceAll(/[^a-z0-9]/g, '') : '';
}

type GhostResolution =
  | { readonly kind: 'keep' }
  | { readonly kind: 'drop'; readonly owner?: string };

function resolveGhostOwner(
  mac: string,
  entry: MeshClient,
  primaryByHost: ReadonlyMap<string, string>,
  primaryByLaaKey: ReadonlyMap<string, string>
): GhostResolution {
  if (isPlaceholderMac(mac, entry.ip)) return { kind: 'drop' };
  if (entry.ip) return { kind: 'keep' };
  const hostKey = normalizeHostKey(entry.hostname);
  const hostOwner = hostKey ? primaryByHost.get(hostKey) : undefined;
  if (hostOwner) return { kind: 'drop', owner: hostOwner };
  const laa = macLaaKey(mac);
  const laaOwner = laa?.isLaa ? primaryByLaaKey.get(laa.key) : undefined;
  if (laaOwner) return { kind: 'drop', owner: laaOwner };
  return { kind: 'keep' };
}

export function filterGhostDuplicates(clientsByMac: ReadonlyMap<string, MeshClient>): MeshClient[] {
  const primaryByHost = new Map<string, string>();
  const primaryByLaaKey = new Map<string, string>();
  for (const [mac, c] of clientsByMac) {
    if (!c.ip) continue;
    const hostKey = normalizeHostKey(c.hostname);
    if (hostKey && !primaryByHost.has(hostKey)) primaryByHost.set(hostKey, mac);
    const laa = macLaaKey(mac);
    if (laa && !primaryByLaaKey.has(laa.key)) primaryByLaaKey.set(laa.key, mac);
  }

  const linkedByPrimary = new Map<string, Set<string>>();
  const kept: MeshClient[] = [];
  for (const [mac, entry] of clientsByMac) {
    const resolution = resolveGhostOwner(mac, entry, primaryByHost, primaryByLaaKey);
    if (resolution.kind === 'keep') {
      kept.push(entry);
      continue;
    }
    if (resolution.owner && resolution.owner !== mac) {
      const set = linkedByPrimary.get(resolution.owner) ?? new Set<string>();
      set.add(mac);
      linkedByPrimary.set(resolution.owner, set);
    }
  }
  return kept.map((entry) => {
    const merged = mergeLinkedMacs(entry.linked_macs, linkedByPrimary.get(entry.mac));
    return merged ? { ...entry, linked_macs: merged } : entry;
  });
}

export function mergeClientRecord(existing: MeshClient, incoming: MeshClient): MeshClient {
  if (existing.ip && !incoming.ip) return existing;

  const band: WifiBand =
    incoming.band && incoming.band !== 'unknown' ? incoming.band : existing.band;
  const rssi: number | null =
    incoming.rssi !== null && (existing.rssi === null || incoming.rssi !== 0)
      ? incoming.rssi
      : existing.rssi;
  const shouldReplaceAp =
    Boolean(incoming.ap_mac) &&
    (!existing.ap_mac ||
      (incoming.rssi !== null && existing.rssi === null) ||
      (!existing.ip && Boolean(incoming.ip)));

  return {
    mac: existing.mac,
    ip: incoming.ip ?? existing.ip,
    hostname: incoming.hostname ?? existing.hostname,
    band,
    rssi,
    ap_mac: shouldReplaceAp ? incoming.ap_mac : existing.ap_mac,
    tx_rate_mbps: incoming.tx_rate_mbps ?? existing.tx_rate_mbps ?? null,
    rx_rate_mbps: incoming.rx_rate_mbps ?? existing.rx_rate_mbps ?? null,
    is_wired: band === 'wired'
  };
}

function unwrapData(raw: Record<string, unknown>): Record<string, unknown> {
  return raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
    ? (raw.data as Record<string, unknown>)
    : raw;
}

function nonEmptyStr(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

export function parseFirmwareInfo(raw: Record<string, unknown>): FirmwareInfo {
  const d = unwrapData(raw);
  return {
    model: nonEmptyStr(d.model) ?? nonEmptyStr(d.device_model),
    firmware_version: nonEmptyStr(d.firmware_version),
    hardware_version: nonEmptyStr(d.hardware_version)
  };
}

function extractBackhaulBand(
  n: Record<string, unknown>,
  suffix: '24g' | '5g'
): BackhaulBandInfo | null {
  const mbps = roundMbps(n[`link_speed_${suffix}`], true);
  const sigRaw = n[`signal_strength_${suffix}`];
  const rssi = typeof sigRaw === 'number' && Number.isFinite(sigRaw) ? sigRaw : null;
  const lvlRaw = n[`signal_level_${suffix}`];
  const level = typeof lvlRaw === 'number' && Number.isFinite(lvlRaw) ? lvlRaw : null;
  if (mbps === null && rssi === null && level === null) return null;
  return { mbps, rssi, level };
}

function parseMeshTopologyClients(
  rawList: unknown,
  satMac: string | null,
  backhaulMacs: ReadonlySet<string>,
  nodeMacs: ReadonlySet<string>,
  clientsByMac: Map<string, MeshClient>
): void {
  if (!Array.isArray(rawList)) return;
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const cmac = normalizeMac(asText(c.mac) || asText(c.macaddr));
    if (!cmac || backhaulMacs.has(cmac) || nodeMacs.has(cmac)) continue;
    const ipRaw = nonEmptyStr(c.ip) ?? nonEmptyStr(c.ipaddr);
    const ip = ipRaw && ipRaw !== '0.0.0.0' ? ipRaw : null;
    if (isPlaceholderMac(cmac, ip)) continue;
    const deviceTag = asText(c.deviceTag).toLowerCase();
    const rawBand = enumBand(c.connection_type ?? c.conn_type ?? c.wire_type ?? c.type);
    const band: WifiBand = deviceTag === 'mlo' && rawBand === 'wired' ? 'unknown' : rawBand;
    const rssiRaw = c.signal_strength ?? c.signal;
    const rssi = typeof rssiRaw === 'number' && Number.isFinite(rssiRaw) ? rssiRaw : null;
    const txRate =
      roundMbps(c.txrate, false) ?? roundMbps(c.tx_rate, true) ?? roundMbps(c.txrateMlo, false);
    const rxRate =
      roundMbps(c.rxrate, false) ?? roundMbps(c.rx_rate, true) ?? roundMbps(c.rxrateMlo, false);
    const incoming: MeshClient = {
      mac: cmac,
      ip,
      hostname: nonEmptyStr(c.name) ?? nonEmptyStr(c.hostname),
      band,
      rssi,
      ap_mac: satMac,
      tx_rate_mbps: txRate,
      rx_rate_mbps: rxRate,
      is_wired: deviceTag !== 'mlo' && band === 'wired'
    };
    const prev = clientsByMac.get(cmac);
    clientsByMac.set(cmac, prev ? mergeClientRecord(prev, incoming) : incoming);
  }
}

export function parseMeshTopology(topologyRes: Record<string, unknown>): ParsedMeshTopology {
  const d = unwrapData(topologyRes);
  const rawNodes = Array.isArray(d.mesh_sclient_list) ? d.mesh_sclient_list : [];
  const nodes: unknown[] = [];
  const backhaulByMac = new Map<string, BackhaulInfo>();
  const backhaulMacs = new Set<string>();
  const nodeMacs = new Set<string>();
  const clientsByMac = new Map<string, MeshClient>();

  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') continue;
    const n = raw as Record<string, unknown>;
    nodes.push(n);
    const satMac = normalizeMac(asText(n.mac) || asText(n.macaddr));
    if (satMac) nodeMacs.add(satMac);
    for (const key of ['mac_24g', 'mac_5g', 'mac_6g'] as const) {
      const bm = normalizeMac(asText(n[key]));
      if (bm) backhaulMacs.add(bm);
    }
    const g24 = extractBackhaulBand(n, '24g');
    const g5 = extractBackhaulBand(n, '5g');
    if (satMac && (g24 || g5)) {
      backhaulByMac.set(satMac, { ...(g24 ? { g24 } : {}), ...(g5 ? { g5 } : {}) });
    }
    parseMeshTopologyClients(n.mesh_nclient_list, satMac, backhaulMacs, nodeMacs, clientsByMac);
  }

  return { nodes, backhaulByMac, backhaulMacs, nodeMacs, clientsByMac };
}

function buildMeshApEntry(
  raw: unknown,
  ctrlCpu: number | null,
  ctrlMem: number | null,
  ctrlMeta?: FirmwareInfo | null,
  backhaulByMac?: ReadonlyMap<string, BackhaulInfo>,
  controllerIp?: string | null
): MeshAp | null {
  if (!raw || typeof raw !== 'object') return null;
  const n = raw as Record<string, unknown>;
  const mac = normalizeMac(asText(n.mac) || asText(n.macaddr));
  const ip = nonEmptyStr(n.ip) ?? nonEmptyStr(n.ipaddr);
  const role = nonEmptyStr(n.role);
  const isCtrl = role === 'main_router' || Boolean(controllerIp && ip === controllerIp);
  const parentMac = normalizeMac(asText(n.parent_device_mac) || asText(n.parent_mac));
  const fallbackModel = isCtrl ? (ctrlMeta?.model ?? '') : '';
  const nodeCpu = normalizePct(n.cpu_usage);
  const nodeMem = normalizePct(n.mem_usage);
  return {
    name: asText(n.name) || asText(n.model) || fallbackModel,
    model: asText(n.model) || fallbackModel,
    ip,
    mac,
    cpu_pct: isCtrl ? (nodeCpu ?? ctrlCpu) : nodeCpu,
    mem_used_pct: isCtrl ? (nodeMem ?? ctrlMem) : nodeMem,
    parent_mac: parentMac,
    location: nonEmptyStr(n.location),
    role,
    firmware_version:
      nonEmptyStr(n.firmware_version) ?? (isCtrl ? ctrlMeta?.firmware_version : null) ?? null,
    hardware_version:
      nonEmptyStr(n.hardware_version) ?? (isCtrl ? ctrlMeta?.hardware_version : null) ?? null,
    backhaul: mac ? (backhaulByMac?.get(mac) ?? null) : null
  };
}

function buildControllerApFallback(
  d: Record<string, unknown>,
  ctrlCpu: number | null,
  ctrlMem: number | null,
  ctrlMeta?: FirmwareInfo | null,
  controllerIp?: string | null
): MeshAp {
  const modelName = ctrlMeta?.model || asText(d.model) || asText(d.device_model) || 'TP-Link AP';
  return {
    name: modelName,
    model: modelName,
    ip: nonEmptyStr(d.lan_ipv4_ipaddr) ?? controllerIp ?? null,
    mac: normalizeMac(asText(d.lan_macaddr) || asText(d.mac)),
    cpu_pct: ctrlCpu,
    mem_used_pct: ctrlMem,
    parent_mac: null,
    location: null,
    role: 'main_router',
    firmware_version: ctrlMeta?.firmware_version ?? null,
    hardware_version: ctrlMeta?.hardware_version ?? null,
    backhaul: null
  };
}

export function parseMeshAps(
  nodesRaw: readonly unknown[],
  status: Record<string, unknown>,
  ctrlMeta?: FirmwareInfo | null,
  backhaulByMac?: ReadonlyMap<string, BackhaulInfo>,
  controllerIp?: string | null
): MeshAp[] {
  const d = unwrapData(status);
  const aps: MeshAp[] = [];
  const seenMacs = new Set<string>();
  const ctrlCpu = normalizePct(d.cpu_usage);
  const ctrlMem = normalizePct(d.mem_usage);

  for (const raw of nodesRaw) {
    const entry = buildMeshApEntry(raw, ctrlCpu, ctrlMem, ctrlMeta, backhaulByMac, controllerIp);
    if (!entry) continue;
    if (entry.mac) seenMacs.add(entry.mac);
    aps.push(entry);
  }

  const ctrlMac = normalizeMac(asText(d.lan_macaddr) || asText(d.mac));
  if (ctrlMac && !seenMacs.has(ctrlMac)) {
    aps.unshift(buildControllerApFallback(d, ctrlCpu, ctrlMem, ctrlMeta, controllerIp));
  }
  return aps;
}

function collectRawClients(d: Record<string, unknown>): unknown[] {
  const lists = [
    d.client_list,
    d.access_devices_wireless_host,
    d.access_devices_wireless_guest,
    d.access_devices_wired
  ];
  const out: unknown[] = [];
  for (const list of lists) {
    if (Array.isArray(list)) out.push(...list);
  }
  return out;
}

export function parseSmartNetworkClients(
  rawList: readonly unknown[],
  apMac?: string | null
): Map<string, MeshClient> {
  const out = new Map<string, MeshClient>();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const ot = c.onlineTime ?? c.online_time;
    if (ot === 0 || ot === '0' || ot === '0.0') continue;
    const mac = normalizeMac(asText(c.mac));
    if (!mac) continue;
    const ipRaw = nonEmptyStr(c.ip);
    const band = enumBand(c.deviceTag ?? c.conn_type ?? c.wire_type);
    const sigRaw = c.signal;
    const rssi =
      typeof sigRaw === 'number' && Number.isFinite(sigRaw) && sigRaw !== 0 ? sigRaw : null;
    out.set(mac, {
      mac,
      ip: ipRaw && ipRaw !== '0.0.0.0' ? ipRaw : null,
      hostname: nonEmptyStr(c.deviceName) ?? nonEmptyStr(c.hostname),
      band,
      rssi,
      ap_mac: apMac ?? null,
      tx_rate_mbps: roundMbps(c.txrate ?? c.txRate, true),
      rx_rate_mbps: roundMbps(c.rxrate ?? c.rxRate, true),
      is_wired: band === 'wired'
    });
  }
  return out;
}

export function parseMeshClients(
  status: Record<string, unknown>,
  apMac?: string | null
): Map<string, MeshClient> {
  const d = unwrapData(status);
  const clientsByMac = new Map<string, MeshClient>();
  for (const raw of collectRawClients(d)) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const mac = normalizeMac(asText(c.mac) || asText(c.macaddr));
    if (!mac) continue;
    const ipRaw = nonEmptyStr(c.ip) ?? nonEmptyStr(c.ipaddr);
    const band = enumBand(c.conn_type ?? c.wire_type ?? c.type);
    const sigRaw = c.signal ?? c.signal_strength;
    clientsByMac.set(mac, {
      mac,
      ip: ipRaw && ipRaw !== '0.0.0.0' ? ipRaw : null,
      hostname: nonEmptyStr(c.hostname) ?? nonEmptyStr(c.name),
      band,
      rssi: typeof sigRaw === 'number' && Number.isFinite(sigRaw) ? sigRaw : null,
      ap_mac: apMac ?? null,
      tx_rate_mbps: roundMbps(c.tx_rate, true) ?? roundMbps(c.txrate, false),
      rx_rate_mbps: roundMbps(c.rx_rate, true) ?? roundMbps(c.rxrate, false),
      is_wired: band === 'wired'
    });
  }
  return clientsByMac;
}
