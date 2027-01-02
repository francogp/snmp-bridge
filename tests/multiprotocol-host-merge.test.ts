import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import * as pollerLinuxCollector from '../src/server/pollerLinuxCollector.ts';
import { seedWarmHostState } from '../src/server/pollerSnapshotRestore.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import * as pollerWinCollector from '../src/server/pollerWinCollector.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { appendArpFallbackHosts } from '../src/server/topologyAnchoredHosts.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import type { TopologyBuildInput } from '../src/server/topologyBuildTypes.ts';
import { createNodePusher } from '../src/server/topologyNodeMerge.ts';
import {
  buildHostStatsIpsByMac,
  type HostBuildCtx,
  pickHostIpAndStats,
  resolveWifiClientStats
} from '../src/server/topologyNodes.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function makeSettings(envOverrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-merge-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'metrics.db');
  return {
    dbPath,
    settings: loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      LAN_CIDRS: '192.0.2.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      NODE_EXPORTER_ENABLED: 'false',
      ...envOverrides
    })
  };
}

function makeSwitchDevice(mac: string, ip: string): ManagedDevice {
  return {
    id: 'sw-1',
    name: 'Switch Core',
    role: 'switch',
    host: '192.0.2.2',
    ip: '192.0.2.2',
    macs: new Set(['48:8F:5A:F6:AB:F4']),
    provider: 'snmp',
    metrics: {
      model: 'CSS326',
      firmware: '2.16',
      ports: [{ if_index: 2, display: 'Port2', status: 'up', speed_mbps: 1000 }]
    },
    topo: {
      fdb: [{ if_index: 2, mac }],
      arp: [{ ip, mac }]
    },
    last_ok_ts: 1000,
    last_err: null,
    miss_count: 0,
    uptime_sec: 100
  } as unknown as ManagedDevice;
}

function makeBaseInput(overrides: Partial<TopologyBuildInput> = {}): TopologyBuildInput {
  const { settings } = makeSettings();
  return {
    settings,
    devices: new Map(),
    lldpById: new Map(),
    lastParents: new Map(),
    oui: new OuiResolver(null),
    nvrResults: new Map(),
    wifiData: { aps: [], clients: [], stale: false },
    dhcpLeases: new Map(),
    ...overrides
  };
}

