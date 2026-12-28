import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import {
  extractDerivedOwnerId,
  isDerivedFromDeviceId,
  normalizeEngineId
} from '../src/server/deviceEngineId.ts';
import {
  deduplicateManagedDevices,
  findExistingDeviceByIdentity,
  registerDeviceIp
} from '../src/server/deviceIdentity.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import {
  OID_BRIDGE_ADDR,
  OID_BRIDGE_NUM_PORTS,
  OID_CIDR_ROUTE_IFINDEX,
  OID_IP_FORWARDING,
  OID_SNMP_ENGINE_ID,
  OID_SYS_DESCR,
  OID_SYS_NAME
} from '../src/server/snmpOids.ts';
import { parseRuntimeSnapshot, serializeRuntimeSnapshot } from '../src/server/topologySnapshot.ts';
import type { TopologyPayload } from '../src/shared/types.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openDbs: MetricsDB[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDevice(
  overrides: Partial<ManagedDevice> & Pick<ManagedDevice, 'id' | 'ip'>
): ManagedDevice {
  return {
    name: overrides.ip,
    role: 'router',
    version: '3',
    sys_descr: '',
    macs: new Set<string>(),
    metrics: null,
    topo: null,
    last_ok_ts: null,
    miss_count: 0,
    ...overrides
  };
}

function makeTestState(probeDevice: SnmpClient['probeDevice']): {
  state: BridgeState;
  db: MetricsDB;
} {
  const dir = mkdtempSync(join(tmpdir(), 'dev-id-dedup-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.db'), 7);
  db.open();
  openDbs.push(db);
  const settings = loadSettings({
    ...TEST_AUTH_ENV,
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    BRIDGE_DB_PATH: join(dir, 'metrics.db'),
    SITE_NAME: 'CEVT',
    LAN_CIDR: '192.168.0.0/24',
    ROUTER_ENABLED: 'true',
    ROUTER_HOST: '192.168.0.1',
    ROUTER_NAME: 'OFI-CEVT-001361',
    ROUTER_SNMP_USER: 'mon',
    ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
    ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
    SWITCH_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'true',
    OUI_LOOKUP_ENABLED: 'false'
  });
  const state = new BridgeState(
    settings,
    db,
    {
      probeDevice,
      probeHostSnmpv3: vi.fn(async () => null)
    } as unknown as SnmpClient,
    { poll: vi.fn(), shutdown: vi.fn(async () => {}) }
  );
  state.setLocalArpReader(() => []);
  return { state, db };
}

describe('normalizeEngineId', () => {
  it('cleans Hex-STRING prefix, quotes, spaces, colons, and hyphens', () => {
    expect(normalizeEngineId('"Hex-STRING: 80 00 3a 8c 04 aa bb"')).toBe('80003A8C04AABB');
    expect(normalizeEngineId('80:00:3a:8c:04:aa:bb')).toBe('80003A8C04AABB');
    expect(normalizeEngineId('80-00-3a-8c-04-cc')).toBe('80003A8C04CC');
  });

  it('rejects SNMP error sentinels, generic 5-byte stubs, empty values, non-hex, wrong length, and all-zeros', () => {
    expect(normalizeEngineId(null)).toBeNull();
    expect(normalizeEngineId(undefined)).toBeNull();
    expect(normalizeEngineId('')).toBeNull();
    expect(normalizeEngineId('Hex-STRING: 80 00 3A 8C 04')).toBeNull();
    expect(normalizeEngineId('No Such Object available on this agent at this OID')).toBeNull();
    expect(normalizeEngineId('No Such Instance currently exists at this OID')).toBeNull();
    expect(normalizeEngineId('End of MIB')).toBeNull();
    expect(normalizeEngineId('80003A8C0')).toBeNull();
    expect(normalizeEngineId('80003A8C')).toBeNull();
    expect(normalizeEngineId('A'.repeat(66))).toBeNull();
    expect(normalizeEngineId('000000000000')).toBeNull();
    expect(normalizeEngineId('ZZZZZZZZZZZZ')).toBeNull();
  });
});

