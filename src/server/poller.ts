/**
 * Core polling orchestrator, multi-device tree inference, and topology builder.
 */
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isPublicIp } from './ipUtils.ts';

import { normalizeMac } from '../shared/mac.ts';
import type { MeshAp, MeshClient, TopologyPayload } from '../shared/types.ts';
import { isIpInCidr, type Settings } from './config.ts';
import type { MetricsDB, NodeOverride } from './db.ts';
import { collectDhcpLeases, type DhcpLeaseEntry } from './dhcpClient.ts';
import { collectNvr, type NvrPayload } from './nvrClient.ts';
import { OuiResolver } from './portClassifier.ts';
import type { SnmpClient } from './snmpClient.ts';
import type { LldpNeighbor, SnmpInterfaceMetric, SnmpSwitchPortMetric } from './snmpTypes.ts';
import { buildTopologyPayload, WAN_NAME_RE } from './topologyBuilder.ts';
import {
  computeCpuDeltaPct,
  parseHardwareExporterMetrics,
  parseWindowsExporterMetrics,
  probeWindowsEndpoint,
  WIN_BACKOFF_SEC
} from './winExporterClient.ts';

const IPV4_FAMILY = 4;
const DEFAULT_NEG_BACKOFF_SEC = 300;
const FORCE_REFRESH_COOLDOWN_SEC = 10;
const NEG_BACKOFF_SCHEDULE = [300, 1800, 7200] as const;
const MAX_SWEEP_HOSTS = 1024;
const INITIAL_DISCOVERY_DELAY_MS = 2000;
const MS_PER_SECOND = 1000;

