import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import type { DhcpLeaseEntry } from '../src/server/dhcpClient.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { SimpleQueueRestEntry } from '../src/server/routerQueues.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { parseRuntimeSnapshot, serializeRuntimeSnapshot } from '../src/server/topologySnapshot.ts';
import type { TopologyPayload } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

const openDbs: MetricsDB[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

function makeDevice(): ManagedDevice {
  return {
    id: 'router',
    ip: '192.168.0.1',
    name: 'ADMINISTRACION',
    role: 'router',
    version: '3',
    sys_descr: 'RouterOS CCR2116',
    macs: new Set(['d0:ea:11:36:68:73', 'd0:ea:11:36:68:74']),
    metrics: {
      uptime_sec: 12345,
      cpu_pct: 4,
      mem_used_pct: 6
    },
    topo: null,
    last_ok_ts: 1700000000,
    miss_count: 0
  };
}

function makePayload(): TopologyPayload {
  return {
    nodes: [
      {
        id: 'router',
        name: 'ADMINISTRACION',
        type: 'router',
        ip: '192.168.0.1',
        status: 'up'
      }
    ],
    links: [],
    collectors: {
      discovery: { active: true, done: 500, total: 1034 }
    }
  };
}

describe('topologySnapshot serialization and validation', () => {
  it('round-trips devices (Set macs), topology, lastOnlineTs, dhcpLeases, and routerQueuesRest', () => {
    const devices = new Map<string, ManagedDevice>([['router', makeDevice()]]);
    const lastOnlineTs = new Map<string, number>([['router', 1700000000]]);
    const dhcpLeases = new Map<string, DhcpLeaseEntry>([
      [
        'aa:bb:cc:dd:ee:ff',
        { ip: '192.168.0.50', hostname: 'pc-dev', comment: 'Dev PC', status: 'bound' }
      ],
      [
        '94:DD:F8:9A:63:BF',
        {
          ip: '192.168.1.151',
          hostname: null,
          comment: 'CEVT-001317',
          status: 'arp',
          disabled: true
        }
      ]
    ]);
    const routerQueuesRest: SimpleQueueRestEntry[] = [
      {
        name: 'Internet - 600M',
        parent: null,
        order: 0,
        disabled: false,
        invalid: false,
        max_limit: '600000000/600000000'
      }
    ];

    const raw = serializeRuntimeSnapshot({
      siteName: 'CEVT',
      savedAt: 1700000010,
      devices,
      topology: makePayload(),
      lastOnlineTs,
      dhcpLeases,
      routerQueuesRest
    });

    const restored = parseRuntimeSnapshot(raw, 'CEVT');
    expect(restored).not.toBeNull();
    expect(restored?.devices.get('router')?.macs).toBeInstanceOf(Set);
    expect(restored?.devices.get('router')?.macs.has('d0:ea:11:36:68:73')).toBe(true);
    expect(restored?.topology.nodes[0]?.name).toBe('ADMINISTRACION');
    expect(restored?.topology.collectors?.discovery?.active).toBe(false);
    expect(restored?.lastOnlineTs.get('router')).toBe(1700000000);
    expect(restored?.dhcpLeases.get('aa:bb:cc:dd:ee:ff')?.comment).toBe('Dev PC');
    expect(restored?.dhcpLeases.get('94:DD:F8:9A:63:BF')?.disabled).toBe(true);
    expect(restored?.routerQueuesRest[0]?.name).toBe('Internet - 600M');
  });

  it('rejects snapshots with mismatched site_name, wrong version, or corrupt JSON', () => {
    const raw = serializeRuntimeSnapshot({
      siteName: 'CEVT',
      savedAt: 1700000010,
      devices: new Map(),
      topology: makePayload(),
      lastOnlineTs: new Map(),
      dhcpLeases: new Map(),
      routerQueuesRest: []
    });

    expect(parseRuntimeSnapshot(raw, 'Homelab')).toBeNull();
    expect(parseRuntimeSnapshot('not-json', 'CEVT')).toBeNull();
    expect(parseRuntimeSnapshot('[]', 'CEVT')).toBeNull();
    expect(
      parseRuntimeSnapshot(JSON.stringify({ version: 99, site_name: 'CEVT' }), 'CEVT')
    ).toBeNull();
  });

  it('drops malformed inner entries and strips unexpected secret properties', () => {
    const devWithSecret = {
      ...makeDevice(),
      snmp_password: 'super-secret-value'
    } as ManagedDevice & { snmp_password: string };
    const serialized = serializeRuntimeSnapshot({
      siteName: 'CEVT',
      savedAt: 1700000010,
      devices: new Map([['router', devWithSecret]]),
      topology: makePayload(),
      lastOnlineTs: new Map(),
      dhcpLeases: new Map(),
      routerQueuesRest: []
    });
    expect(serialized).not.toContain('super-secret-value');

    const malformedRaw = JSON.stringify({
      version: 3,
      saved_at: Number.NaN,
      site_name: 'CEVT',
      devices: [
        { ...makeDevice(), macs: ['aa:bb:cc:dd:ee:ff'], snmp_password: 'leak' },
        {
          id: 'bad-role',
          ip: '192.168.0.2',
          name: 'X',
          role: 'invalid',
          version: '3',
          sys_descr: ''
        }
      ],
      topology: makePayload(),
      last_online_ts: [
        ['ok', 123],
        ['bad', 'not-a-number']
      ],
      dhcp_leases: [
        [
          'aa:bb:cc:dd:ee:ff',
          { ip: '192.168.0.10', hostname: null, comment: null, status: 'bound' }
        ],
        [
          '22:33:44:55:66:77',
          {
            ip: '192.168.0.11',
            hostname: null,
            comment: 'bad-bool',
            status: 'arp',
            disabled: 'true'
          }
        ],
        ['11:22:33:44:55:66', ['not', 'an', 'object']]
      ],
      router_queues_rest: [
        { name: 'Q1', parent: null, order: 0, disabled: false, invalid: false, max_limit: null },
        { name: 'BadQ', parent: null, order: '0', disabled: false, invalid: false, max_limit: null }
      ]
    });
    const restored = parseRuntimeSnapshot(malformedRaw, 'CEVT');
    expect(restored).not.toBeNull();
    expect(restored?.savedAt).toBe(0);
    expect(restored?.devices.size).toBe(1);
    expect(restored?.devices.has('bad-role')).toBe(false);
    expect(JSON.stringify(restored?.devices.get('router'))).not.toContain('leak');
    expect(restored?.lastOnlineTs.size).toBe(1);
    expect(restored?.dhcpLeases.size).toBe(1);
    expect(restored?.routerQueuesRest.length).toBe(1);

    const badNestedRaw = JSON.stringify({
      version: 3,
      saved_at: 1700000010,
      site_name: 'CEVT',
      devices: [
        {
          ...makeDevice(),
          macs: ['aa:bb:cc:dd:ee:ff'],
          metrics: {
            interfaces: 'bad',
            ports: [
              null,
              { if_index: 1 },
              {
                if_index: 2,
                port: 'ether2',
                label: 'LAN',
                display: 'Ether 2',
                status: 'up',
                speed_mbps: 1000,
                in_octets: 10,
                out_octets: 20
              }
            ],
            queues: [
              { bad: true },
              { name: 'BadNum', rx_mbps: 'oops' },
              { name: 'MissingRequired' }
            ]
          },
          topo: { arp: 123, fdb: [{ mac: 'aa', bridge_port: 'x' }], router_macs: ['aa', 42] }
        }
      ],
      topology: {
        nodes: [
          null,
          { id: 'ok', name: 'OK', type: 'router', status: 'up' },
          { id: 'bad-type', name: 'Bad', type: 'unknown_kind', status: 'up' },
          { id: 1 }
        ],
        links: [null, { source: 'a', target: 'b' }, { source: 'only-src' }],
        collectors: { discovery: { active: true, done: 5, total: 10 }, extra_secret: 'drop-me' }
      }
    });
    const badNested = parseRuntimeSnapshot(badNestedRaw, 'CEVT');
    expect(badNested).not.toBeNull();
    const nestedDev = badNested?.devices.get('router');
    expect(nestedDev?.metrics?.interfaces).toBeUndefined();
    expect(nestedDev?.metrics?.ports).toHaveLength(1);
    expect(nestedDev?.metrics?.queues).toHaveLength(0);
    expect(nestedDev?.topo?.arp).toBeUndefined();
    expect(nestedDev?.topo?.fdb).toHaveLength(0);
    expect(nestedDev?.topo?.router_macs).toEqual(['aa']);
    expect(badNested?.topology.nodes).toHaveLength(1);
    expect(badNested?.topology.links).toHaveLength(1);
    expect(badNested?.topology.collectors?.discovery?.active).toBe(false);
    expect(JSON.stringify(badNested?.topology)).not.toContain('drop-me');
  });

  it('persists and clears runtime snapshot via MetricsDB meta helpers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-snap-'));
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    try {
      db.open();
      openDbs.push(db);
      expect(db.loadRuntimeSnapshot()).toBeNull();
      db.saveRuntimeSnapshot('{"version":1}');
      expect(db.loadRuntimeSnapshot()).toBe('{"version":1}');
      db.clearRuntimeSnapshot();
      expect(db.loadRuntimeSnapshot()).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips clean flushSnapshot calls and restores ipToDevId and initialDiscoveryDone on load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-snap-poller-'));
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-snapshot-unit-tests-123456',
      DB_PATH: join(dir, 'metrics.db'),
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'true'
    });
    const db = new MetricsDB(settings.dbPath, 7);
    try {
      db.open();
      openDbs.push(db);
      const saveSpy = vi.spyOn(db, 'saveRuntimeSnapshot');
      const snmp = {} as SnmpClient;
      const tplink = {
        poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
        shutdown: () => {}
      };
      const state = new BridgeState(settings, db, snmp, tplink);
      state.setLocalArpReader(() => []);
      state.devices.set('router', makeDevice());
      state.flushSnapshot();
      expect(saveSpy).not.toHaveBeenCalled();

      const seededRaw = serializeRuntimeSnapshot({
        siteName: 'CEVT',
        savedAt: 1700000010,
        devices: new Map([['router', makeDevice()]]),
        topology: {
          ...makePayload(),
          generated_at: 1700000005,
          collectors: {
            router: { online: true, age_seconds: 2 },
            switch: { online: true, online_count: 1, total_count: 1 },
            discovery: { active: true, done: 500, total: 1034 }
          }
        },
        lastOnlineTs: new Map([['router', 1700000000]]),
        dhcpLeases: new Map(),
        routerQueuesRest: []
      });
      db.saveRuntimeSnapshot(seededRaw);
      saveSpy.mockClear();

      const restoredState = new BridgeState(settings, db, snmp, tplink);
      restoredState.setLocalArpReader(() => []);
      expect(restoredState.initialDiscoveryDone).toBe(false);
      expect(restoredState.loadSnapshotFromDb()).toBe(true);
      expect(restoredState.initialDiscoveryDone).toBe(true);
      expect(restoredState.devices.has('router')).toBe(true);
      expect(restoredState.topologyPayload.generated_at).toBe(1700000005);
      expect(restoredState.topologyPayload.collectors?.router?.online).toBe(true);
      expect(restoredState.topologyPayload.collectors?.switch?.online_count).toBe(1);
      expect(restoredState.topologyPayload.collectors?.discovery?.active).toBe(false);
      restoredState.flushSnapshot();
      expect(saveSpy).not.toHaveBeenCalled();

      // Debounced rebuild flushes after 60s, and deleteNode flushes immediately.
      vi.useFakeTimers();
      try {
        restoredState.rebuildTopology();
        expect(saveSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(60_000);
        expect(saveSpy).toHaveBeenCalledTimes(1);

        restoredState.deleteNode('router');
        expect(saveSpy).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(60_000);
        expect(saveSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
