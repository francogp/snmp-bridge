import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import { mergeQueueHierarchy, parseSimpleQueuesRest } from '../src/server/routerQueues.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { parseSimpleQueues } from '../src/server/snmpNeighborParsers.ts';
import { OID_MT_QUEUE_SIMPLE_BYTES_IN, OID_MT_QUEUE_SIMPLE_NAME } from '../src/server/snmpOids.ts';
import type { RouterQueueMetric } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeQueueMetric(name: string, rxMbps = 1, txMbps = 0.5): RouterQueueMetric {
  return {
    name,
    rx_mbps: rxMbps,
    tx_mbps: txMbps,
    bytes_in: 1000,
    bytes_out: 500,
    packets_in: 10,
    packets_out: 5,
    queues_in: 0,
    queues_out: 0
  };
}

describe('Simple Queues order and hierarchy', () => {
  it('preserves SNMP walk order instead of sorting alphabetically', () => {
    const rows: Array<readonly [string, string]> = [
      [`${OID_MT_QUEUE_SIMPLE_NAME}.10`, '"Internet - 600M"'],
      [`${OID_MT_QUEUE_SIMPLE_NAME}.20`, '"Alta"'],
      [`${OID_MT_QUEUE_SIMPLE_NAME}.30`, '"Baja"'],
      [`${OID_MT_QUEUE_SIMPLE_NAME}.40`, '"Normal (no tocar)"'],
      [`${OID_MT_QUEUE_SIMPLE_BYTES_IN}.10`, '500'],
      [`${OID_MT_QUEUE_SIMPLE_BYTES_IN}.20`, '100']
    ];
    const parsed = parseSimpleQueues(rows);
    expect(parsed.map((q) => q.name)).toEqual([
      'Internet - 600M',
      'Alta',
      'Baja',
      'Normal (no tocar)'
    ]);
    expect(parsed[0]?.bytes_in).toBe(500);
    expect(parsed[1]?.bytes_in).toBe(100);
  });

  it('parses RouterOS REST simple queues with parent, order, disabled, invalid, and max-limit', () => {
    const rest = parseSimpleQueuesRest([
      {
        name: 'Internet - 600M',
        parent: 'none',
        disabled: 'false',
        invalid: 'false',
        'max-limit': '600M/600M'
      },
      {
        name: 'Alta',
        parent: 'Internet - 600M',
        disabled: 'false',
        invalid: 'false',
        'max-limit': '600M/600M'
      },
      {
        name: 'Baja',
        parent: 'Internet - 600M',
        disabled: 'true',
        invalid: 'true',
        'max-limit': '5M/10M'
      },
      {
        name: 'Normal (no tocar)',
        parent: 'Internet - 600M',
        disabled: 'false',
        invalid: 'false',
        'max-limit': '600M/600M'
      }
    ]);

    expect(rest.map((r) => r.name)).toEqual([
      'Internet - 600M',
      'Alta',
      'Baja',
      'Normal (no tocar)'
    ]);
    expect(rest[0]?.parent).toBeNull();
    expect(rest[0]?.order).toBe(0);
    expect(rest[2]?.parent).toBe('Internet - 600M');
    expect(rest[2]?.disabled).toBe(true);
    expect(rest[2]?.invalid).toBe(true);
    expect(rest[2]?.max_limit).toBe('5M/10M');
  });

  it('merges SNMP metrics with REST hierarchy in tree order and computes depth safely', () => {
    const snmp = [
      makeQueueMetric('Alta', 2, 1),
      makeQueueMetric('Normal (no tocar)', 13.7, 0.7),
      makeQueueMetric('Internet - 600M', 15.7, 1.7),
      makeQueueMetric('Orphan')
    ];
    const rest = parseSimpleQueuesRest([
      { name: 'Internet - 600M', parent: 'none', 'max-limit': '600M/600M' },
      { name: 'Alta', parent: 'Internet - 600M', 'max-limit': '600M/600M' },
      {
        name: 'Baja',
        parent: 'Internet - 600M',
        disabled: 'true',
        invalid: 'true',
        'max-limit': '5M/10M'
      },
      { name: 'Normal (no tocar)', parent: 'Internet - 600M', 'max-limit': '600M/600M' }
    ]);

    const merged = mergeQueueHierarchy(snmp, rest);
    expect(merged.map((q) => ({ name: q.name, depth: q.depth, disabled: q.disabled }))).toEqual([
      { name: 'Internet - 600M', depth: 0, disabled: false },
      { name: 'Alta', depth: 1, disabled: false },
      { name: 'Baja', depth: 1, disabled: true },
      { name: 'Normal (no tocar)', depth: 1, disabled: false },
      { name: 'Orphan', depth: 0, disabled: undefined }
    ]);
    expect(merged[0]?.rx_mbps).toBe(15.7);
    expect(merged[2]?.rx_mbps).toBeNull();
    expect(merged[2]?.invalid).toBe(true);
  });

  it('handles cyclic parent references without infinite loops', () => {
    const rest = parseSimpleQueuesRest([
      { name: 'Q1', parent: 'Q2' },
      { name: 'Q2', parent: 'Q1' }
    ]);
    const merged = mergeQueueHierarchy([makeQueueMetric('Q1'), makeQueueMetric('Q2')], rest);
    expect(merged.map((q) => q.name)).toEqual(['Q1', 'Q2']);
    expect(merged[0]?.depth).toBe(0);
    expect(merged[1]?.depth).toBe(1);
  });

  it('returns SNMP queues untouched when REST list is empty', () => {
    const snmp = [makeQueueMetric('Internet - 600M'), makeQueueMetric('Alta')];
    expect(mergeQueueHierarchy(snmp, [])).toBe(snmp);
  });

  it('merges routerQueuesRest only into the router matching ROUTER_REST_URL, never secondary routers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-qscope-'));
    try {
      const settings = loadSettings({
        ...TEST_AUTH_ENV,
        SITE_NAME: 'CEVT',
        BRIDGE_API_KEY: 'test-key-for-queue-scope-unit-test-1234',
        DB_PATH: join(dir, 'metrics.db'),
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false',
        TPLINK_ENABLED: 'false',
        NVR_ENABLED: 'false',
        WIN_EXPORTER_ENABLED: 'false',
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'https://192.168.0.1:8443,https://192.168.1.1:8443',
        ROUTER_REST_USER: 'snmp-bridge',
        ROUTER_REST_PASS: 'test-pass',
        SNMP_DISCOVERY_ENABLED: 'false'
      });
      const db = new MetricsDB(settings.dbPath, 7);
      db.open();
      const fakeSnmp = {
        collectRouterMetrics: async () => ({
          uptime_sec: 100,
          cpu_pct: 5,
          mem_used_pct: 10,
          interfaces: [],
          queues: []
        })
      } as unknown as SnmpClient;
      const tplink = {
        poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
        shutdown: () => {}
      };
      const state = new BridgeState(settings, db, fakeSnmp, tplink);
      state.devices.set('router', {
        id: 'router',
        ip: '192.168.0.1',
        name: 'ADMINISTRACION',
        role: 'router',
        version: '3',
        sys_descr: 'CCR2116',
        macs: new Set(),
        metrics: null,
        topo: null,
        last_ok_ts: null,
        miss_count: 0
      });
      state.devices.set('dev:192.168.100.3', {
        id: 'dev:192.168.100.3',
        ip: '192.168.100.3',
        name: 'TEL-001383',
        role: 'router',
        version: '2c',
        sys_descr: 'Routerboard.com',
        macs: new Set(),
        metrics: null,
        topo: null,
        last_ok_ts: null,
        miss_count: 0
      });
      state.devices.set('dev:192.168.1.1', {
        id: 'dev:192.168.1.1',
        ip: '192.168.1.1',
        name: 'ROUTER-B',
        role: 'router',
        version: '3',
        sys_descr: 'CCR1036',
        macs: new Set(),
        metrics: null,
        topo: null,
        last_ok_ts: null,
        miss_count: 0
      });
      state.routerQueuesByHost.set(
        '192.168.0.1',
        parseSimpleQueuesRest([{ name: 'Internet - 600M', parent: null, 'max-limit': '600M/600M' }])
      );
      state.routerQueuesByHost.set(
        '192.168.1.1',
        parseSimpleQueuesRest([{ name: 'LAN-B Queue', parent: null, 'max-limit': '200M/200M' }])
      );

      await state.collectMetricsOnce({ skipRebuild: true });

      expect(state.devices.get('router')?.metrics?.queues?.map((q) => q.name)).toEqual([
        'Internet - 600M'
      ]);
      expect(state.devices.get('dev:192.168.1.1')?.metrics?.queues?.map((q) => q.name)).toEqual([
        'LAN-B Queue'
      ]);
      expect(state.devices.get('dev:192.168.100.3')?.metrics?.queues).toEqual([]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
