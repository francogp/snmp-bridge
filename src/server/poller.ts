/**
 * Core polling orchestrator, multi-device tree inference, and topology builder.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

import { normalizeMac } from '../shared/format.ts';
import type {
  HubClassification,
  TopologyLink,
  TopologyNode,
  TopologyPayload,
  WifiBand
} from '../shared/types.ts';
import { isIpInCidr, type Settings } from './config.ts';
import type { MetricsDB } from './db.ts';
import { collectDhcpLeases, type DhcpLeaseEntry } from './dhcpClient.ts';
import { collectNvr, type NvrPayload } from './nvrClient.ts';
import { classificationToJson, classifyMultiMacPort, OuiResolver } from './portClassifier.ts';
import type { LldpNeighbor, SnmpClient, SnmpInterfaceMetric, SnmpSwitchPortMetric } from './snmpClient.ts';
import {
  computeCpuDeltaPct,
  parseHardwareExporterMetrics,
  parseWindowsExporterMetrics,
  probeWindowsEndpoint,
  WIN_BACKOFF_SEC
} from './winExporterClient.ts';

const WAN_NAME_RE = /(isp|wan|pppoe)/i;
const FORCE_REFRESH_COOLDOWN_SEC = 10;
const NEG_BACKOFF_SCHEDULE = [300, 1800, 7200] as const;
const MAX_STALE_MISSES = 3;

export interface TplinkClientLike {
  poll(): Promise<{
    aps: Array<Record<string, unknown>>;
    clients: Array<Record<string, unknown>>;
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  }>;
  shutdown(): Promise<void> | void;
}

export interface ManagedDevice {
  id: string;
  ip: string;
  name: string;
  role: 'router' | 'switch' | 'host';
  version: '3' | '2c';
  sys_descr: string;
  macs: Set<string>;
  metrics: {
    uptime_sec?: number | null;
    cpu_pct?: number | null;
    mem_used_pct?: number | null;
    temp_c?: number | null;
    fan_rpm?: number | null;
    hdd_temp_c?: number | null;
    hdd?: Record<string, unknown> | null;
    storage?: unknown[];
    storage_used_pct?: number | null;
    interfaces?: Array<SnmpInterfaceMetric & { rx_mbps?: number | null; tx_mbps?: number | null }>;
    ports?: Array<SnmpSwitchPortMetric & { rx_mbps?: number | null; tx_mbps?: number | null }>;
  } | null;
  topo: {
    router_macs?: string[];
    arp?: Array<{ if_index: number; ip: string; mac: string }>;
    default_wan_if_indices?: number[];
    bridge_mac?: string | null;
    fdb?: Array<{ mac: string; bridge_port: number; if_index: number; status: number | null }>;
  } | null;
  last_ok_ts: number | null;
  miss_count: number;
}

export type ParentTuple = readonly [
  parentId: string,
  parentPort: string | null,
  childPort: string | null,
  evidence: string
];

export function isPublicIp(ipStr: string | null | undefined): boolean {
  if (!ipStr) return false;
  const s = ipStr.trim();
  const fam = isIP(s);
  if (fam === 4) {
    const parts = s.split('.').map((p) => Number.parseInt(p, 10));
    const [a = 0, b = 0] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a >= 224) return false;
    return true;
  }
  if (fam === 6) {
    const low = s.toLowerCase();
    if (low === '::' || low === '::1') return false;
    if (low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb') || low.startsWith('ff')) {
      return false;
    }
    return true;
  }
  return false;
}

export function negBackoffSec(failCount: number): number {
  const idx = Math.min(Math.max(0, failCount - 1), NEG_BACKOFF_SCHEDULE.length - 1);
  return NEG_BACKOFF_SCHEDULE[idx] ?? 300;
}

export function computeRate(
  prev: readonly [number, number | null, number | null, number | null] | null,
  monoNow: number,
  uptimeSec: number | null,
  inOctets: number | null,
  outOctets: number | null
): readonly [number | null, number | null] {
  if (!prev || inOctets === null || outOctets === null) return [null, null];
  const [prevMono, prevUp, prevIn, prevOut] = prev;
  const dt = monoNow - prevMono;
  if (dt <= 0 || prevIn === null || prevOut === null) return [null, null];
  if (uptimeSec !== null && prevUp !== null && uptimeSec < prevUp) return [null, null];
  const din = inOctets - prevIn;
  const dout = outOctets - prevOut;
  if (din < 0 || dout < 0) return [null, null];
  const rx = Math.round(((din * 8) / dt / 1_000_000) * 100) / 100;
  const tx = Math.round(((dout * 8) / dt / 1_000_000) * 100) / 100;
  return [rx, tx];
}

function ageSec(ts: number | null, nowSec: number = Math.floor(Date.now() / 1000)): number | null {
  if (ts === null) return null;
  return Math.max(0, nowSec - ts);
}

export interface TreeDeviceInput {
  readonly id: string;
  readonly ip?: string | null;
  readonly name?: string | null;
  readonly macs?: Iterable<string>;
  readonly metrics?: {
    readonly interfaces?: ReadonlyArray<{ readonly name?: string; readonly status?: string }>;
    readonly ports?: ReadonlyArray<{
      readonly if_index: number;
      readonly display?: string;
      readonly speed_mbps?: number;
    }>;
  } | null;
  readonly topo?: {
    readonly default_wan_if_indices?: readonly number[];
    readonly fdb?: ReadonlyArray<{ readonly mac?: string; readonly if_index: number }>;
  } | null;
}

export function inferMultiDeviceTree(
  routers: readonly TreeDeviceInput[],
  switches: readonly TreeDeviceInput[],
  lldpById: ReadonlyMap<string, readonly LldpNeighbor[]>,
  lastParents: ReadonlyMap<string, readonly [string, string | null, string | null]>
): { parentMap: Map<string, ParentTuple>; depthMap: Map<string, number> } {
  const allDevs = new Map<string, TreeDeviceInput>();
  for (const d of [...routers, ...switches]) allDevs.set(d.id, d);

  const macToId = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const d of allDevs.values()) {
    for (const m of d.macs ?? []) macToId.set(m, d.id);
    const nm = (d.name ?? '').trim().toLowerCase();
    if (nm) nameCounts.set(nm, (nameCounts.get(nm) ?? 0) + 1);
  }
  const uniqueNameToId = new Map<string, string>();
  for (const d of allDevs.values()) {
    const nm = (d.name ?? '').trim().toLowerCase();
    if (nm && nameCounts.get(nm) === 1) uniqueNameToId.set(nm, d.id);
  }

  const hasWan = (dev: TreeDeviceInput): boolean => {
    if ((dev.topo?.default_wan_if_indices ?? []).length > 0) return true;
    return (dev.metrics?.interfaces ?? []).some(
      (it) => it.status === 'up' && WAN_NAME_RE.test(it.name ?? '')
    );
  };
  const wanRouters = routers.filter(hasWan);
  const rootRouterIds = new Set((wanRouters.length ? wanRouters : routers).map((r) => r.id));
  const routerMacs = new Set<string>();
  for (const r of routers) {
    if (rootRouterIds.has(r.id)) {
      for (const m of r.macs ?? []) routerMacs.add(m);
    }
  }

  const nonRootDevs = [...routers, ...switches].filter((d) => !rootRouterIds.has(d.id));
  type Cand = readonly [
    rank: number,
    dlCount: number,
    negSpeed: number,
    parentId: string,
    parentPort: string | null,
    childPort: string | null,
    evidence: string
  ];
  const candParents = new Map<string, Cand[]>();
  for (const d of nonRootDevs) candParents.set(d.id, []);
  const directRouterCands = new Map<string, readonly [string, string | null, string | null]>();

  // Priority 1: LLDP single-neighbor physical ports only
  for (const [uId, nbrs] of lldpById) {
    if (!allDevs.has(uId)) continue;
    const byLport = new Map<string, Array<readonly [string, LldpNeighbor]>>();
    for (const nb of nbrs) {
      let vId: string | undefined;
      if (nb.rem_chassis_mac) vId = macToId.get(nb.rem_chassis_mac);
      if (!vId && nb.rem_sys_name) {
        vId = uniqueNameToId.get(nb.rem_sys_name.trim().toLowerCase());
      }
      if (!vId || vId === uId) continue;
      const lpKey =
        nb.local_port_num !== undefined ? String(nb.local_port_num) : (nb.local_port ?? '?');
      const list = byLport.get(lpKey) ?? [];
      list.push([vId, nb]);
      byLport.set(lpKey, list);
    }
    for (const items of byLport.values()) {
      const uniq = new Set(items.map(([vid]) => vid));
      if (uniq.size !== 1) continue;
      const [vId, nb] = items[0]!;
      if (rootRouterIds.has(uId) && candParents.has(vId)) {
        candParents.get(vId)!.push([0, 0, 0, uId, nb.local_port ?? null, nb.rem_port_id ?? null, 'lldp']);
      } else if (rootRouterIds.has(vId) && candParents.has(uId)) {
        candParents.get(uId)!.push([0, 0, 0, vId, nb.rem_port_id ?? null, nb.local_port ?? null, 'lldp']);
      } else if (candParents.has(vId)) {
        candParents.get(vId)!.push([2, 1, 0, uId, nb.local_port ?? null, nb.rem_port_id ?? null, 'lldp']);
      }
    }
  }

  // Priority 2: Directed FDB downlink-only edges between switches
  const switchDownlinkCounts = new Map<string, number>();
  for (const uDev of switches) {
    const uId = uDev.id;
    const fdb = uDev.topo?.fdb ?? [];
    if (!fdb.length) continue;
    const portsByIf = new Map((uDev.metrics?.ports ?? []).map((p) => [p.if_index, p]));
    const macsByIf = new Map<number, Set<string>>();
    for (const row of fdb) {
      if (!row.mac) continue;
      const set = macsByIf.get(row.if_index) ?? new Set<string>();
      set.add(row.mac);
      macsByIf.set(row.if_index, set);
    }

    let totalDlDevs = 0;
    for (const [ifi, pmacs] of macsByIf) {
      const seenRouters: string[] = [];
      for (const m of pmacs) {
        if (routerMacs.has(m)) {
          const rid = macToId.get(m);
          if (rid && !seenRouters.includes(rid)) seenRouters.push(rid);
        }
      }
      const p = portsByIf.get(ifi);
      const plbl = p?.display ?? `if${String(ifi)}`;
      if (seenRouters.length > 0) {
        if (!directRouterCands.has(uId)) {
          seenRouters.sort((a, b) => (allDevs.get(a)?.ip ?? a).localeCompare(allDevs.get(b)?.ip ?? b));
          directRouterCands.set(uId, [seenRouters[0]!, plbl, null]);
        }
        continue;
      }
      const seenChildren = new Set<string>();
      for (const m of pmacs) {
        const cid = macToId.get(m);
        if (cid && cid !== uId && !rootRouterIds.has(cid)) seenChildren.add(cid);
      }
      if (!seenChildren.size) continue;
      totalDlDevs += seenChildren.size;
      const spd = p?.speed_mbps ?? 0;
      for (const vId of seenChildren) {
        candParents.get(vId)?.push([1, seenChildren.size, -spd, uId, plbl, null, 'fdb']);
      }
    }
    switchDownlinkCounts.set(uId, totalDlDevs);
  }

  const parentMap = new Map<string, ParentTuple>();
  for (const dev of nonRootDevs) {
    const cands = candParents.get(dev.id) ?? [];
    if (!cands.length) continue;
    cands.sort((a, b) => {
      if (a[0] !== b[0]) return a[0] - b[0];
      if (a[1] !== b[1]) return a[1] - b[1];
      if (a[2] !== b[2]) return a[2] - b[2];
      const da = switchDownlinkCounts.get(a[3]) ?? 0;
      const db = switchDownlinkCounts.get(b[3]) ?? 0;
      if (da !== db) return db - da;
      return (allDevs.get(a[3])?.ip ?? a[3]).localeCompare(allDevs.get(b[3])?.ip ?? b[3]);
    });
    for (const [, , , pid, pport, cport, ev] of cands) {
      if (parentMap.get(pid)?.[0] === dev.id) continue;
      parentMap.set(dev.id, [pid, pport, cport, ev]);
      break;
    }
  }

  for (const dev of nonRootDevs) {
    if (!parentMap.has(dev.id)) {
      const dr = directRouterCands.get(dev.id);
      if (dr) parentMap.set(dev.id, [dr[0], dr[1], null, 'fdb']);
    }
  }

  const depthMap = new Map<string, number>();
  for (const rid of rootRouterIds) depthMap.set(rid, 0);
  let changed = true;
  let iters = 0;
  while (changed && iters < allDevs.size + 2) {
    changed = false;
    iters += 1;
    for (const [sid, [pid]] of parentMap) {
      const pd = depthMap.get(pid);
      if (pd !== undefined && depthMap.get(sid) !== pd + 1) {
        depthMap.set(sid, pd + 1);
        changed = true;
      }
    }
  }

  for (const dev of nonRootDevs) {
    if (!parentMap.has(dev.id)) {
      const lp = lastParents.get(dev.id);
      if (lp && allDevs.has(lp[0])) {
        parentMap.set(dev.id, [lp[0], lp[1], lp[2], 'cached']);
        depthMap.set(dev.id, (depthMap.get(lp[0]) ?? 1) + 1);
      }
    }
  }
  for (const dev of nonRootDevs) {
    if (!depthMap.has(dev.id)) depthMap.set(dev.id, 1);
  }

  return { parentMap, depthMap };
}

export class BridgeState {
  public readonly s: Settings;
  public readonly db: MetricsDB;
  public readonly snmp: SnmpClient;
  public readonly tplink: TplinkClientLike;
  public readonly oui: OuiResolver;

  public devices = new Map<string, ManagedDevice>();
  public lldpById = new Map<string, LldpNeighbor[]>();
  public lastParents = new Map<string, readonly [string, string | null, string | null]>();
  public dhcpLeases = new Map<string, DhcpLeaseEntry>();
  public nvrData: NvrPayload | null = null;
  public nvrLastOkTs: number | null = null;
  public nvrLastErr: string | null = null;

  public wifiData: {
    aps: Array<Record<string, unknown>>;
    clients: Array<Record<string, unknown>>;
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  } = { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };

  public winHostData = new Map<string, Record<string, unknown>>();
  public winBackoffUntil = new Map<string, number>();
  public hwBackoffUntil = new Map<string, number>();
  private winPrevCpu = new Map<string, readonly [number, number]>();
  private prevRates = new Map<string, readonly [number, number | null, number | null, number | null]>();

  public switchLiveName: string | null = null;
  public topologyPayload: TopologyPayload = {
    nodes: [],
    links: []
  };
  public topologyEtag = '"init"';
  private timers: NodeJS.Timeout[] = [];
  private lastRefreshMono = 0;

  public constructor(
    settings: Settings,
    db: MetricsDB,
    snmp: SnmpClient,
    tplink: TplinkClientLike
  ) {
    this.s = settings;
    this.db = db;
    this.snmp = snmp;
    this.tplink = tplink;
    this.oui = new OuiResolver(
      db,
      settings.ouiSourceUrl,
      settings.ouiCacheTtlDays,
      settings.ouiFetchTimeout,
      settings.ouiLookupEnabled
    );
    this.topologyPayload = {
      nodes: [],
      links: []
    };
  }

  public start(): void {
    this.oui.loadFromDb();
    void this.oui.refreshIfStale();
    void this.pollAllOnce();
    const metricsTimer = setInterval(() => {
      void this.collectMetricsOnce();
    }, this.s.snmpMetricsInterval * 1000);
    metricsTimer.unref();
    this.timers.push(metricsTimer);

    const topoTimer = setInterval(() => {
      void this.collectTopoOnce();
    }, this.s.snmpTopoInterval * 1000);
    topoTimer.unref();
    this.timers.push(topoTimer);

    if (this.s.tplinkEnabled) {
      const wifiTimer = setInterval(() => {
        void this.collectWifiOnce();
      }, this.s.tplinkPollInterval * 1000);
      wifiTimer.unref();
      this.timers.push(wifiTimer);
    }

    if (this.s.nvrEnabled) {
      const nvrTimer = setInterval(() => {
        void this.collectNvrOnce();
      }, this.s.nvrPollInterval * 1000);
      nvrTimer.unref();
      this.timers.push(nvrTimer);
    }

    const cleanupTimer = setInterval(() => {
      try {
        this.db.cleanupOld();
      } catch {
        // Keep loop alive
      }
    }, this.s.dbCleanupInterval * 1000);
    cleanupTimer.unref();
    this.timers.push(cleanupTimer);
  }

  public stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  public isInLanCidrs(ipStr: string): boolean {
    return this.s.lanCidrs.some((c) => isIpInCidr(ipStr, c));
  }

  public detectedWanIfaces(): string[] {
    const out = new Set<string>();
    for (const d of this.devices.values()) {
      if (d.role !== 'router') continue;
      const defaultIdx = new Set(d.topo?.default_wan_if_indices ?? []);
      for (const it of d.metrics?.interfaces ?? []) {
        if (defaultIdx.has(it.if_index) || WAN_NAME_RE.test(it.name)) {
          out.add(it.name);
        }
      }
    }
    return [...out].sort();
  }

  public async pollAllOnce(): Promise<void> {
    await this.seedConfiguredDevices();
    await Promise.allSettled([
      this.collectMetricsOnce(),
      this.collectTopoOnce(),
      this.collectWifiOnce(),
      this.collectNvrOnce(),
      this.collectDhcpOnce()
    ]);
    await this.collectWinOnce();
    this.rebuildTopology();
  }

  public async seedConfiguredDevices(): Promise<void> {
    if (this.s.routerEnabled && this.s.routerHost) {
      this.ensureDevice('router', this.s.routerHost, this.s.routerName, 'router', '3');
    }
    if (this.s.switchEnabled && this.s.switchHost) {
      this.ensureDevice('switch', this.s.switchHost, this.s.switchName, 'switch', '2c');
    }
  }

  private ensureDevice(
    id: string,
    ip: string,
    name: string,
    role: 'router' | 'switch' | 'host',
    version: '3' | '2c'
  ): ManagedDevice {
    let dev = this.devices.get(id);
    if (!dev) {
      dev = {
        id,
        ip,
        name,
        role,
        version,
        sys_descr: '',
        macs: new Set<string>(),
        metrics: null,
        topo: null,
        last_ok_ts: null,
        miss_count: 0
      };
      this.devices.set(id, dev);
    }
    return dev;
  }

  public async collectMetricsOnce(): Promise<void> {
    const nowTs = Math.floor(Date.now() / 1000);
    const monoNow = performance.now() / 1000;
    for (const dev of this.devices.values()) {
      try {
        if (dev.role === 'router') {
          const m = await this.snmp.collectRouterMetrics(dev.ip);
          const interfaces = m.interfaces.map((it) => {
            const key = `${dev.id}:${it.name}`;
            const [rx, tx] = computeRate(
              this.prevRates.get(key) ?? null,
              monoNow,
              m.uptime_sec,
              it.in_octets,
              it.out_octets
            );
            this.prevRates.set(key, [monoNow, m.uptime_sec, it.in_octets, it.out_octets]);
            return { ...it, rx_mbps: rx, tx_mbps: tx };
          });
          dev.metrics = { ...m, interfaces };
          dev.last_ok_ts = nowTs;
          dev.miss_count = 0;
          if (dev.id === 'router') {
            this.db.writeRouterSample(nowTs, m.cpu_pct, m.mem_used_pct, m.uptime_sec);
          }
          this.db.writeDeviceSample(nowTs, dev.id, m.cpu_pct, m.mem_used_pct, m.uptime_sec);
          this.db.writeInterfaceSamples(
            interfaces.map((it) => [
              nowTs,
              dev.id,
              it.name,
              it.status,
              it.speed_mbps,
              it.rx_mbps ?? null,
              it.tx_mbps ?? null
            ] as const)
          );
        } else if (dev.role === 'switch') {
          const m = await this.snmp.collectSwitchMetrics(dev.ip, dev.version, dev.sys_descr);
          const ports = m.ports.map((p) => {
            const key = `${dev.id}:${p.port}`;
            const [rx, tx] = computeRate(
              this.prevRates.get(key) ?? null,
              monoNow,
              m.uptime_sec,
              p.in_octets,
              p.out_octets
            );
            this.prevRates.set(key, [monoNow, m.uptime_sec, p.in_octets, p.out_octets]);
            return { ...p, rx_mbps: rx, tx_mbps: tx };
          });
          dev.metrics = { ...m, ports };
          dev.last_ok_ts = nowTs;
          dev.miss_count = 0;
          if (dev.id === 'switch') {
            this.switchLiveName = dev.name;
          }
          this.db.writeInterfaceSamples(
            ports.map((p) => [
              nowTs,
              dev.id,
              p.port,
              p.status,
              p.speed_mbps,
              p.rx_mbps ?? null,
              p.tx_mbps ?? null
            ] as const)
          );
        } else {
          const m = await this.snmp.probeHostSnmpv3(dev.ip);
          if (m) {
            dev.metrics = {
              uptime_sec: (m.uptime_sec as number | null) ?? null,
              cpu_pct: (m.cpu_pct as number | null) ?? null,
              mem_used_pct: (m.mem_used_pct as number | null) ?? null,
              temp_c: (m.temp_c as number | null) ?? null,
              fan_rpm: (m.fan_rpm as number | null) ?? null,
              hdd_temp_c: (m.hdd_temp_c as number | null) ?? null,
              hdd: (m.hdd as Record<string, unknown> | null) ?? null,
              storage: (m.storage as unknown[]) ?? undefined,
              storage_used_pct: (m.storage_used_pct as number | null) ?? null
            };
            dev.last_ok_ts = nowTs;
            dev.miss_count = 0;
            this.db.writeDeviceSample(
              nowTs,
              dev.id,
              dev.metrics.cpu_pct ?? null,
              dev.metrics.mem_used_pct ?? null,
              dev.metrics.uptime_sec ?? null
            );
          }
        }
      } catch {
        dev.miss_count += 1;
      }
    }
    this.rebuildTopology();
  }

  public async collectTopoOnce(): Promise<void> {
    for (const dev of this.devices.values()) {
      try {
        if (dev.role === 'router') {
          const topo = await this.snmp.collectRouterTopo(dev.ip);
          dev.topo = topo;
          for (const m of topo.router_macs) dev.macs.add(m);
        } else if (dev.role === 'switch') {
          const topo = await this.snmp.collectSwitchTopo(dev.ip, dev.version);
          dev.topo = topo;
          if (topo.bridge_mac) dev.macs.add(topo.bridge_mac);
          this.lldpById.set(dev.id, await this.snmp.collectLldpNeighbors(dev.ip, dev.version));
        }
      } catch {
        // Keep last topology snapshot
      }
    }
    this.rebuildTopology();
  }

  public async collectWifiOnce(): Promise<void> {
    if (!this.s.tplinkEnabled) return;
    this.wifiData = await this.tplink.poll();
    this.rebuildTopology();
  }

  public async collectNvrOnce(): Promise<void> {
    if (!this.s.nvrEnabled) return;
    const nowTs = Math.floor(Date.now() / 1000);
    try {
      const data = await collectNvr(this.s);
      this.nvrData = data;
      this.nvrLastOkTs = nowTs;
      this.nvrLastErr = null;
      this.db.updateAndGetCameraHistory(nowTs, data.cameras);
      this.db.writeDeviceSample(nowTs, 'nvr', null, data.mem_used_pct, data.uptime_sec);
    } catch (err) {
      this.nvrLastErr = err instanceof Error ? err.message : String(err);
    }
    this.rebuildTopology();
  }

  public async collectDhcpOnce(): Promise<void> {
    if (!this.s.routerRestEnabled) return;
    try {
      this.dhcpLeases = await collectDhcpLeases(this.s);
    } catch {
      // Keep cached leases
    }
  }

  public async collectWinOnce(): Promise<void> {
    if (!this.s.winExporterEnabled) return;
    const nowTs = Date.now() / 1000;
    const candidateIps = new Set<string>();
    for (const d of this.devices.values()) {
      for (const a of d.topo?.arp ?? []) {
        if (this.isInLanCidrs(a.ip)) candidateIps.add(a.ip);
      }
    }
    for (const lease of this.dhcpLeases.values()) {
      if (lease.ip && this.isInLanCidrs(lease.ip)) candidateIps.add(lease.ip);
    }

    for (const ip of candidateIps) {
      // Capture backoff state BEFORE probing so offline cache clearing is accurate
      const wasWinBo = (this.winBackoffUntil.get(ip) ?? 0) > nowTs;
      const wasHwBo = (this.hwBackoffUntil.get(ip) ?? 0) > nowTs;
      let winText: string | null = null;
      if (!wasWinBo) {
        winText = await probeWindowsEndpoint(ip, this.s.winExporterPort);
        if (winText === null) {
          this.winBackoffUntil.set(ip, nowTs + WIN_BACKOFF_SEC);
        } else {
          this.winBackoffUntil.delete(ip);
        }
      }
      let hwText: string | null = null;
      if (!wasHwBo && winText !== null) {
        hwText = await probeWindowsEndpoint(ip, this.s.hwExporterPort);
        if (hwText === null) {
          this.hwBackoffUntil.set(ip, nowTs + WIN_BACKOFF_SEC);
        } else {
          this.hwBackoffUntil.delete(ip);
        }
      }
      if (winText !== null) {
        const parsed = parseWindowsExporterMetrics(winText, nowTs);
        const cpuPct = computeCpuDeltaPct(
          this.winPrevCpu.get(ip) ?? null,
          parsed.idle_sec,
          parsed.total_sec
        );
        if (parsed.idle_sec !== null && parsed.total_sec !== null) {
          this.winPrevCpu.set(ip, [parsed.idle_sec, parsed.total_sec]);
        }
        const hw = hwText ? parseHardwareExporterMetrics(hwText) : null;
        this.winHostData.set(ip, {
          cpu_pct: cpuPct,
          mem_used_pct: parsed.mem_used_pct,
          uptime_sec: parsed.uptime_sec,
          sys_descr: parsed.sys_descr,
          temp_c: hw?.temp_c ?? parsed.temp_c,
          hdd_temp_c: hw?.hdd_temp_c ?? null,
          fan_rpm: hw?.fan_rpm ?? null,
          storage: parsed.storage,
          storage_used_pct: parsed.storage_used_pct
        });
      } else if (!wasWinBo) {
        this.winHostData.delete(ip);
        this.winPrevCpu.delete(ip);
      }
    }
  }

  public async forceRefresh(): Promise<{ refreshed: boolean; cooldown_remaining_sec?: number }> {
    const monoNow = performance.now() / 1000;
    const elapsed = monoNow - this.lastRefreshMono;
    if (elapsed < FORCE_REFRESH_COOLDOWN_SEC && this.lastRefreshMono > 0) {
      return {
        refreshed: false,
        cooldown_remaining_sec: Math.ceil(FORCE_REFRESH_COOLDOWN_SEC - elapsed)
      };
    }
    this.lastRefreshMono = monoNow;
    await this.pollAllOnce();
    return { refreshed: true };
  }

  public getSwitchPortLabels(): Record<string, string> {
    const sw = this.devices.get('switch');
    const out: Record<string, string> = {};
    for (const p of sw?.metrics?.ports ?? []) {
      out[p.port] = p.display;
    }
    return out;
  }

  public rebuildTopology(): void {
    const routers = [...this.devices.values()].filter((d) => d.role === 'router');
    const switches = [...this.devices.values()].filter((d) => d.role === 'switch');
    const { parentMap } = inferMultiDeviceTree(
      routers,
      switches,
      this.lldpById,
      this.lastParents
    );
    for (const [sid, [pid, pp, cp]] of parentMap) {
      this.lastParents.set(sid, [pid, pp, cp]);
    }

    const nodes: TopologyNode[] = [];
    const links: TopologyLink[] = [];
    const seenNodeIds = new Set<string>();
    const pushNode = (node: TopologyNode): void => {
      if (seenNodeIds.has(node.id)) return;
      seenNodeIds.add(node.id);
      nodes.push(node);
    };

    for (const r of routers) {
      const m = r.metrics;
      pushNode({
        id: r.id,
        name: r.name,
        type: 'router',
        ip: r.ip,
        status: r.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
        cpu_pct: m?.cpu_pct ?? null,
        mem_used_pct: m?.mem_used_pct ?? null,
        temp_c: m?.temp_c ?? null,
        fan_rpm: m?.fan_rpm ?? null,
        uptime_sec: m?.uptime_sec ?? null,
        storage_used_pct: m?.storage_used_pct ?? null,
        storage: m?.storage as TopologyNode['storage']
      });
      const defaultWanIdx = new Set(r.topo?.default_wan_if_indices ?? []);
      for (const it of m?.interfaces ?? []) {
        if (!defaultWanIdx.has(it.if_index) && !WAN_NAME_RE.test(it.name)) continue;
        const wanId = `wan:${r.id}:${it.name}`;
        pushNode({
          id: wanId,
          name: it.name,
          type: 'wan',
          status: it.status
        });
        links.push({
          source: wanId,
          target: r.id,
          label: it.name,
          status: it.status,
          rx_mbps: it.rx_mbps ?? null,
          tx_mbps: it.tx_mbps ?? null
        });
      }
    }

    for (const sw of switches) {
      const ports = sw.metrics?.ports ?? [];
      const upCount = ports.filter((p) => p.status === 'up').length;
      pushNode({
        id: sw.id,
        name: sw.name,
        type: 'switch',
        ip: sw.ip,
        status: sw.miss_count >= MAX_STALE_MISSES ? 'stale' : 'up',
        uptime_sec: sw.metrics?.uptime_sec ?? null,
        ports_up: upCount,
        ports_total: ports.length
      });
      const parent = parentMap.get(sw.id);
      if (parent) {
        links.push({
          source: parent[0],
          target: sw.id,
          label: parent[1] ?? undefined,
          status: 'up'
        });
      }
    }

    // Multi-MAC classification sample integration point
    for (const sw of switches) {
      const byPort = new Map<number, string[]>();
      for (const f of sw.topo?.fdb ?? []) {
        const list = byPort.get(f.if_index) ?? [];
        list.push(f.mac);
        byPort.set(f.if_index, list);
      }
      for (const [ifIdx, macs] of byPort) {
        if (macs.length > 3) {
          const cls = classifyMultiMacPort(macs, this.oui);
          const hubId = `hub:${sw.id}:${String(ifIdx)}`;
          pushNode({
            id: hubId,
            name: `Port ${String(ifIdx)}`,
            type: 'hub',
            status: 'up',
            classification: classificationToJson(cls) as HubClassification
          });
          links.push({ source: sw.id, target: hubId, label: `Port${String(ifIdx)}` });
        }
      }
    }

    if (this.nvrData) {
      const nvrId = 'nvr:main';
      pushNode({
        id: nvrId,
        name: this.nvrData.device_name ?? 'NVR',
        type: 'nvr',
        ip: this.s.nvrHost,
        status: this.nvrLastErr ? 'stale' : 'up',
        mem_used_pct: this.nvrData.mem_used_pct,
        uptime_sec: this.nvrData.uptime_sec,
        hdd_temp_c: this.nvrData.hdd.temp_c ?? null,
        cameras_online: this.nvrData.cameras_online,
        cameras_total: this.nvrData.cameras_total,
        hdd: this.nvrData.hdd as unknown as TopologyNode['hdd'],
        details: {
          drives: this.nvrData.hdd.drives.map((d) => ({
            ...d,
            smart_status: d.smart_status ?? undefined
          }))
        }
      });
      const parentId = switches[0]?.id ?? routers[0]?.id;
      if (parentId) {
        links.push({ source: parentId, target: nvrId, label: 'NVR' });
      }
      for (const cam of this.nvrData.cameras) {
        const camId = `cam:${cam.id}`;
        pushNode({
          id: camId,
          name: `${cam.label} ${cam.name}`,
          type: 'camera',
          ip: cam.ip,
          status: cam.online ? 'up' : 'down'
        });
        links.push({ source: nvrId, target: camId });
      }
    }

    // Attach APs and Wi-Fi clients
    for (const ap of this.wifiData.aps) {
      const apId = `ap:${String(ap.mac ?? ap.ip ?? ap.name ?? 'ap')}`;
      pushNode({
        id: apId,
        name: String(ap.name ?? ap.model ?? 'AP'),
        type: 'ap',
        ip: typeof ap.ip === 'string' ? ap.ip : null,
        status: this.wifiData.stale ? 'stale' : 'up',
        cpu_pct: typeof ap.cpu_pct === 'number' ? ap.cpu_pct : null,
        mem_used_pct: typeof ap.mem_used_pct === 'number' ? ap.mem_used_pct : null
      });
      const parentId = routers[0]?.id;
      if (parentId) links.push({ source: parentId, target: apId, label: 'LAN AP' });
    }
    for (const cl of this.wifiData.clients) {
      const mac = normalizeMac(typeof cl.mac === 'string' ? cl.mac : null);
      const lease = mac ? this.dhcpLeases.get(mac) : undefined;
      const clId = `wifi:${mac ?? String(cl.ip ?? cl.name ?? Math.random())}`;
      const rssi = typeof cl.rssi === 'number' ? cl.rssi : null;
      const rawBand = typeof cl.band === 'string' ? cl.band : undefined;
      const band: WifiBand | undefined =
        rawBand === '2.4G' ||
        rawBand === '5G' ||
        rawBand === '6G' ||
        rawBand === 'wired' ||
        rawBand === 'backhaul' ||
        rawBand === 'unknown'
          ? rawBand
          : undefined;
      pushNode({
        id: clId,
        name: lease?.comment ?? lease?.hostname ?? String(cl.name ?? cl.ip ?? mac ?? 'Client'),
        type: 'wifi_client',
        ip: typeof cl.ip === 'string' ? cl.ip : lease?.ip ?? null,
        mac,
        status: 'up',
        band,
        rssi
      });
      const apId = typeof cl.ap_mac === 'string' ? `ap:${cl.ap_mac}` : nodes.find((n) => n.type === 'ap')?.id;
      if (apId) {
        links.push({
          source: apId,
          target: clId,
          band,
          rssi: rssi ?? undefined
        });
      }
    }

    const payload: TopologyPayload = {
      nodes,
      links,
      generated_at: Math.floor(Date.now() / 1000)
    };
    const serialized = JSON.stringify(payload);
    this.topologyPayload = payload;
    this.topologyEtag = `"${createHash('sha256').update(serialized).digest('hex').slice(0, 16)}"`;
  }

  public getHealth(): Record<string, unknown> {
    return {
      status: this.db.ping() ? 'ok' : 'degraded',
      db_ok: this.db.ping(),
      devices: this.devices.size,
      nvr_ok: this.s.nvrEnabled ? this.nvrLastErr === null : null,
      wifi_stale: this.wifiData.stale
    };
  }

  public getRouterPayload(): Record<string, unknown> {
    const r = this.devices.get('router');
    return r
      ? { id: r.id, name: r.name, ip: r.ip, age_sec: ageSec(r.last_ok_ts), ...(r.metrics ?? {}) }
      : { enabled: this.s.routerEnabled };
  }

  public getSwitchPayload(): Record<string, unknown> {
    const sw = this.devices.get('switch');
    return sw
      ? { id: sw.id, name: sw.name, ip: sw.ip, age_sec: ageSec(sw.last_ok_ts), ...(sw.metrics ?? {}) }
      : { enabled: this.s.switchEnabled };
  }

  public getRoutersPayload(): Record<string, unknown> {
    return {
      routers: [...this.devices.values()]
        .filter((d) => d.role === 'router')
        .map((r) => ({
          id: r.id,
          name: r.name,
          ip: r.ip,
          age_sec: ageSec(r.last_ok_ts),
          ...(r.metrics ?? {})
        }))
    };
  }

  public getSwitchesPayload(): Record<string, unknown> {
    return {
      switches: [...this.devices.values()]
        .filter((d) => d.role === 'switch')
        .map((sw) => ({
          id: sw.id,
          name: sw.name,
          ip: sw.ip,
          age_sec: ageSec(sw.last_ok_ts),
          ...(sw.metrics ?? {})
        }))
    };
  }

  public getWifiPayload(): Record<string, unknown> {
    return {
      ...this.wifiData,
      age_sec: ageSec(this.wifiData.last_ok_ts)
    };
  }

  public getNvrPayload(): Record<string, unknown> {
    return {
      enabled: this.s.nvrEnabled,
      age_sec: ageSec(this.nvrLastOkTs),
      error: this.nvrLastErr,
      ...(this.nvrData ?? {})
    };
  }

  public getTopologyPayload(): TopologyPayload {
    return this.topologyPayload;
  }
}
