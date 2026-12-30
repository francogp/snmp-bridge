import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import type { CollectorHealthSnapshot } from '../src/server/telegramEvaluator.ts';
import { clipIntervalsToWindow, computeActivitySummary } from '../src/shared/activityIntervals.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function createTestState() {
  const dir = mkdtempSync(join(tmpdir(), 'sb-poller-sim-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.db'), 30);
  db.open();
  openedDbs.push(db);
  const settings = loadSettings({
    BRIDGE_API_KEY: 'test-api-key-for-poller-activity-simulation-0123456789',
    ...TEST_AUTH_ENV,
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    TPLINK_ENABLED: 'false',
    NVR_ENABLED: 'false',
    PRINTER_ENABLED: 'false',
    OFFLINE_RETENTION_HOURS: '24',
    ACTIVITY_RETENTION_DAYS: '30'
  });
  const snmp = new SnmpClient(settings);
  const noopTplink = {
    poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
    shutdown: () => {}
  };
  const state = new BridgeState(settings, db, snmp, noopTplink);
  state.setLocalArpReader(() => []);
  return { state, db };
}

function healthyCollector(): CollectorHealthSnapshot {
  return {
    wifiStale: false,
    nvrStale: false,
    printerStale: false,
    failingPrinterNodeIds: new Set(),
    failingManagedDeviceIds: new Set()
  };
}

function internalsOf(state: BridgeState) {
  return state as unknown as {
    syncActivityIntervals: (
      nodes: readonly TopologyNode[],
      health: CollectorHealthSnapshot,
      nowTs: number
    ) => void;
    lastOnlineTs: Map<string, number>;
    lastKnownNodes: Map<string, TopologyNode>;
    offlineNodes: Map<string, unknown>;
    syncOfflineTransitions: (
      liveConnectedIds: ReadonlySet<string>,
      presentIds: ReadonlySet<string>,
      nowTs: number
    ) => void;
  };
}