describe('findExistingDeviceByIdentity', () => {
  it('matches by exact engine_id', () => {
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      engine_id: '80003A8C04AA'
    });
    expect(findExistingDeviceByIdentity([router], 'router', '80:00:3a:8c:04:aa', [])).toBe(router);
  });

  it('matches by eligible physical MAC when one side lacks engine_id', () => {
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      engine_id: '80003A8C04AA',
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    expect(findExistingDeviceByIdentity([router], 'router', null, ['d0:ea:11:36:64:9e'])).toBe(
      router
    );
  });

  it('does not merge when both sides have distinct non-null engine_ids even if MAC matches', () => {
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      engine_id: '80003A8C04AA',
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    expect(
      findExistingDeviceByIdentity([router], 'router', '80003A8C04BB', ['D0:EA:11:36:64:9E'])
    ).toBeNull();
  });
});

describe('registerDeviceIp', () => {
  const isLan = (ip: string): boolean => ip.startsWith('192.168.0.');

  it('does not append the current primary IP to alt_ips', () => {
    const dev = makeDevice({ id: 'router', ip: '192.168.0.1' });
    const ipToDevId = new Map<string, string>();
    registerDeviceIp(dev, '192.168.0.1', ipToDevId, isLan);
    expect(dev.ip).toBe('192.168.0.1');
    expect(dev.alt_ips).toBeUndefined();
    expect(ipToDevId.get('192.168.0.1')).toBe('router');
  });

  it('promotes a LAN IP over a public IP while keeping dev.id and moving the old IP to alt_ips', () => {
    const dev = makeDevice({ id: 'router:181.98.22.150', ip: '181.98.22.150' });
    const ipToDevId = new Map<string, string>();
    registerDeviceIp(dev, '192.168.0.1', ipToDevId, isLan);
    expect(dev.id).toBe('router:181.98.22.150');
    expect(dev.ip).toBe('192.168.0.1');
    expect(dev.alt_ips).toEqual(['181.98.22.150']);
    expect(ipToDevId.get('192.168.0.1')).toBe('router:181.98.22.150');
    expect(ipToDevId.get('181.98.22.150')).toBe('router:181.98.22.150');
  });
});

describe('deduplicateManagedDevices', () => {
  const isLan = (ip: string): boolean => ip.startsWith('192.168.0.');

  it('merges router:181.98.22.150 into router on shared physical MAC', () => {
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      macs: new Set(['D0:EA:11:36:64:9E']),
      last_ok_ts: 100
    });
    const dup = makeDevice({
      id: 'router:181.98.22.150',
      ip: '181.98.22.150',
      name: 'OFI-CEVT-001361',
      engine_id: '80003A8C04AA',
      macs: new Set(['D0:EA:11:36:64:9E']),
      last_ok_ts: 200
    });
    const devices = new Map<string, ManagedDevice>([
      [dup.id, dup],
      [router.id, router]
    ]);
    const ipToDevId = new Map<string, string>();
    const removed = deduplicateManagedDevices(devices, ipToDevId, isLan);
    expect(removed).toEqual(['router:181.98.22.150']);
    expect(devices.size).toBe(1);
    expect(devices.get('router')?.ip).toBe('192.168.0.1');
    expect(devices.get('router')?.alt_ips).toEqual(['181.98.22.150']);
    expect(devices.get('router')?.engine_id).toBe('80003A8C04AA');
    expect(ipToDevId.get('181.98.22.150')).toBe('router');
  });

  it('resolves transitive merges in a fixed point without overwriting winner.engine_id', () => {
    const a = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      engine_id: '80003A8C01AA',
      macs: new Set(['D0:EA:11:36:64:01'])
    });
    const b = makeDevice({
      id: 'router:10.0.0.2',
      ip: '10.0.0.2',
      macs: new Set(['D0:EA:11:36:64:01', 'D0:EA:11:36:64:02'])
    });
    const c = makeDevice({
      id: 'router:181.98.22.150',
      ip: '181.98.22.150',
      macs: new Set(['D0:EA:11:36:64:02'])
    });
    const devices = new Map<string, ManagedDevice>([
      [c.id, c],
      [b.id, b],
      [a.id, a]
    ]);
    const ipToDevId = new Map<string, string>();
    const removed = deduplicateManagedDevices(devices, ipToDevId, isLan);
    expect(removed).toContain('router:10.0.0.2');
    expect(removed).toContain('router:181.98.22.150');
    expect(devices.size).toBe(1);
    expect(devices.get('router')?.engine_id).toBe('80003A8C01AA');
    expect(devices.get('router')?.alt_ips).toEqual(
      expect.arrayContaining(['10.0.0.2', '181.98.22.150'])
    );
  });
});