function readLocalArpTable(): Array<{ ip: string; mac: string }> {
  try {
    const raw = readFileSync('/proc/net/arp', 'utf8');
    const out: Array<{ ip: string; mac: string }> = [];
    for (const line of raw.split(/\r?\n/).slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const ipStr = parts[0] ?? '';
      const mac = normalizeMac(parts[3]);
      if (ipStr && mac && mac !== '00:00:00:00:00:00') {
        out.push({ ip: ipStr, mac });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function expandIpv4CidrHosts(cidr: string, maxHosts: number): string[] {
  const slashIdx = cidr.indexOf('/');
  if (slashIdx <= 0) return [];
  const ipStr = cidr.slice(0, slashIdx).trim();
  const prefix = Number.parseInt(cidr.slice(slashIdx + 1), 10);
  if (isIP(ipStr) !== IPV4_FAMILY || Number.isNaN(prefix) || prefix < 23 || prefix > 32) return [];
  const octs = ipStr.split('.').map((p) => Number.parseInt(p, 10));
  const base =
    (((octs[0] ?? 0) << 24) | ((octs[1] ?? 0) << 16) | ((octs[2] ?? 0) << 8) | (octs[3] ?? 0)) >>>
    0;
  const total = 2 ** (32 - prefix);
  const net = prefix === 32 ? base : (base & ((0xffffffff << (32 - prefix)) >>> 0)) >>> 0;
  const start = prefix >= 31 ? net : net + 1;
  const end = prefix >= 31 ? net + total - 1 : net + total - 2;
  const out: string[] = [];
  for (let addr = start; addr <= end && out.length < maxHosts; addr++) {
    out.push(
      `${String((addr >>> 24) & 255)}.${String((addr >>> 16) & 255)}.${String((addr >>> 8) & 255)}.${String(addr & 255)}`
    );
  }
  return out;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  const limit = Math.max(1, concurrency);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      if (cur !== undefined) await fn(cur);
    }
  });
  await Promise.all(workers);
}

export interface TplinkClientLike {
  poll(): Promise<{
    aps: MeshAp[];
    clients: MeshClient[];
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

export { isPublicIp };

export function negBackoffSec(failCount: number): number {
  const idx = Math.min(Math.max(0, failCount - 1), NEG_BACKOFF_SCHEDULE.length - 1);
  return NEG_BACKOFF_SCHEDULE[idx] ?? DEFAULT_NEG_BACKOFF_SEC;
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

function ageSec(
  ts: number | null,
  nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
): number | null {
  if (ts === null) return null;
  return Math.max(0, nowSec - ts);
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
    aps: MeshAp[];
    clients: MeshClient[];
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  } = { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };

  public winHostData = new Map<string, Record<string, unknown>>();
  public winBackoffUntil = new Map<string, number>();
  public hwBackoffUntil = new Map<string, number>();
  private winPrevCpu = new Map<string, readonly [number, number]>();
  private prevRates = new Map<
    string,
    readonly [number, number | null, number | null, number | null]
  >();

  public switchLiveName: string | null = null;
  public hostSnmpStats = new Map<string, Record<string, unknown>>();
  public nodeOverrides = new Map<string, NodeOverride>();
  public initialDiscoveryDone: boolean;
  private ipToDevId = new Map<string, string>();
  private negCache = new Map<string, { mac: string | null; fails: number; retryAtMono: number }>();
  private discoveryInFlight = false;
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
    this.initialDiscoveryDone = !settings.snmpDiscoveryEnabled;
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
    this.nodeOverrides = this.db.getNodeOverrides();
    void this.oui.refreshIfStale();
    void this.pollAllOnce();
    if (this.s.snmpDiscoveryEnabled) {
      const initDisc = setTimeout(() => {
        void this.refreshDeviceIdentities().then(() => this.discoverDevicesOnce());
      }, INITIAL_DISCOVERY_DELAY_MS);
      initDisc.unref();
      this.timers.push(initDisc);
    }
    const metricsTimer = setInterval(() => {
      void this.collectMetricsOnce();
    }, this.s.snmpMetricsInterval * MS_PER_SECOND);
    metricsTimer.unref();
    this.timers.push(metricsTimer);

    const topoTimer = setInterval(() => {
      void this.collectTopoOnce();
    }, this.s.snmpTopoInterval * MS_PER_SECOND);
    topoTimer.unref();
    this.timers.push(topoTimer);

    if (this.s.snmpDiscoveryEnabled) {
      const discoveryTimer = setInterval(() => {
        void this.discoverDevicesOnce();
      }, this.s.snmpDiscoveryInterval * MS_PER_SECOND);
      discoveryTimer.unref();
      this.timers.push(discoveryTimer);
    }

    if (this.s.tplinkEnabled) {
      const wifiTimer = setInterval(() => {
        void this.collectWifiOnce();
      }, this.s.tplinkPollInterval * MS_PER_SECOND);
      wifiTimer.unref();
      this.timers.push(wifiTimer);
    }

    if (this.s.nvrEnabled) {
      const nvrTimer = setInterval(() => {
        void this.collectNvrOnce();
      }, this.s.nvrPollInterval * MS_PER_SECOND);
      nvrTimer.unref();
      this.timers.push(nvrTimer);
    }

    const cleanupTimer = setInterval(() => {
      try {
        this.db.cleanupOld();
      } catch {
        // Keep loop alive
      }
    }, this.s.dbCleanupInterval * MS_PER_SECOND);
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
      this.ipToDevId.set(this.s.routerHost, 'router');
    }
    if (this.s.switchEnabled && this.s.switchHost) {
      this.ensureDevice('switch', this.s.switchHost, this.s.switchName, 'switch', '2c');
      this.ipToDevId.set(this.s.switchHost, 'switch');
    }
  }

  private collectManagedIps(): Set<string> {
    const out = new Set<string>();
    for (const d of this.devices.values()) out.add(d.ip);
    return out;
  }

  private collectSweepCandidates(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (ip: string): void => {
      const s = ip.trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    };
    if (this.s.routerHost) add(this.s.routerHost);
    if (this.s.switchHost) add(this.s.switchHost);
    for (const ovHost of this.s.snmpPortOverrides.keys()) add(ovHost);
    for (const d of this.devices.values()) {
      for (const row of d.topo?.arp ?? []) {
        if (row.ip) add(row.ip);
      }
    }
    let budget = MAX_SWEEP_HOSTS;
    for (const cidr of this.s.lanCidrs) {
      if (budget <= 0) break;
      for (const ip of expandIpv4CidrHosts(cidr.raw, budget)) {
        if (!seen.has(ip)) {
          seen.add(ip);
          out.push(ip);
          budget -= 1;
        }
      }
    }
    return out;
  }

  public async refreshDeviceIdentities(): Promise<void> {
    const targets = [...this.devices.values()];
    if (!targets.length) return;
    await runWithConcurrency(targets, this.s.snmpPollConcurrency, async (dev) => {
      const info = await this.snmp.probeDevice(dev.ip);
      if (!info) return;
      if (info.sys_name.trim()) dev.name = info.sys_name.trim();
      if (info.sys_descr.trim()) dev.sys_descr = info.sys_descr.trim();
      if (dev.id === 'switch') this.switchLiveName = dev.name;
      if (info.role === 'router' || info.role === 'switch') {
        dev.role = info.role;
      }
      dev.version = info.version;
    });
    this.rebuildTopology();
  }

  public async discoverDevicesOnce(): Promise<void> {
    if (!this.s.snmpDiscoveryEnabled || this.discoveryInFlight) return;
    this.discoveryInFlight = true;
    try {
      const nowMono = performance.now() / MS_PER_SECOND;
      const arpMacByIp = new Map<string, string>();
      for (const d of this.devices.values()) {
        for (const row of d.topo?.arp ?? []) {
          if (row.ip && row.mac) arpMacByIp.set(row.ip, row.mac);
        }
      }
      const managedIps = this.collectManagedIps();
      const candidates: string[] = [];
      for (const ipStr of this.collectSweepCandidates()) {
        if (managedIps.has(ipStr) && this.ipToDevId.has(ipStr)) continue;
        const curMac = arpMacByIp.get(ipStr) ?? null;
        const neg = this.negCache.get(ipStr);
        if (neg) {
          if (curMac && neg.mac && curMac !== neg.mac) {
            this.negCache.delete(ipStr);
          } else if (nowMono < neg.retryAtMono) {
            continue;
          }
        }
        candidates.push(ipStr);
      }

      let discoveredBatch = 0;
      await runWithConcurrency(candidates, this.s.snmpDiscoveryConcurrency, async (ipStr) => {
        const info = await this.snmp.probeDevice(ipStr);
        if (info && (info.role === 'router' || info.role === 'switch')) {
          const did = `${info.role}:${ipStr}`;
          const dev = this.ensureDevice(
            did,
            ipStr,
            info.sys_name.trim() || ipStr,
            info.role,
            info.version
          );
          dev.sys_descr = info.sys_descr.trim();
          this.ipToDevId.set(ipStr, did);
          this.negCache.delete(ipStr);
          discoveredBatch += 1;
          this.rebuildTopology();
        } else {
          const prev = this.negCache.get(ipStr);
          const fails = (prev?.fails ?? 0) + 1;
          this.negCache.set(ipStr, {
            mac: arpMacByIp.get(ipStr) ?? null,
            fails,
            retryAtMono: nowMono + negBackoffSec(fails)
          });
        }
      });

      if (discoveredBatch > 0) {
        await this.collectMetricsOnce();
        await this.collectTopoOnce();
      }
      if (!this.initialDiscoveryDone) {
        this.initialDiscoveryDone = true;
        this.rebuildTopology();
      }
    } finally {
      this.discoveryInFlight = false;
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
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    const monoNow = performance.now() / MS_PER_SECOND;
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
            this.db.writeRouterSample(
              nowTs,
              m.cpu_pct,
              m.mem_used_pct,
              m.uptime_sec,
              m.temp_c ?? null
            );
          }
          this.db.writeDeviceSample(
            nowTs,
            dev.id,
            m.cpu_pct,
            m.mem_used_pct,
            m.uptime_sec,
            m.temp_c ?? null
          );
          this.db.writeInterfaceSamples(
            interfaces.map(
              (it) =>
                [
                  nowTs,
                  dev.id,
                  it.name,
                  it.status,
                  it.speed_mbps,
                  it.rx_mbps ?? null,
                  it.tx_mbps ?? null
                ] as const
            )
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
          if (m.temp_c !== null && m.temp_c !== undefined && m.temp_c > 0) {
            this.db.writeDeviceSample(nowTs, dev.id, null, null, m.uptime_sec, m.temp_c);
          }
          this.db.writeInterfaceSamples(
            ports.map(
              (p) =>
                [
                  nowTs,
                  dev.id,
                  p.port,
                  p.status,
                  p.speed_mbps,
                  p.rx_mbps ?? null,
                  p.tx_mbps ?? null
                ] as const
            )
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
              dev.metrics.uptime_sec ?? null,
              dev.metrics.temp_c ?? null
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
    const devs = [...this.devices.values()];
    await runWithConcurrency(devs, this.s.snmpPollConcurrency, async (dev) => {
      try {
        if (dev.role === 'router') {
          const topo = await this.snmp.collectRouterTopo(dev.ip);
          dev.topo = topo;
          for (const m of topo.router_macs) dev.macs.add(m);
        } else if (dev.role === 'switch') {
          const topo = await this.snmp.collectSwitchTopo(dev.ip, dev.version);
          dev.topo = topo;
          if (topo.bridge_mac) dev.macs.add(topo.bridge_mac);
          if (!/swos/i.test(dev.sys_descr)) {
            this.lldpById.set(dev.id, await this.snmp.collectLldpNeighbors(dev.ip, dev.version));
          }
        }
      } catch {
        // Keep last topology snapshot
      }
    });
    this.rebuildTopology();

    // Auto-discover SNMPv3 metrics on LAN + public/DMZ hosts across all routers
    if (this.s.routerSnmpUser && this.s.routerSnmpAuthPass && this.s.routerSnmpPrivPass) {
      const managedIps = this.collectManagedIps();
      const candidateSet = new Set<string>();
      for (const dev of this.devices.values()) {
        if (dev.role !== 'router') continue;
        for (const row of dev.topo?.arp ?? []) {
          if (row.ip && this.isInLanCidrs(row.ip) && !managedIps.has(row.ip)) {
            candidateSet.add(row.ip);
          }
        }
      }
      for (const ovHost of this.s.snmpPortOverrides.keys()) {
        if (!managedIps.has(ovHost)) candidateSet.add(ovHost);
      }
      const probeList = [...candidateSet].sort();
      const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      await runWithConcurrency(probeList, this.s.snmpDiscoveryConcurrency, async (ipStr) => {
        const stats = await this.snmp.probeHostSnmpv3(ipStr);
        if (stats) {
          this.hostSnmpStats.set(ipStr, stats);
          const cpu = typeof stats.cpu_pct === 'number' ? stats.cpu_pct : null;
          const mem = typeof stats.mem_used_pct === 'number' ? stats.mem_used_pct : null;
          const up = typeof stats.uptime_sec === 'number' ? stats.uptime_sec : null;
          const temp = typeof stats.temp_c === 'number' ? stats.temp_c : null;
          this.db.writeDeviceSample(nowTs, ipStr, cpu, mem, up, temp);
        } else {
          this.hostSnmpStats.delete(ipStr);
        }
      });
      this.rebuildTopology();
    }
  }

  public async collectWifiOnce(): Promise<void> {
    if (!this.s.tplinkEnabled) return;
    this.wifiData = await this.tplink.poll();
    this.rebuildTopology();
  }

  public async collectNvrOnce(): Promise<void> {
    if (!this.s.nvrEnabled) return;
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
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

  private collectWinCandidateIps(): Set<string> {
    const candidateIps = new Set<string>();
    for (const d of this.devices.values()) {
      for (const a of d.topo?.arp ?? []) {
        if (this.isInLanCidrs(a.ip)) candidateIps.add(a.ip);
      }
    }
    for (const lease of this.dhcpLeases.values()) {
      if (lease.ip && this.isInLanCidrs(lease.ip)) candidateIps.add(lease.ip);
    }
    return candidateIps;
  }

  private async probeWithBackoff(
    ip: string,
    port: number,
    backoffMap: Map<string, number>,
    nowTs: number
  ): Promise<string | null> {
    const text = await probeWindowsEndpoint(ip, port);
    if (text === null) backoffMap.set(ip, nowTs + WIN_BACKOFF_SEC);
    else backoffMap.delete(ip);
    return text;
  }

  private async collectSingleWinHost(ip: string, nowTs: number): Promise<void> {
    const wasWinBo = (this.winBackoffUntil.get(ip) ?? 0) > nowTs;
    const wasHwBo = (this.hwBackoffUntil.get(ip) ?? 0) > nowTs;
    const winText = wasWinBo
      ? null
      : await this.probeWithBackoff(ip, this.s.winExporterPort, this.winBackoffUntil, nowTs);
    if (winText === null) {
      if (!wasWinBo) {
        this.winHostData.delete(ip);
        this.winPrevCpu.delete(ip);
      }
      return;
    }
    const hwText = wasHwBo
      ? null
      : await this.probeWithBackoff(ip, this.s.hwExporterPort, this.hwBackoffUntil, nowTs);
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
  }

  public async collectWinOnce(): Promise<void> {
    if (!this.s.winExporterEnabled) return;
    const nowTs = Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND;
    const ips = [...this.collectWinCandidateIps()];
    await runWithConcurrency(ips, this.s.snmpDiscoveryConcurrency, async (ip) => {
      await this.collectSingleWinHost(ip, nowTs);
    });
  }

  public async forceRefresh(): Promise<{ refreshed: boolean; cooldown_remaining_sec?: number }> {
    const monoNow = performance.now() / MS_PER_SECOND;
    const elapsed = monoNow - this.lastRefreshMono;
    if (elapsed < FORCE_REFRESH_COOLDOWN_SEC && this.lastRefreshMono > 0) {
      return {
        refreshed: false,
        cooldown_remaining_sec: Math.ceil(FORCE_REFRESH_COOLDOWN_SEC - elapsed)
      };
    }
    this.lastRefreshMono = monoNow;
    this.negCache.clear();
    this.nodeOverrides = this.db.getNodeOverrides();
    await this.refreshDeviceIdentities();
    await this.pollAllOnce();
    return { refreshed: true };
  }

  public getSwitchPortLabels(): Map<string, string> {
    const sw = this.devices.get('switch');
    const out = new Map<string, string>();
    for (const p of sw?.metrics?.ports ?? []) {
      out.set(p.port, p.display);
    }
    return out;
  }

  public rebuildTopology(): void {
    const { payload, etag } = buildTopologyPayload({
      settings: this.s,
      devices: this.devices,
      lldpById: this.lldpById,
      lastParents: this.lastParents,
      oui: this.oui,
      nvrData: this.nvrData,
      nvrLastErr: this.nvrLastErr,
      wifiData: this.wifiData,
      dhcpLeases: this.dhcpLeases,
      hostSnmpStats: this.hostSnmpStats,
      nodeOverrides: this.nodeOverrides,
      localArpRows: readLocalArpTable(),
      initialDiscoveryDone: this.initialDiscoveryDone
    });
    this.topologyPayload = payload;
    this.topologyEtag = etag;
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
      ? { id: r.id, name: r.name, ip: r.ip, age_sec: ageSec(r.last_ok_ts), ...r.metrics }
      : { enabled: this.s.routerEnabled };
  }

  public getSwitchPayload(): Record<string, unknown> {
    const sw = this.devices.get('switch');
    return sw
      ? { id: sw.id, name: sw.name, ip: sw.ip, age_sec: ageSec(sw.last_ok_ts), ...sw.metrics }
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
          ...r.metrics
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
          ...sw.metrics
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
      ...this.nvrData
    };
  }

  public getTopologyPayload(): TopologyPayload {
    return this.topologyPayload;
  }

  public getDeviceDisplayName(devId: string): string {
    const ov = this.nodeOverrides.get(devId)?.display_name?.trim();
    if (ov) return ov;
    const byNodeId = this.topologyPayload.nodes.find((n) => n.id === devId);
    if (byNodeId && byNodeId.name.trim()) return byNodeId.name.trim();
    const byIp = this.topologyPayload.nodes.find((n) => n.ip === devId);
    if (byIp && byIp.name.trim()) return byIp.name.trim();
    const dev = this.devices.get(devId);
    if (dev && dev.name.trim()) return dev.name.trim();
    return devId;
  }

  public getSwitchDeviceIds(): string[] {
    return [...this.devices.values()].filter((d) => d.role === 'switch').map((d) => d.id);
  }

  public getAllSwitchPortLabels(): Map<string, Map<string, string>> {
    const out = new Map<string, Map<string, string>>();
    for (const dev of this.devices.values()) {
      if (dev.role !== 'switch') continue;
      const labels = new Map<string, string>();
      for (const p of dev.metrics?.ports ?? []) {
        if (p.port && p.display) labels.set(p.port, p.display);
      }
      out.set(dev.id, labels);
    }
    return out;
  }
}