afterEach(() => {
  while (openedDbs.length > 0) {
    try {
      openedDbs.pop()?.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('poller multi-poll activity & connectivity simulations', () => {
  it('simulates NAS Franco (anchored+arp critical): up 2h -> arp 10h -> absent 2h -> up 1h', () => {
    const { state, db } = createTestState();
    const internal = internalsOf(state);
    const id = 'dev:24:5E:BE:41:1C:DE';
    const base = 1_798_600_000;
    const HOUR = 3600;
    const health = healthyCollector();

    const nasUp: TopologyNode = {
      id,
      name: 'NAS Franco',
      type: 'host',
      status: 'up',
      source: 'fdb+arp',
      alert_mode: 'critical'
    };
    const nasArp: TopologyNode = {
      id,
      name: 'NAS Franco',
      type: 'host',
      status: 'arp',
      source: 'anchored+arp',
      alert_mode: 'critical'
    };

    // 0h -> 2h: online
    internal.syncActivityIntervals([nasUp], health, base);
    internal.lastOnlineTs.set(id, base + HOUR);
    internal.lastKnownNodes.set(id, nasUp);
    internal.syncActivityIntervals([nasUp], health, base + HOUR);

    // 2h -> 12h: powered off, lingering in router ARP cache (status: 'arp')
    // Must stay present in presentIds (no offline_retained duplicate) and NOT bump lastOnlineTs
    for (let h = 2; h < 12; h++) {
      internal.syncOfflineTransitions(new Set(), new Set([id]), base + h * HOUR);
      internal.syncActivityIntervals([nasArp], health, base + h * HOUR);
    }
    expect(internal.lastOnlineTs.get(id)).toBe(base + HOUR);
    expect(internal.offlineNodes.has(id)).toBe(false);

    // 12h -> 14h: evicted from ARP cache (absent)
    internal.syncOfflineTransitions(new Set(), new Set(), base + 12 * HOUR);
    internal.syncActivityIntervals([], health, base + 12 * HOUR);
    internal.syncActivityIntervals([], health, base + 13 * HOUR);

    // 14h -> 15h: powered back on
    internal.syncActivityIntervals([nasUp], health, base + 14 * HOUR);

    const rows = db.queryActivityIntervals(id, base, base + 15 * HOUR);
    expect(rows).toEqual([
      { start_ts: base, end_ts: base + 2 * HOUR, state: 'up' },
      { start_ts: base + 2 * HOUR, end_ts: base + 14 * HOUR, state: 'down' },
      { start_ts: base + 14 * HOUR, end_ts: null, state: 'up' }
    ]);
    const summary = computeActivitySummary(clipIntervalsToWindow(rows, base, base + 15 * HOUR));
    expect(summary).toEqual({
      uptime_pct: 20,
      online_sec: 3 * HOUR,
      transitions: 2
    });
  });

  it('simulates non-critical arp_fallback laptop and anchored_wol standby without false green bars', () => {
    const { state, db } = createTestState();
    const internal = internalsOf(state);
    const health = healthyCollector();
    const base = 1_798_600_000;
    const laptopId = 'dev:AA:BB:CC:DD:EE:10';
    const wolId = 'dev:AA:BB:CC:DD:EE:20';

    const laptopUp: TopologyNode = {
      id: laptopId,
      name: 'Laptop',
      type: 'host',
      status: 'up',
      source: 'fdb+arp'
    };
    const laptopArp: TopologyNode = {
      id: laptopId,
      name: 'Laptop',
      type: 'host',
      status: 'arp',
      source: 'arp_fallback'
    };
    const wolStandby: TopologyNode = {
      id: wolId,
      name: 'PC-WOL',
      type: 'host',
      status: 'down',
      source: 'anchored_wol',
      wol_enabled: true,
      wol_standby: true
    };
    const wolUp: TopologyNode = {
      id: wolId,
      name: 'PC-WOL',
      type: 'host',
      status: 'up',
      source: 'anchored+win_exporter',
      wol_enabled: true
    };

    internal.syncActivityIntervals([laptopUp, wolStandby], health, base);
    internal.syncActivityIntervals([laptopArp, wolStandby], health, base + 3600);
    internal.syncActivityIntervals([wolStandby], health, base + 7200);
    internal.syncActivityIntervals([laptopUp, wolUp], health, base + 10_800);

    expect(db.queryActivityIntervals(laptopId, base, base + 14_400)).toEqual([
      { start_ts: base, end_ts: base + 3600, state: 'up' },
      { start_ts: base + 3600, end_ts: base + 10_800, state: 'down' },
      { start_ts: base + 10_800, end_ts: null, state: 'up' }
    ]);
    expect(db.queryActivityIntervals(wolId, base, base + 14_400)).toEqual([
      { start_ts: base, end_ts: base + 10_800, state: 'down' },
      { start_ts: base + 10_800, end_ts: null, state: 'up' }
    ]);
  });

  it('freezes activity for absent wifi_client, camera, and printer nodes across 2+ stale collector polls', () => {
    const { state, db } = createTestState();
    const internal = internalsOf(state);
    const t0 = 1_798_600_000;

    const wifiNode: TopologyNode = {
      id: 'dev:AA:AA:AA:AA:AA:01',
      name: 'Notebook Celia',
      type: 'wifi_client',
      status: 'up',
      source: 'wifi+win_exporter'
    };
    const camNode: TopologyNode = {
      id: 'cam:1',
      name: 'Frente',
      type: 'camera',
      status: 'up'
    };
    const printerNode: TopologyNode = {
      id: 'dev:BB:BB:BB:BB:BB:02',
      name: 'Brother',
      type: 'host',
      status: 'up',
      source: 'fdb+arp+snmpv2c',
      printer: {
        snmp_version: '2c',
        ip: '192.168.88.50',
        sys_descr: null,
        sys_object_id: null,
        sys_name: null,
        location: null,
        uptime_sec: null,
        model: null,
        serial_number: null,
        printer_name: null,
        hr_status: 'idle',
        error_flags: [],
        display_text: null,
        total_pages: 10,
        power_on_pages: null,
        supplies: [],
        input_trays: [],
        output_trays: [],
        covers: [],
        alerts: [],
        languages: [],
        net_rx_bytes: null,
        net_tx_bytes: null,
        polled_at: t0,
        brother: null
      }
    };

    // Baseline poll: all 3 are online
    internal.syncActivityIntervals([wifiNode, camNode, printerNode], healthyCollector(), t0);

    // 2 consecutive polls where all 3 disappear while their collectors are stale
    const staleHealth: CollectorHealthSnapshot = {
      wifiStale: true,
      nvrStale: true,
      printerStale: true,
      failingPrinterNodeIds: new Set(),
      failingManagedDeviceIds: new Set()
    };
    // Poll 1: nodes STILL present with 'down' while collectors are stale -> frozen
    internal.syncActivityIntervals(
      [
        { ...wifiNode, status: 'down' },
        { ...camNode, status: 'down' },
        { ...printerNode, status: 'down' }
      ],
      staleHealth,
      t0 + 30
    );
    // 2 consecutive polls where all 3 disappear while their collectors are stale -> frozen
    internal.syncActivityIntervals([], staleHealth, t0 + 60);
    internal.syncActivityIntervals([], staleHealth, t0 + 120);

    // All 3 MUST remain frozen as 'up'
    for (const id of [wifiNode.id, camNode.id, printerNode.id]) {
      expect(db.queryActivityIntervals(id, t0, t0 + 200)).toEqual([
        { start_ts: t0, end_ts: null, state: 'up' }
      ]);
    }

    // Once collectors recover and nodes are still absent -> transition to 'down'
    internal.syncActivityIntervals([], healthyCollector(), t0 + 180);
    for (const id of [wifiNode.id, camNode.id, printerNode.id]) {
      expect(db.queryActivityIntervals(id, t0, t0 + 240)).toEqual([
        { start_ts: t0, end_ts: t0 + 180, state: 'up' },
        { start_ts: t0 + 180, end_ts: null, state: 'down' }
      ]);
    }
  });

  it('does not crash syncOfflineTransitions when loadSnapshotFromDb restores a node without lastOnlineTs', () => {
    const { state, db } = createTestState();
    const internal = internalsOf(state);
    const snapshot = JSON.stringify({
      version: 2,
      saved_at: 1_798_600_000,
      site_name: 'Test',
      devices: [],
      topology: {
        site_name: 'Test',
        updated_at: 1_798_600_000,
        nodes: [
          {
            id: 'dev:CC:CC:CC:CC:CC:03',
            name: 'Restored Host',
            type: 'host',
            status: 'up',
            source: 'fdb'
          }
        ],
        links: []
      },
      last_online_ts: [],
      dhcp_leases: [],
      router_queues_rest: []
    });
    db.saveRuntimeSnapshot(snapshot);
    expect(() => state.loadSnapshotFromDb()).not.toThrow();
    expect(() =>
      internal.syncOfflineTransitions(new Set(), new Set(), 1_798_600_060)
    ).not.toThrow();
  });
});