describe('SnmpClient.probeDevice engine_id and bridge_mac', () => {
  it('fetches engine_id and bridge_mac with -Ox and handles No Such Object gracefully', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-probe-'));
    tempDirs.push(dir);
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: join(dir, 'metrics.db'),
      LAN_CIDR: '192.168.0.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.0.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false'
    });
    const client = new SnmpClient(settings);
    (client as unknown as { v3Dir: string }).v3Dir = dir;
    const getMultiSpy = vi.spyOn(
      client as unknown as {
        getMulti: (
          ver: string,
          cdir: string | null,
          host: string,
          oids: string[],
          timeout: number,
          retries: number,
          sem: unknown,
          extraArgs?: string[]
        ) => Promise<Map<string, string>>;
      },
      'getMulti'
    );
    const walkSpy = vi
      .spyOn(
        client as unknown as {
          walk: () => Promise<Array<[string, string]>>;
        },
        'walk'
      )
      .mockResolvedValue([[`${OID_CIDR_ROUTE_IFINDEX}.0.0.0.0.0.0.0.0.0.192.168.0.254`, '1']]);
    getMultiSpy.mockResolvedValueOnce(
      new Map([
        [OID_SYS_NAME, '"OFI-CEVT-001361"'],
        [OID_SYS_DESCR, '"RouterOS CCR2004"'],
        [OID_IP_FORWARDING, '1'],
        [OID_BRIDGE_NUM_PORTS, '16']
      ])
    );
    getMultiSpy.mockResolvedValueOnce(
      new Map([
        [OID_SNMP_ENGINE_ID, 'Hex-STRING: 80 00 3A 8C 04 AA BB'],
        [OID_BRIDGE_ADDR, 'Hex-STRING: D0 EA 11 36 64 9E']
      ])
    );
    const ok = await client.probeDevice('192.168.0.1');
    expect(ok?.engine_id).toBe('80003A8C04AABB');
    expect(ok?.bridge_mac).toBe('D0:EA:11:36:64:9E');
    expect(ok?.sys_name).toBe('OFI-CEVT-001361');
    expect(getMultiSpy.mock.calls[1]?.[7]).toEqual(['-Ox']);
    expect(walkSpy).toHaveBeenCalled();

    getMultiSpy.mockResolvedValueOnce(
      new Map([
        [OID_SYS_NAME, '"OFI-CEVT-001361"'],
        [OID_SYS_DESCR, '"RouterOS CCR2004"'],
        [OID_IP_FORWARDING, '1'],
        [OID_BRIDGE_NUM_PORTS, '16']
      ])
    );
    getMultiSpy.mockResolvedValueOnce(
      new Map([
        [OID_SNMP_ENGINE_ID, 'No Such Object available on this agent at this OID'],
        [OID_BRIDGE_ADDR, 'No Such Instance currently exists at this OID']
      ])
    );
    const missing = await client.probeDevice('192.168.0.1');
    expect(missing?.engine_id).toBeNull();
    expect(missing?.bridge_mac).toBeNull();
    expect(missing?.sys_name).toBe('OFI-CEVT-001361');
  });
});

describe('topologySnapshot serialization', () => {
  it('round-trips engine_id and alt_ips on ManagedDevice', () => {
    const dev = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      engine_id: '80003A8C04AABB',
      alt_ips: ['181.98.22.150'],
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    const topology: TopologyPayload = { nodes: [], links: [] };
    const serialized = serializeRuntimeSnapshot({
      siteName: 'CEVT',
      savedAt: 1000,
      devices: new Map([[dev.id, dev]]),
      topology,
      lastOnlineTs: new Map(),
      dhcpLeases: new Map(),
      routerQueuesRest: []
    });
    const parsed = parseRuntimeSnapshot(serialized, 'CEVT');
    expect(parsed?.devices.get('router')?.engine_id).toBe('80003A8C04AABB');
    expect(parsed?.devices.get('router')?.alt_ips).toEqual(['181.98.22.150']);
  });
});

