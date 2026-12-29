import { describe, expect, it } from 'vite-plus/test';

import type { DbNodeIdentity } from '../src/server/db.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import {
  createMacFlapTrackerState,
  detectMacSpoofAnomalies,
  detectManagedIdentityMismatch,
  detectSysnameDrift
} from '../src/server/securityAnomalyDetector.ts';
import type { ActiveAccessPort } from '../src/server/topologyNodes.ts';

function makeDevice(overrides: Partial<ManagedDevice> = {}): ManagedDevice {
  return {
    id: 'switch:192.168.88.2',
    ip: '192.168.88.2',
    name: 'DES-IT-001192',
    role: 'switch',
    version: '2c',
    sys_descr: 'CSS610-8G-2S+ SwOS v2.21',
    macs: new Set(['78:9A:18:2C:8D:6A']),
    metrics: null,
    topo: null,
    last_ok_ts: 1000,
    miss_count: 0,
    ...overrides
  };
}

function makeAccessPort(
  swId: string,
  swName: string,
  ifIdx: number,
  macs: string[],
  missCount = 0
): ActiveAccessPort {
  const sw = makeDevice({
    id: swId,
    name: swName,
    ip: swId.replace('switch:', ''),
    miss_count: missCount
  });
  return {
    sw,
    ifIdx,
    macsOnPort: new Set(macs),
    portInfo: {
      port: `Port${String(ifIdx)}`,
      label: '',
      display: `Port${String(ifIdx)}`,
      status: 'up',
      speed_mbps: 1000
    }
  };
}

describe('server/securityAnomalyDetector', () => {
  it('detects sysname_drift only after baseline is established and ignores empty or IP-initial names', () => {
    const uninitialized = makeDevice({ name: '192.168.88.2' });
    expect(detectSysnameDrift(uninitialized, 'DES-IT-001192', 1_700_000_000_000)).toBeNull();

    const established = makeDevice({ name: 'DES-IT-001192' });
    expect(detectSysnameDrift(established, '', 1_700_000_000_000)).toBeNull();
    expect(detectSysnameDrift(established, 'DES-IT-001192', 1_700_000_000_000)).toBeNull();

    const drift = detectSysnameDrift(established, 'ROGUE-SW', 1_700_000_000_000);
    expect(drift).toMatchObject({
      kind: 'sysname_drift',
      severity: 'warn',
      node_id: 'switch:192.168.88.2',
      node_name: 'DES-IT-001192',
      ip: '192.168.88.2',
      mac: '78:9A:18:2C:8D:6A',
      ts: 1_700_000_000_000
    });
    expect(drift?.detail).toContain('DES-IT-001192');
    expect(drift?.detail).toContain('ROGUE-SW');
  });

  it('detects managed_identity_mismatch on engine_id change or unknown physical MAC', () => {
    const dev = makeDevice({
      engine_id: '80003a8c04',
      macs: new Set(['78:9A:18:2C:8D:6A'])
    });
    expect(
      detectManagedIdentityMismatch(
        dev,
        { engine_id: '80003a8c04', macs: ['78:9A:18:2C:8D:6A'] },
        1_700_000_000_000
      )
    ).toBeNull();

    const engineMismatch = detectManagedIdentityMismatch(
      dev,
      { engine_id: '8000deadbeef', macs: ['78:9A:18:2C:8D:6A'] },
      1_700_000_000_000
    );
    expect(engineMismatch).toMatchObject({
      kind: 'managed_identity_mismatch',
      severity: 'crit',
      node_id: 'switch:192.168.88.2',
      ip: '192.168.88.2'
    });

    const macMismatch = detectManagedIdentityMismatch(
      dev,
      { macs: ['AA:BB:CC:DD:EE:FF'] },
      1_700_000_000_000
    );
    expect(macMismatch).toMatchObject({
      kind: 'managed_identity_mismatch',
      severity: 'crit',
      mac: 'AA:BB:CC:DD:EE:FF'
    });
  });

  it('detects simultaneous MAC presence across distinct switch access ports and excludes Wi-Fi/managed/stale', () => {
    const state = createMacFlapTrackerState();
    const events = detectMacSpoofAnomalies(state, {
      nowTsMs: 1_700_000_000_000,
      accessPorts: [
        makeAccessPort('switch:192.168.1.161', 'SIST-IT-000544', 3, [
          '00:11:22:33:44:55',
          '78:9A:18:2C:8D:6A',
          '68:7F:F0:6B:3E:0C',
          'AA:AA:AA:AA:AA:01'
        ]),
        makeAccessPort('switch:192.168.1.162', 'DC-01-000545', 5, [
          '00:11:22:33:44:55',
          '78:9A:18:2C:8D:6A',
          '68:7F:F0:6B:3E:0C',
          'AA:AA:AA:AA:AA:01'
        ]),
        makeAccessPort(
          'switch:192.168.1.163',
          'DC-02-000546',
          2,
          ['BB:BB:BB:BB:BB:02'],
          3 // stale switch ignored
        )
      ],
      managedMacs: new Set(['78:9A:18:2C:8D:6A']),
      apMacs: new Set(['68:7F:F0:6B:3E:0C']),
      wifiClientMacs: new Set(['AA:AA:AA:AA:AA:01']),
      failingManagedDeviceIds: new Set(),
      nodeIdentities: new Map(),
      lanIpByMac: new Map([['00:11:22:33:44:55', '192.168.0.50']])
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'mac_spoof_simultaneous',
      severity: 'crit',
      node_id: 'dev:00:11:22:33:44:55',
      node_name: '00:11:22:33:44:55',
      ip: '192.168.0.50',
      mac: '00:11:22:33:44:55'
    });
  });

  it('detects rapid MAC flapping (>= 4 transitions in 300s) and prunes expired history', () => {
    const state = createMacFlapTrackerState();
    const baseInput = {
      managedMacs: new Set<string>(),
      apMacs: new Set<string>(),
      wifiClientMacs: new Set<string>(),
      failingManagedDeviceIds: new Set<string>(),
      nodeIdentities: new Map<string, DbNodeIdentity>(),
      lanIpByMac: new Map<string, string>()
    };
    const mac = '00:11:22:33:44:99';
    const ports = [
      makeAccessPort('switch:192.168.1.161', 'SW-A', 1, [mac]),
      makeAccessPort('switch:192.168.1.162', 'SW-B', 2, [mac])
    ];

    // 3 transitions -> no alert yet
    for (let i = 0; i < 4; i++) {
      const evs = detectMacSpoofAnomalies(state, {
        ...baseInput,
        nowTsMs: 1_000_000 + i * 10_000,
        accessPorts: [ports[i % 2]!]
      });
      expect(evs).toHaveLength(0);
    }

    // 4th transition within 300s -> mac_spoof_flapping
    const flapEvs = detectMacSpoofAnomalies(state, {
      ...baseInput,
      nowTsMs: 1_040_000,
      accessPorts: [ports[0]!]
    });
    expect(flapEvs).toHaveLength(1);
    expect(flapEvs[0]).toMatchObject({
      kind: 'mac_spoof_flapping',
      severity: 'crit',
      mac
    });

    // Advance past 300s window -> expired MAC history is pruned
    detectMacSpoofAnomalies(state, {
      ...baseInput,
      nowTsMs: 1_040_000 + 305_000,
      accessPorts: []
    });
    expect(state.historyByMac.has(mac)).toBe(false);
  });
});