function makeCtx(input: TopologyBuildInput, macIpPairs: readonly [string, string][]): HostBuildCtx {
  const allIpsByMac = new Map<string, string[]>();
  const lanArpByMac = new Map<string, string>();
  const lanArpMacsByIp = new Map<string, Set<string>>();
  for (const [mac, ip] of macIpPairs) {
    const list = allIpsByMac.get(mac) ?? [];
    list.push(ip);
    allIpsByMac.set(mac, list);
    lanArpByMac.set(mac, ip);
    const set = lanArpMacsByIp.get(ip) ?? new Set<string>();
    set.add(mac);
    lanArpMacsByIp.set(ip, set);
  }
  return {
    input,
    allIpsByMac,
    lanArpByMac,
    lanArpMacsByIp,
    managedIpToId: new Map(),
    dhcpOwnerNodesByIp: new Map(),
    hostStatsIpsByMac: buildHostStatsIpsByMac(
      input.settings.lanCidrs,
      input.hostSnmpStats,
      input.winHostData,
      input.linuxHostData
    )
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (openedDbs.length > 0) {
    try {
      openedDbs.pop()?.close();
    } catch {
      // closed
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('multi-protocol host telemetry merge', () => {
  it('merges snmpv3 + node_exporter preserving primary metrics and backfilling hardware + load_avg', () => {
    const mac = '24:5E:BE:41:1C:DE';
    const ip = '192.0.2.200';
    const sw = makeSwitchDevice(mac, ip);
    const input = makeBaseInput({
      devices: new Map([[sw.id, sw]]),
      localArpRows: [{ ip, mac }],
      hostSnmpStats: new Map([
        [
          ip,
          {
            cpu_pct: 63.5,
            mem_used_pct: 44.2,
            temp_c: 55,
            hdd_temp_c: 41,
            fan_rpm: 2400,
            model: 'TS-251D',
            firmware_version: '5.2.11',
            serial_number: 'Q208B33469',
            storage: [{ name: 'Volume Data1', free_gb: 8300, total_gb: 16000, used_pct: 48.3 }],
            storage_used_pct: 48.3,
            sys_name: 'FRANCO-NAS'
          }
        ]
      ]),
      linuxHostData: new Map([
        [
          ip,
          {
            cpu_pct: 12.1,
            load_avg: '0.45 · 0.30 · 0.20',
            model: 'TS-X53D',
            storage: [{ name: '/', free_gb: 10, total_gb: 20, used_pct: 50 }],
            storage_used_pct: 50,
            hardware: {
              cpu: [{ model: 'Intel Celeron J4025', cores: 2, threads: 2 }],
              ram_modules: [{ slot: 'DIMM0', size_gb: 8, speed_mhz: 2400, type: 'DDR4' }],
              disks: [{ model: 'ST18000NE000-2YY', size_gb: 16764, bus: 'SATA', media_type: 'HDD' }]
            }
          }
        ]
      ])
    });
    const { payload } = buildTopologyPayload(input);
    const nas = payload.nodes.find((n) => n.mac === mac);
    expect(nas).toBeDefined();
    expect(nas?.source).toBe('fdb+arp+snmpv3+node_exporter');
    expect(nas?.cpu_pct).toBe(63.5);
    expect(nas?.temp_c).toBe(55);
    expect(nas?.hdd_temp_c).toBe(41);
    expect(nas?.fan_rpm).toBe(2400);
    expect(nas?.model).toBe('TS-251D');
    expect(nas?.storage?.[0]?.name).toBe('Volume Data1');
    expect(nas?.load_avg).toBe('0.45 · 0.30 · 0.20');
    expect(nas?.hardware?.cpu?.[0]?.model).toBe('Intel Celeron J4025');
    expect(nas?.hardware?.disks).toHaveLength(1);
  });

  it('merges snmpv3 + win_exporter + node_exporter in canonical priority order', () => {
    const mac = '00:11:22:33:44:55';
    const ip = '192.0.2.55';
    const input = makeBaseInput({
      hostSnmpStats: new Map([[ip, { cpu_pct: 10, temp_c: 40 }]]),
      winHostData: new Map([[ip, { cpu_pct: 20, model: 'WinHost', memory_used_mb: 4096 }]]),
      linuxHostData: new Map([[ip, { cpu_pct: 30, model: 'LinHost', load_avg: '1.0 · 0.5 · 0.2' }]])
    });
    const ctx = makeCtx(input, [[mac, ip]]);
    const picked = pickHostIpAndStats(ctx, mac);
    expect(picked.statsSource).toBe('snmpv3');
    expect(picked.statsSources).toEqual(['snmpv3', 'win_exporter', 'node_exporter']);
    expect(picked.stats.cpu_pct).toBe(10);
    expect(picked.stats.model).toBe('WinHost');
    expect(picked.stats.memory_used_mb).toBe(4096);
    expect(picked.stats.load_avg).toBe('1.0 · 0.5 · 0.2');
  });

  it('merges multi-IP host stats, appends secondary matched IP to allIps, and skips foreign IP', () => {
    const mac = 'AA:BB:CC:11:22:33';
    const otherMac = 'AA:BB:CC:99:99:99';
    const ip1 = '192.0.2.60';
    const ip2 = '192.0.2.61';
    const foreignIp = '192.0.2.99';
    const input = makeBaseInput({
      hostSnmpStats: new Map([[ip1, { cpu_pct: 15, macs: [mac.toLowerCase()] }]]),
      linuxHostData: new Map([
        [ip2, { load_avg: '0.2 · 0.1 · 0.1', macs: [mac] }],
        [foreignIp, { load_avg: '9.9 · 9.9 · 9.9' }]
      ])
    });
    const ctx = makeCtx(input, [
      [mac, ip1],
      [mac, ip2],
      [otherMac, foreignIp]
    ]);
    const picked = pickHostIpAndStats(ctx, mac);
    expect(picked.ip).toBe(ip1);
    expect(picked.allIps).toContain(ip1);
    expect(picked.allIps).toContain(ip2);
    expect(picked.stats.load_avg).toBe('0.2 · 0.1 · 0.1');
    expect(picked.stats.macs).toEqual([mac]);
  });

  it('treats (host_description_present, host_description) as an indivisible pair in stats merge and node merge', () => {
    const mac = '02:AA:BB:CC:DD:01';
    const ip = '192.0.2.70';
    // Case A: primary present=true with null/empty must NOT be overwritten
    for (const emptyDesc of ['', null, undefined]) {
      const input = makeBaseInput({
        hostSnmpStats: new Map([
          [ip, { host_description_present: true, host_description: emptyDesc }]
        ]),
        linuxHostData: new Map([
          [ip, { host_description_present: true, host_description: 'ShouldNotMask' }]
        ])
      });
      const picked = pickHostIpAndStats(makeCtx(input, [[mac, ip]]), mac);
      expect(picked.stats.host_description_present).toBe(true);
      expect(picked.stats.host_description).toBe(emptyDesc);
    }

    // Case B: win_exporter present=false/null + node_exporter present=true/'Lab' copies BOTH
    const inputB = makeBaseInput({
      winHostData: new Map([[ip, { host_description_present: false, host_description: null }]]),
      linuxHostData: new Map([[ip, { host_description_present: true, host_description: 'Lab' }]])
    });
    const pickedB = pickHostIpAndStats(makeCtx(inputB, [[mac, ip]]), mac);
    expect(pickedB.stats.host_description_present).toBe(true);
    expect(pickedB.stats.host_description).toBe('Lab');

    // Case C: mergeFallbackMetrics does not leak loser.host_description_changed when winner has present=true
    const seen = new Set<string>();
    const nodes: TopologyNode[] = [];
    const push = createNodePusher(seen, nodes, undefined, new OuiResolver(null));
    push({
      id: `dev:${mac}`,
      name: 'Host',
      type: 'host',
      mac,
      ip,
      status: 'up',
      source: 'fdb+arp+snmpv3',
      host_description_present: true,
      host_description: undefined,
      host_description_changed: false
    });
    push({
      id: `dev:${mac}`,
      name: 'Host',
      type: 'host',
      mac,
      ip,
      status: 'up',
      source: 'arp+node_exporter',
      host_description_present: true,
      host_description: 'Other',
      host_description_changed: true
    });
    expect(nodes[0]?.host_description_present).toBe(true);
    expect(nodes[0]?.host_description).toBeUndefined();
    expect(nodes[0]?.host_description_changed).toBe(false);
  });

  it('preserves valid 0 values, backfills temp_c<=0/empty/[], and keeps storage/storage_used_pct paired', () => {
    const mac = '02:AA:BB:CC:DD:02';
    const ip = '192.0.2.71';
    const input = makeBaseInput({
      hostSnmpStats: new Map([
        [
          ip,
          {
            cpu_pct: 0,
            fan_rpm: 0,
            temp_c: 0,
            sys_contact: '   ',
            storage: [{ name: 'RAID1', free_gb: 500, total_gb: 1000, used_pct: 50 }],
            storage_used_pct: null
          }
        ]
      ]),
      linuxHostData: new Map([
        [
          ip,
          {
            cpu_pct: 99,
            fan_rpm: 1500,
            temp_c: 48,
            sys_contact: 'ops@lab',
            storage: [{ name: '/', free_gb: 1, total_gb: 10, used_pct: 90 }],
            storage_used_pct: 90
          }
        ]
      ])
    });
    const picked = pickHostIpAndStats(makeCtx(input, [[mac, ip]]), mac);
    expect(picked.stats.cpu_pct).toBe(0);
    expect(picked.stats.fan_rpm).toBe(0);
    expect(picked.stats.temp_c).toBe(48);
    expect(picked.stats.sys_contact).toBe('ops@lab');
    expect(picked.stats.storage_used_pct).toBeNull();

    // Reverse symmetric guard in mergeFallbackMetrics: winner storage_used_pct blocks loser.storage
    const seen = new Set<string>();
    const nodes: TopologyNode[] = [];
    const push = createNodePusher(seen, nodes, undefined, new OuiResolver(null));
    push({
      id: `dev:${mac}`,
      name: 'H',
      type: 'host',
      mac,
      ip,
      status: 'up',
      source: 'fdb+arp+snmpv3',
      storage: [],
      storage_used_pct: 42
    });
    push({
      id: `dev:${mac}`,
      name: 'H',
      type: 'host',
      mac,
      ip,
      status: 'up',
      source: 'arp+node_exporter',
      storage: [{ name: '/', free_gb: 1, total_gb: 10, used_pct: 90 }],
      storage_used_pct: 90
    });
    expect(nodes[0]?.storage_used_pct).toBe(42);
    expect(nodes[0]?.storage).toEqual([]);
  });

  it('merges partial HostHardwareInventory sub-sections in stats and node merge', () => {
    const mac = '02:AA:BB:CC:DD:03';
    const ip = '192.0.2.72';
    const input = makeBaseInput({
      hostSnmpStats: new Map([
        [
          ip,
          {
            hardware: {
              board: { manufacturer: 'QNAP', product: 'TS-251D' },
              cpu: []
            }
          }
        ]
      ]),
      linuxHostData: new Map([
        [
          ip,
          {
            hardware: {
              board: { manufacturer: 'Other', bios_version: '5.2.11' },
              cpu: [{ model: 'Celeron J4025', cores: 2, threads: 2 }],
              disks: [{ model: 'ST18000NE000-2YY', size_gb: 16764, bus: 'SATA', media_type: 'HDD' }]
            }
          }
        ]
      ])
    });
    const picked = pickHostIpAndStats(makeCtx(input, [[mac, ip]]), mac);
    const hw = picked.stats.hardware as TopologyNode['hardware'];
    expect(hw?.board?.manufacturer).toBe('QNAP');
    expect(hw?.board?.product).toBe('TS-251D');
    expect(hw?.board?.bios_version).toBe('5.2.11');
    expect(hw?.cpu?.[0]?.model).toBe('Celeron J4025');
    expect(hw?.disks?.[0]?.model).toBe('ST18000NE000-2YY');

    const seen = new Set<string>();
    const nodes: TopologyNode[] = [];
    const push = createNodePusher(seen, nodes, undefined, new OuiResolver(null));
    push({
      id: `dev:${mac}`,
      name: 'NAS',
      type: 'host',
      mac,
      ip,
      status: 'up',
      source: 'fdb+arp+snmpv3',
      hardware: { board: { manufacturer: 'QNAP', product: 'TS-251D' }, cpu: [] }
    });
    push({
      id: `dev:${mac}`,
      name: 'NAS',
      type: 'host',
      mac,
      ip,
      status: 'up',
      source: 'arp+node_exporter',
      hardware: {
        board: { bios_version: '5.2.11' },
        cpu: [{ model: 'Celeron J4025', cores: 2, threads: 2 }]
      }
    });
    expect(nodes[0]?.hardware?.board?.product).toBe('TS-251D');
    expect(nodes[0]?.hardware?.board?.bios_version).toBe('5.2.11');
    expect(nodes[0]?.hardware?.cpu?.[0]?.model).toBe('Celeron J4025');
  });

  it('keeps anchored+arp at rank 1, anchored+snmpv3+node_exporter at rank 3, and deduplicates source tokens in canonical order', () => {
    const seen = new Set<string>();
    const nodes: TopologyNode[] = [];
    const push = createNodePusher(seen, nodes, undefined, new OuiResolver(null));
    const mac = '02:AA:BB:CC:DD:04';
    push({
      id: `dev:${mac}`,
      name: 'H',
      type: 'host',
      mac,
      ip: '192.0.2.73',
      status: 'arp',
      source: 'anchored+arp'
    });
    const promotedToAnchoredMulti = push({
      id: `dev:${mac}`,
      name: 'H',
      type: 'host',
      mac,
      ip: '192.0.2.73',
      status: 'up',
      source: 'anchored+snmpv3+node_exporter'
    });
    expect(promotedToAnchoredMulti).toBe(true);
    expect(nodes[0]?.source).toBe('anchored+snmpv3+node_exporter');

    const seen2 = new Set<string>();
    const nodes2: TopologyNode[] = [];
    const push2 = createNodePusher(seen2, nodes2, undefined, new OuiResolver(null));
    push2({
      id: `dev:${mac}`,
      name: 'H',
      type: 'host',
      mac,
      ip: '192.0.2.73',
      status: 'up',
      source: 'fdb+arp+node_exporter'
    });
    push2({
      id: `dev:${mac}`,
      name: 'H',
      type: 'host',
      mac,
      ip: '192.0.2.73',
      status: 'up',
      source: 'arp+snmpv3'
    });
    expect(nodes2[0]?.source).toBe('fdb+arp+snmpv3+node_exporter');
  });

  it('formats ARP fallback multi-protocol source and keeps primary link label', () => {
    const mac = '02:AA:BB:CC:DD:05';
    const ip = '192.0.2.74';
    const router: ManagedDevice = {
      id: 'rt-1',
      name: 'Router',
      role: 'router',
      host: '192.0.2.1',
      provider: 'rest',
      last_ok_ts: 1000,
      last_err: null,
      miss_count: 0,
      uptime_sec: 100
    } as unknown as ManagedDevice;
    const input = makeBaseInput({
      devices: new Map([[router.id, router]]),
      hostSnmpStats: new Map([[ip, { cpu_pct: 20 }]]),
      linuxHostData: new Map([[ip, { load_avg: '0.1 · 0.1 · 0.1' }]])
    });
    const ctx = makeCtx(input, [[mac, ip]]);
    const nodes: TopologyNode[] = [];
    const links: TopologyLink[] = [];
    const push = createNodePusher(new Set(), nodes, undefined, input.oui);
    appendArpFallbackHosts([router], ctx, new Set(), push, links);
    expect(nodes[0]?.source).toBe('arp+snmpv3+node_exporter');
    expect(links[0]?.label).toBe('WAN / SNMPv3');
  });

  it('resolves wifi_client multi-protocol stats and isolates NAT-isolated clients', () => {
    const mac = '02:AA:BB:CC:DD:06';
    const ip = '192.0.2.75';
    const input = makeBaseInput({
      hostSnmpStats: new Map([[ip, { cpu_pct: 12 }]]),
      linuxHostData: new Map([[ip, { load_avg: '0.3 · 0.2 · 0.1' }]])
    });
    const ctx = makeCtx(input, [[mac, ip]]);
    const res = resolveWifiClientStats(ctx, mac, ip, false);
    expect(res.statsSource).toBe('snmpv3');
    expect(res.statsSources).toEqual(['snmpv3', 'node_exporter']);
    expect(res.stats.load_avg).toBe('0.3 · 0.2 · 0.1');

    const isolated = resolveWifiClientStats(ctx, mac, ip, true);
    expect(isolated.statsSource).toBeNull();
    expect(isolated.statsSources).toEqual([]);
  });

  it('skips duplicate device_samples writes in collectLinuxOnce/collectWinOnce when higher-priority source exists', async () => {
    const { dbPath, settings } = makeSettings({
      WIN_EXPORTER_ENABLED: 'true',
      NODE_EXPORTER_ENABLED: 'true'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();
    openedDbs.push(db);
    const writeSpy = vi.spyOn(db, 'writeDeviceSample');
    const snmp = new SnmpClient(settings);
    const noopTplink = {
      poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
      shutdown: () => {}
    };
    const state = new BridgeState(settings, db, snmp, noopTplink);
    state.hostSnmpStats.set('192.0.2.80', { cpu_pct: 50 });

    vi.spyOn(pollerWinCollector, 'collectAllWinHosts').mockImplementation(async (arg) => {
      arg.onSample?.(1000, '192.0.2.80', 10, 20, 100, null);
      arg.onSample?.(1000, '192.0.2.81', 11, 21, 100, 50);
    });
    vi.spyOn(pollerLinuxCollector, 'collectAllLinuxHosts').mockImplementation(async (arg) => {
      arg.onSample?.(1000, '192.0.2.80', 12, 22, 100, null);
      arg.onSample?.(1000, '192.0.2.81', 13, 23, 100, null);
      arg.onSample?.(1000, '192.0.2.82', 14, 24, 100, 40);
    });

    await state.collectWinOnce({ skipRebuild: true });
    state.winHostData.set('192.0.2.81', { cpu_pct: 11 });
    await state.collectLinuxOnce({ skipRebuild: true });

    const writtenIps = writeSpy.mock.calls.map((c) => c[1]);
    expect(writtenIps).toEqual(['192.0.2.81', '192.0.2.82']);
  });

  it('seedWarmHostState only seeds hosts with snmpv3 source token and numeric metrics', () => {
    const target = {
      printerData: new Map(),
      lastLocalArpByMac: new Map(),
      hostSnmpStats: new Map<string, Record<string, unknown>>(),
      isInLanCidrs: () => true
    };
    seedWarmHostState(
      target,
      [
        {
          id: 'dev:02:00:00:00:00:01',
          name: 'Pure Exporter',
          type: 'host',
          mac: '02:00:00:00:00:01',
          ip: '192.0.2.90',
          status: 'up',
          source: 'fdb+arp+node_exporter',
          cpu_pct: 10,
          mem_used_pct: 20
        },
        {
          id: 'dev:02:00:00:00:00:02',
          name: 'SNMP Host',
          type: 'host',
          mac: '02:00:00:00:00:02',
          ip: '192.0.2.91',
          status: 'up',
          source: 'fdb+arp+snmpv3+node_exporter',
          cpu_pct: 42
        }
      ],
      1000
    );
    expect(target.hostSnmpStats.has('192.0.2.90')).toBe(false);
    expect(target.hostSnmpStats.has('192.0.2.91')).toBe(true);
    expect(target.hostSnmpStats.get('192.0.2.91')?.cpu_pct).toBe(42);
    expect('mem_used_pct' in (target.hostSnmpStats.get('192.0.2.91') ?? {})).toBe(false);
  });
});