describe('BridgeState integration', () => {
  it('populates engine_id and bridge_mac on refreshDeviceIdentities and avoids duplicates in discoverDevicesOnce', async () => {
    const probeMock = vi.fn(async (ip: string) => ({
      ip,
      version: '3' as const,
      sys_name: 'OFI-CEVT-001361',
      sys_descr: 'RouterOS CCR2004',
      l3_forwarder: true,
      l2_bridge: true,
      has_default_route: true,
      default_route_known: true,
      is_mikrotik: true,
      role: 'router' as const,
      engine_id: '80003A8C04AABB',
      bridge_mac: 'D0:EA:11:36:64:9E'
    }));
    const { state } = makeTestState(probeMock);
    await state.seedConfiguredDevices();
    await state.refreshDeviceIdentities();
    expect(state.devices.get('router')?.engine_id).toBe('80003A8C04AABB');
    expect(state.devices.get('router')?.macs.has('D0:EA:11:36:64:9E')).toBe(true);

    const router = state.devices.get('router')!;
    router.topo = {
      arp: [{ if_index: 1, ip: '181.98.22.150', mac: 'D0:EA:11:36:64:9E' }]
    };
    await state.discoverDevicesOnce();
    expect(state.devices.has('router:181.98.22.150')).toBe(false);
    expect(state.devices.get('router')?.alt_ips).toContain('181.98.22.150');
    const ipMap = (state as unknown as { ipToDevId: Map<string, string> }).ipToDevId;
    expect(ipMap.get('181.98.22.150')).toBe('router');
  });

  it('deduplicates stale snapshot on loadSnapshotFromDb, evicts SQLite offline_nodes, and preserves warm AP/NVR nodes', () => {
    const probeMock = vi.fn(async () => null);
    const { state, db } = makeTestState(probeMock);
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      alt_ips: ['192.168.0.254'],
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    const dup = makeDevice({
      id: 'router:181.98.22.150',
      ip: '181.98.22.150',
      name: 'OFI-CEVT-001361',
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    const topology: TopologyPayload = {
      nodes: [
        { id: 'router', name: 'OFI-CEVT-001361', type: 'router', ip: '192.168.0.1' },
        {
          id: 'router:181.98.22.150',
          name: 'OFI-CEVT-001361',
          type: 'router',
          ip: '181.98.22.150'
        },
        { id: 'ap:1', name: 'AP-Warm', type: 'ap', ip: '192.168.0.50' }
      ],
      links: [{ source: 'router', target: 'ap:1' }]
    };
    const raw = serializeRuntimeSnapshot({
      siteName: 'CEVT',
      savedAt: 1000,
      devices: new Map([
        [router.id, router],
        [dup.id, dup]
      ]),
      topology,
      lastOnlineTs: new Map(),
      dhcpLeases: new Map(),
      routerQueuesRest: []
    });
    db.saveRuntimeSnapshot(raw);
    db.recordOfflineNode({
      node_id: 'router:181.98.22.150',
      name: 'OFI-CEVT-001361',
      node_type: 'router',
      ip: '181.98.22.150',
      mac: 'D0:EA:11:36:64:9E',
      vendor: null,
      parent_id: null,
      parent_label: null,
      last_band: null,
      last_online_ts: 900,
      offline_since_ts: 950
    });
    const streakMap = (state as unknown as { topoEmptyStreak: Map<string, number> })
      .topoEmptyStreak;
    streakMap.set('router:181.98.22.150', 2);
    streakMap.set('router:181.98.22.150:arp', 2);
    streakMap.set('router:181.98.22.150:fdb', 2);

    const loaded = state.loadSnapshotFromDb();
    expect(loaded).toBe(true);
    expect(state.devices.has('router:181.98.22.150')).toBe(false);
    const ipMap = (state as unknown as { ipToDevId: Map<string, string> }).ipToDevId;
    expect(ipMap.get('192.168.0.254')).toBe('router');
    expect(ipMap.get('181.98.22.150')).toBe('router');
    expect(state.topologyPayload.nodes.map((n) => n.id)).toEqual(['router', 'ap:1']);
    expect(db.getOfflineNodes().has('router:181.98.22.150')).toBe(false);
    expect(streakMap.has('router:181.98.22.150')).toBe(false);
    expect(streakMap.has('router:181.98.22.150:arp')).toBe(false);
    expect(streakMap.has('router:181.98.22.150:fdb')).toBe(false);
  });

  it('evicts derived child WAN/hub components of a merged router from snapshot and SQLite offline_nodes', () => {
    const probeMock = vi.fn(async () => null);
    const { state, db } = makeTestState(probeMock);
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    const dup = makeDevice({
      id: 'router:181.98.22.150',
      ip: '181.98.22.150',
      name: 'OFI-CEVT-001361',
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    const topology: TopologyPayload = {
      nodes: [
        { id: 'router', name: 'OFI-CEVT-001361', type: 'router', ip: '192.168.0.1' },
        { id: 'wan:router:SFP-1-WAN', name: 'SFP-1-WAN', type: 'wan', status: 'up' },
        { id: 'wan:router:WAN-Bridge', name: 'WAN-Bridge', type: 'wan', status: 'up' },
        {
          id: 'router:181.98.22.150',
          name: 'OFI-CEVT-001361',
          type: 'router',
          ip: '181.98.22.150'
        },
        {
          id: 'wan:router:181.98.22.150:SFP-1-WAN',
          name: 'SFP-1-WAN',
          type: 'wan',
          source: 'critical_retained',
          status: 'down'
        },
        {
          id: 'wan:router:181.98.22.150:WAN-Bridge',
          name: 'WAN-Bridge',
          type: 'wan',
          source: 'critical_retained',
          status: 'down'
        },
        {
          id: 'hub:router:181.98.22.150:if1',
          name: 'ether1',
          type: 'hub'
        },
        { id: 'ap:1', name: 'AP-Warm', type: 'ap', ip: '192.168.0.50' }
      ],
      links: [
        { source: 'wan:router:SFP-1-WAN', target: 'router', status: 'up' },
        { source: 'wan:router:WAN-Bridge', target: 'router', status: 'up' },
        { source: 'wan:router:181.98.22.150:SFP-1-WAN', target: 'router', status: 'down' },
        { source: 'wan:router:181.98.22.150:WAN-Bridge', target: 'router', status: 'down' },
        { source: 'router', target: 'ap:1' }
      ]
    };
    const raw = serializeRuntimeSnapshot({
      siteName: 'CEVT',
      savedAt: 1000,
      devices: new Map([
        [router.id, router],
        [dup.id, dup]
      ]),
      topology,
      lastOnlineTs: new Map([
        ['wan:router:SFP-1-WAN', 1000],
        ['wan:router:181.98.22.150:SFP-1-WAN', 900],
        ['wan:router:181.98.22.150:WAN-Bridge', 900]
      ]),
      dhcpLeases: new Map(),
      routerQueuesRest: []
    });
    db.saveRuntimeSnapshot(raw);
    for (const childId of [
      'wan:router:181.98.22.150:SFP-1-WAN',
      'wan:router:181.98.22.150:WAN-Bridge',
      'hub:router:181.98.22.150:if1'
    ]) {
      db.recordOfflineNode({
        node_id: childId,
        name: childId,
        node_type: childId.startsWith('wan:') ? 'wan' : 'hub',
        ip: null,
        mac: null,
        vendor: null,
        parent_id: 'router:181.98.22.150',
        parent_label: null,
        last_band: null,
        last_online_ts: 900,
        offline_since_ts: 950
      });
    }

    const loaded = state.loadSnapshotFromDb();
    expect(loaded).toBe(true);
    const nodeIds = state.topologyPayload.nodes.map((n) => n.id);
    expect(nodeIds).toEqual(['router', 'wan:router:SFP-1-WAN', 'wan:router:WAN-Bridge', 'ap:1']);
    const offline = db.getOfflineNodes();
    expect(offline.has('wan:router:181.98.22.150:SFP-1-WAN')).toBe(false);
    expect(offline.has('wan:router:181.98.22.150:WAN-Bridge')).toBe(false);
    expect(offline.has('hub:router:181.98.22.150:if1')).toBe(false);
    const lastOnline = (state as unknown as { lastOnlineTs: Map<string, number> }).lastOnlineTs;
    expect(lastOnline.has('wan:router:181.98.22.150:SFP-1-WAN')).toBe(false);
    expect(lastOnline.has('wan:router:181.98.22.150:WAN-Bridge')).toBe(false);
    expect(lastOnline.has('wan:router:SFP-1-WAN')).toBe(true);
    expect(
      state.topologyPayload.links.some(
        (l) =>
          l.source.includes('router:181.98.22.150') || l.target.includes('router:181.98.22.150')
      )
    ).toBe(false);
  });

  it('evicts already-orphaned WAN nodes in SQLite offline_nodes when owner device is no longer tracked', () => {
    const probeMock = vi.fn(async () => null);
    const { state, db } = makeTestState(probeMock);
    const router = makeDevice({
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      macs: new Set(['D0:EA:11:36:64:9E'])
    });
    const topology: TopologyPayload = {
      nodes: [
        { id: 'router', name: 'OFI-CEVT-001361', type: 'router', ip: '192.168.0.1' },
        { id: 'wan:router:SFP-1-WAN', name: 'SFP-1-WAN', type: 'wan', status: 'up' },
        {
          id: 'wan:router:181.98.22.150:SFP-1-WAN',
          name: 'SFP-1-WAN',
          type: 'wan',
          source: 'critical_retained',
          status: 'down'
        }
      ],
      links: [{ source: 'wan:router:SFP-1-WAN', target: 'router', status: 'up' }]
    };
    db.saveRuntimeSnapshot(
      serializeRuntimeSnapshot({
        siteName: 'CEVT',
        savedAt: 1000,
        devices: new Map([[router.id, router]]),
        topology,
        lastOnlineTs: new Map(),
        dhcpLeases: new Map(),
        routerQueuesRest: []
      })
    );
    db.recordOfflineNode({
      node_id: 'wan:router:181.98.22.150:SFP-1-WAN',
      name: 'SFP-1-WAN',
      node_type: 'wan',
      ip: null,
      mac: null,
      vendor: null,
      parent_id: null,
      parent_label: null,
      last_band: null,
      last_online_ts: 900,
      offline_since_ts: 950
    });
    expect(state.loadSnapshotFromDb()).toBe(true);
    expect(state.topologyPayload.nodes.map((n) => n.id)).toEqual([
      'router',
      'wan:router:SFP-1-WAN'
    ]);
    expect(db.getOfflineNodes().has('wan:router:181.98.22.150:SFP-1-WAN')).toBe(false);
  });

  it('handles colons in WAN interface names and prevents seed-ID prefix collisions', () => {
    expect(extractDerivedOwnerId('wan:router:eth0:1')).toBe('router');
    expect(extractDerivedOwnerId('wan:router:181.98.22.150:eth0:1')).toBe('router:181.98.22.150');
    expect(extractDerivedOwnerId('hub:switch:if3')).toBe('switch');
    expect(extractDerivedOwnerId('hub:router:181.98.22.150:if1')).toBe('router:181.98.22.150');
    expect(isDerivedFromDeviceId('router:181.98.22.150', 'router')).toBe(false);
    expect(isDerivedFromDeviceId('wan:router:181.98.22.150:SFP-1-WAN', 'router')).toBe(false);
    expect(isDerivedFromDeviceId('wan:router:SFP-1-WAN', 'router')).toBe(true);
    expect(
      isDerivedFromDeviceId('wan:router:181.98.22.150:SFP-1-WAN', 'router:181.98.22.150')
    ).toBe(true);
  });

  it('removes a discovered managed device and its derived WAN children on deleteNode', () => {
    const probeMock = vi.fn(async () => null);
    const { state } = makeTestState(probeMock);
    const dup = makeDevice({
      id: 'router:192.168.100.1',
      ip: '192.168.100.1',
      alt_ips: ['192.168.100.254'],
      name: 'Internet-ITT',
      metrics: {
        interfaces: [
          {
            if_index: 1,
            name: 'sfpplus2-ISP-iptel',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      }
    });
    state.devices.set(dup.id, dup);
    const ipMap = (state as unknown as { ipToDevId: Map<string, string> }).ipToDevId;
    ipMap.set('192.168.100.1', dup.id);
    ipMap.set('192.168.100.254', dup.id);
    state.rebuildTopology();
    expect(state.topologyPayload.nodes.some((n) => n.id === dup.id)).toBe(true);
    expect(
      state.topologyPayload.nodes.some(
        (n) => n.id === 'wan:router:192.168.100.1:sfpplus2-ISP-iptel'
      )
    ).toBe(true);

    const { topology } = state.deleteNode(dup.id);
    expect(state.devices.has(dup.id)).toBe(false);
    expect(ipMap.has('192.168.100.1')).toBe(false);
    expect(ipMap.has('192.168.100.254')).toBe(false);
    expect(topology.nodes.some((n) => n.id === dup.id)).toBe(false);
    expect(topology.nodes.some((n) => n.id === 'wan:router:192.168.100.1:sfpplus2-ISP-iptel')).toBe(
      false
    );
  });
});
