import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  isIpAllowed,
  isIpInCidr,
  parseCidr,
  parseSnmpPortOverrides,
  snmpPortFor
} from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { isPublicIp } from '../src/server/ipUtils.ts';
import { computeRate, msUntilNextCleanupHour, negBackoffSec } from '../src/server/pollerUtils.ts';
import { parseLldpRemRows, parseSimpleQueues } from '../src/server/snmpNeighborParsers.ts';
import { OID_HR_STORAGE_FIXED_DISK, OID_HR_STORAGE_RAM } from '../src/server/snmpOids.ts';
import {
  classifyDeviceCapabilities,
  formatSwitchPortName,
  resolveSwosSfpFirst
} from '../src/server/snmpPortFormat.ts';
import { parseSizeKb, parseTimeticksSec } from '../src/server/snmpScalarParsers.ts';
import { parseHrStorage } from '../src/server/snmpStorageParsers.ts';
import { splitKv } from '../src/server/snmpTableParsers.ts';
import { inferMultiDeviceTree } from '../src/server/topologyBuilder.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];

function makeTempDb(): MetricsDB {
  const dir = mkdtempSync(join(tmpdir(), 'sb_test_'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.db'), 7);
  db.open();
  return db;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('server/config', () => {
  it('normalizes ::ffff: IPv4-mapped IPv6 before CIDR checks', () => {
    const lan = parseCidr('192.168.88.0/24');
    expect(isIpInCidr('192.168.88.42', lan)).toBe(true);
    expect(isIpInCidr('::ffff:192.168.88.42', lan)).toBe(true);
    expect(isIpInCidr('::ffff:10.0.0.5', lan)).toBe(false);
    expect(isIpAllowed('::ffff:127.0.0.1', [parseCidr('127.0.0.1/32')])).toBe(true);
  });

  it('parses SNMP_PORT_OVERRIDES for IPv4, hostname, and IPv6', () => {
    const overrides = parseSnmpPortOverrides('192.168.88.1:1161, [::1]:2161, nas.local:3161');
    expect(overrides.get('192.168.88.1')).toBe(1161);
    expect(overrides.get('::1')).toBe(2161);
    expect(overrides.get('nas.local')).toBe(3161);
    expect(() => parseSnmpPortOverrides('bad-entry')).toThrow('Invalid SNMP_PORT_OVERRIDES entry');
    expect(() => parseSnmpPortOverrides('192.168.88.1:99999')).toThrow(
      'Invalid SNMP_PORT_OVERRIDES port'
    );
  });

  it('loads SNMP_DISCOVERY_RETRIES with default 1 and honors explicit values', () => {
    const defaults = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false'
    });
    expect(defaults.snmpDiscoveryRetries).toBe(1);
    const custom = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      SNMP_DISCOVERY_TIMEOUT_SECONDS: '4',
      SNMP_DISCOVERY_RETRIES: '3'
    });
    expect(custom.snmpDiscoveryTimeout).toBe(4);
    expect(custom.snmpDiscoveryRetries).toBe(3);
    const zero = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      SNMP_DISCOVERY_RETRIES: '0'
    });
    expect(zero.snmpDiscoveryRetries).toBe(0);
  });

  it('validates BRIDGE_API_KEY and loads defaults cleanly', () => {
    expect(() => loadTestSettings({ BRIDGE_API_KEY: 'change-me' })).toThrow('BRIDGE_API_KEY');
    const s = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'super-secret-non-placeholder-token-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      SNMP_PORT_OVERRIDES: '192.168.88.200:1161'
    });
    expect(s.port).toBe(8010);
    expect(snmpPortFor(s, '192.168.88.200')).toBe(1161);
    expect(snmpPortFor(s, '192.168.88.201')).toBe(161);
  });
});

describe('server/db', () => {
  it('stores samples, camera state, OUI cache, prefs meta, and cleans old samples only', async () => {
    const db = makeTempDb();
    const now = 1_700_000_000;
    const oldTs = now - 10 * 86400;
    db.writeRouterSample(oldTs, 10, 20, 100);
    db.writeRouterSample(now, 15, 35, 200);
    db.writeDeviceSample(oldTs, 'dev1', 5, 10, 50);
    db.writeDeviceSample(now, 'dev1', 12, 40, 250);
    db.writeInterfaceSamples([
      [oldTs, 'router', 'ether1', 'up', 1000, 1.5, 0.5],
      [now, 'router', 'ether1', 'up', 1000, 5.5, 2.5]
    ]);
    db.setMeta('ui_expand_all_hosts', '1');
    db.upsertNodeOverride('node-1', 'Custom Name', 'server', 'rack 1', now);
    db.replaceOuiCache(new Map([['005056', 'VMware, Inc.']]), now);

    const deleted = await db.cleanupOldChunked(now);
    expect(deleted).toBe(3);
    expect(db.getMeta('ui_expand_all_hosts')).toBe('1');
    expect(db.getNodeOverrides().get('node-1')?.display_name).toBe('Custom Name');
    expect(db.getOuiCache().entries.get('005056')).toBe('VMware, Inc.');

    const hist = db.getHistory(24, ['ether1'], 'router', 'switch', now);
    expect(hist.bucket_seconds).toBe(300);
    expect(hist.router).toHaveLength(1);
    expect(hist.wans.get('ether1')?.length).toBe(1);

    const cams = db.updateAndGetCameraHistory(now, [
      { id: '1', name: 'Entrada', online: true },
      { id: '2', name: 'Patio', online: false }
    ]);
    expect(cams.get('1')?.ever_online).toBe(true);
    expect(cams.get('2')?.ever_online).toBe(false);
    db.close();
  });
});

describe('server/snmpClient helpers', () => {
  it('parses hrStorage RAM and fixed disks, skipping pseudo mounts', () => {
    const res = parseHrStorage(
      [
        ['.1.3.6.1.2.1.25.2.3.1.2.1', OID_HR_STORAGE_RAM],
        ['.1.3.6.1.2.1.25.2.3.1.2.2', OID_HR_STORAGE_FIXED_DISK],
        ['.1.3.6.1.2.1.25.2.3.1.2.3', OID_HR_STORAGE_FIXED_DISK]
      ],
      [
        ['.1.3.6.1.2.1.25.2.3.1.3.1', '"Physical memory"'],
        ['.1.3.6.1.2.1.25.2.3.1.3.2', '"/"'],
        ['.1.3.6.1.2.1.25.2.3.1.3.3', '"/run/user/1000"']
      ],
      [
        ['.1.3.6.1.2.1.25.2.3.1.4.1', '1024'],
        ['.1.3.6.1.2.1.25.2.3.1.4.2', '4096'],
        ['.1.3.6.1.2.1.25.2.3.1.4.3', '4096']
      ],
      [
        ['.1.3.6.1.2.1.25.2.3.1.5.1', '1000'],
        ['.1.3.6.1.2.1.25.2.3.1.5.2', '1000'],
        ['.1.3.6.1.2.1.25.2.3.1.5.3', '1000']
      ],
      [
        ['.1.3.6.1.2.1.25.2.3.1.6.1', '500'],
        ['.1.3.6.1.2.1.25.2.3.1.6.2', '250'],
        ['.1.3.6.1.2.1.25.2.3.1.6.3', '100']
      ],
      true
    );
    expect(res.memUsedPct).toBe(50);
    expect(res.storage).toHaveLength(1);
    expect(res.storage[0]?.name).toBe('/');
    expect(res.storageUsedPct).toBe(25);
  });

  it('parses sizes, timeticks, kv lines, port names, capabilities, and LLDP rows', () => {
    expect(parseSizeKb('16 TB')).toBe(16 * 1024 ** 3);
    expect(parseSizeKb('No Such Object')).toBeNull();
    expect(parseTimeticksSec('12345')).toBe(123);
    expect(parseTimeticksSec('1:02:03:04.50')).toBe(86400 + 7200 + 180 + 4);
    expect(splitKv('.1.2.3 "ok"\n.1.2.4 No Such Object')).toEqual([['.1.2.3', '"ok"']]);

    expect(formatSwitchPortName(9, 'Uplink', '', 'CSS610-8G-2S+')).toEqual([
      'SFP1',
      'Uplink',
      'SFP1 (Uplink)'
    ]);

    const crs305Entries = [
      { ifIndex: 1, descr: 'MGMT', name: 'MGMT' },
      { ifIndex: 2, descr: 'DC-CORE-000973', name: 'DC-CORE-000973' },
      { ifIndex: 3, descr: 'SFP2', name: 'SFP2' },
      { ifIndex: 4, descr: 'LAB-001313', name: 'LAB-001313' },
      { ifIndex: 5, descr: 'MEDICION-000723', name: 'MEDICION-000723' }
    ];
    const crs305SfpFirst = resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', crs305Entries);
    expect(crs305SfpFirst).toBe(false);
    expect(
      crs305Entries.map((e) =>
        formatSwitchPortName(e.ifIndex, e.descr, e.name, 'CRS305-1G-4S+ SwOS v2.20', crs305SfpFirst)
      )
    ).toEqual([
      ['Port1', 'MGMT', 'Port1 (MGMT)'],
      ['SFP1', 'DC-CORE-000973', 'SFP1 (DC-CORE-000973)'],
      ['SFP2', 'SFP2', 'SFP2'],
      ['SFP3', 'LAB-001313', 'SFP3 (LAB-001313)'],
      ['SFP4', 'MEDICION-000723', 'SFP4 (MEDICION-000723)']
    ]);

    const crs317SfpFirst = resolveSwosSfpFirst('CRS317-1G-16S+ SwOS v2.20', [
      { ifIndex: 1, descr: 'OFI-CEVT-001361', name: 'OFI-CEVT-001361' },
      { ifIndex: 4, descr: 'SFP4', name: 'SFP4' }
    ]);
    expect(crs317SfpFirst).toBe(true);
    expect(
      formatSwitchPortName(1, 'OFI-CEVT-001361', '', 'CRS317-1G-16S+', crs317SfpFirst)
    ).toEqual(['SFP1', 'OFI-CEVT-001361', 'SFP1 (OFI-CEVT-001361)']);
    expect(
      resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', [{ ifIndex: 1, descr: 'Port1', name: '' }])
    ).toBe(false);
    expect(
      resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', [{ ifIndex: 3, descr: 'SFP99', name: '' }])
    ).toBeUndefined();
    expect(
      resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', [{ ifIndex: 3, descr: 'SFP2', name: 'SFP3' }])
    ).toBe(false);
    expect(
      resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', [
        { ifIndex: 1, descr: 'SFP1', name: '' },
        { ifIndex: 3, descr: 'SFP2', name: '' }
      ])
    ).toBeUndefined();
    expect(
      resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', [{ ifIndex: 3, descr: 'SFP 2', name: '' }])
    ).toBe(false);
    expect(
      resolveSwosSfpFirst('Aruba 1960 12XGT 4SFP+', [{ ifIndex: 1, descr: 'SFP1', name: '' }])
    ).toBeUndefined();
    expect(resolveSwosSfpFirst('CRS305-1G-4S+ SwOS v2.20', [])).toBeUndefined();
    expect(classifyDeviceCapabilities('MT', 'MikroTik RouterOS 7', 1, 0, true).role).toBe('router');
    expect(classifyDeviceCapabilities('Linux', 'Linux 6.8', 1, 0, true).role).toBe('host');
    expect(classifyDeviceCapabilities('SW', 'Aruba 1960', 2, 24, false).role).toBe('switch');

    const lldp = parseLldpRemRows(
      [['.1.0.8802.1.1.2.1.3.7.1.4.2', '"Port2"']],
      [['.1.0.8802.1.1.2.1.4.1.1.5.0.2.1', '"AA BB CC DD EE FF"']],
      [['.1.0.8802.1.1.2.1.4.1.1.7.0.2.1', '"ether1"']],
      [['.1.0.8802.1.1.2.1.4.1.1.9.0.2.1', '"Core"']]
    );
    expect(lldp[0]?.rem_chassis_mac).toBe('AA:BB:CC:DD:EE:FF');
    expect(lldp[0]?.local_port).toBe('Port2');
  });
});

describe('server/poller helpers', () => {
  it('classifies public IPs, backoff schedule, rates, and tree inference', () => {
    expect(isPublicIp('1.1.1.1')).toBe(true);
    expect(isPublicIp('192.168.88.1')).toBe(false);
    expect(isPublicIp('10.0.0.1')).toBe(false);
    expect(isPublicIp('100.64.0.1')).toBe(false);
    expect(negBackoffSec(1)).toBe(300);
    expect(negBackoffSec(2)).toBe(1800);
    expect(negBackoffSec(5)).toBe(7200);

    expect(computeRate([10, 100, 1_000_000, 500_000], 20, 110, 2_250_000, 1_750_000)).toEqual([
      1, 1
    ]);
    expect(computeRate([10, 100, 1_000_000, 500_000], 20, 50, 2_000_000, 1_000_000)).toEqual([
      null,
      null
    ]);

    const { parentMap, depthMap } = inferMultiDeviceTree(
      [
        {
          id: 'r1',
          ip: '192.168.88.1',
          name: 'Router',
          macs: ['AA:00:00:00:00:01'],
          topo: { default_wan_if_indices: [1] }
        }
      ],
      [
        {
          id: 's1',
          ip: '192.168.88.2',
          name: 'Switch',
          macs: ['AA:00:00:00:00:02'],
          metrics: { ports: [{ if_index: 6, display: 'Port6', speed_mbps: 1000 }] },
          topo: { fdb: [{ mac: 'AA:00:00:00:00:01', if_index: 6 }] }
        }
      ],
      new Map(),
      new Map()
    );
    expect(parentMap.get('s1')?.[0]).toBe('r1');
    expect(depthMap.get('r1')).toBe(0);
    expect(depthMap.get('s1')).toBe(1);
  });

  it('parses OFFLINE_RETENTION_HOURS / DB_CLEANUP_HOUR and schedules daily midnight cleanup', () => {
    const def = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false'
    });
    expect(def.offlineRetentionHours).toBe(336);
    expect(def.dbCleanupHour).toBe(0);

    const custom = loadTestSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      OFFLINE_RETENTION_HOURS: '48',
      DB_CLEANUP_HOUR: '3'
    });
    expect(custom.offlineRetentionHours).toBe(48);
    expect(custom.dbCleanupHour).toBe(3);

    const at2330 = new Date(2026, 11, 22, 23, 30, 0, 0).getTime();
    expect(msUntilNextCleanupHour(at2330, 0)).toBe(30 * 60 * 1000);
    const at0015 = new Date(2026, 11, 22, 0, 15, 0, 0).getTime();
    expect(msUntilNextCleanupHour(at0015, 0)).toBe((23 * 60 + 45) * 60 * 1000);
    const atExact = new Date(2026, 11, 22, 3, 0, 0, 0).getTime();
    expect(msUntilNextCleanupHour(atExact, 3)).toBe(24 * 60 * 60 * 1000);
  });

  it('persists offline_nodes only once per disconnect, clears on reconnect, and prunes after retention', () => {
    const dir = mkdtempSync(join(tmpdir(), 'offline-db-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();

    db.recordOfflineNode({
      node_id: 'host:AA:BB:CC:DD:EE:01',
      name: 'PC-Oficina',
      node_type: 'host',
      ip: '192.168.0.50',
      mac: 'AA:BB:CC:DD:EE:01',
      vendor: 'Dell',
      parent_id: 'switch:1',
      parent_label: 'Port4',
      last_band: null,
      last_online_ts: 1000,
      offline_since_ts: 1000 + 2 * 3600
    });
    // Subsequent poll while offline must preserve the original offline_since_ts
    db.recordOfflineNode({
      node_id: 'host:AA:BB:CC:DD:EE:01',
      name: 'PC-Oficina',
      node_type: 'host',
      ip: '192.168.0.50',
      mac: 'AA:BB:CC:DD:EE:01',
      vendor: 'Dell',
      parent_id: 'switch:1',
      parent_label: 'Port4',
      last_band: null,
      last_online_ts: 9999,
      offline_since_ts: 9999
    });
    expect(db.getOfflineNodes().get('host:AA:BB:CC:DD:EE:01')?.offline_since_ts).toBe(
      1000 + 2 * 3600
    );
    expect(db.getOfflineNodes().get('host:AA:BB:CC:DD:EE:01')?.last_online_ts).toBe(1000);

    // Prune after 72h keeps recent entry and drops expired one
    db.recordOfflineNode({
      node_id: 'host:AA:BB:CC:DD:EE:02',
      name: 'PC-Vieja',
      node_type: 'host',
      ip: '192.168.0.51',
      mac: 'AA:BB:CC:DD:EE:02',
      vendor: null,
      parent_id: 'switch:1',
      parent_label: 'Port5',
      last_band: null,
      last_online_ts: 1000,
      offline_since_ts: 1000
    });
    const now73h = 1000 + 73 * 3600;
    const pruned = db.pruneExpiredOfflineNodes(72, now73h);
    expect(pruned).toBe(1);
    expect(db.getOfflineNodes().has('host:AA:BB:CC:DD:EE:02')).toBe(false);
    expect(db.getOfflineNodes().has('host:AA:BB:CC:DD:EE:01')).toBe(true);

    // Clear on reconnect
    db.clearOfflineNodes(['host:AA:BB:CC:DD:EE:01']);
    expect(db.getOfflineNodes().size).toBe(0);
    db.close();
  });

  it('never prunes offline_nodes rows that are saved or critical, even past 72h or with retention 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'critical-prune-db-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();

    const critId = 'host:AA:BB:CC:DD:EE:99';
    const normalId = 'host:AA:BB:CC:DD:EE:88';
    db.setNodeState(critId, true, 'critical', 1000);
    db.recordOfflineNode({
      node_id: critId,
      name: 'Server-Crit',
      node_type: 'host',
      ip: '192.168.88.210',
      mac: 'AA:BB:CC:DD:EE:99',
      vendor: null,
      parent_id: 'switch:1',
      parent_label: 'Port8',
      last_band: null,
      last_online_ts: 1000,
      offline_since_ts: 1000
    });
    db.recordOfflineNode({
      node_id: normalId,
      name: 'Normal-Host',
      node_type: 'host',
      ip: '192.168.88.211',
      mac: 'AA:BB:CC:DD:EE:88',
      vendor: null,
      parent_id: 'switch:1',
      parent_label: 'Port9',
      last_band: null,
      last_online_ts: 1000,
      offline_since_ts: 1000
    });

    const farFuture = 1000 + 365 * 24 * 3600;
    const pruned72 = db.pruneExpiredOfflineNodes(72, farFuture);
    expect(pruned72).toBe(1);
    expect(db.getOfflineNodes().has(normalId)).toBe(false);
    expect(db.getOfflineNodes().has(critId)).toBe(true);

    const prunedZero = db.pruneExpiredOfflineNodes(0, farFuture);
    expect(prunedZero).toBe(0);
    expect(db.getOfflineNodes().has(critId)).toBe(true);
    db.close();
  });

  it('parses MikroTik Simple Queues dynamically by name across arbitrary OID indices', () => {
    const rows: Array<readonly [string, string]> = [
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.2.3', '"queue-isp1"'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.8.3', '100000'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.9.3', '200000'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.10.3', '500'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.11.3', '600'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.12.3', '1'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.13.3', '2'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.2.12', '"queue-admin"'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.8.12', '4096'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.2.99', '""']
    ];
    const parsed = parseSimpleQueues(rows);
    expect(parsed).toEqual([
      {
        name: 'queue-isp1',
        bytes_in: 100000,
        bytes_out: 200000,
        packets_in: 500,
        packets_out: 600,
        queues_in: 1,
        queues_out: 2
      },
      {
        name: 'queue-admin',
        bytes_in: 4096,
        bytes_out: null,
        packets_in: null,
        packets_out: null,
        queues_in: null,
        queues_out: null
      }
    ]);

    // Reindexed from .3 -> .9 preserves queue name mapping
    const reindexed = parseSimpleQueues([
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.2.9', '"queue-isp1"'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.8.9', '225000'],
      ['.1.3.6.1.4.1.14988.1.1.2.1.1.9.9', '325000']
    ]);
    expect(reindexed[0]?.name).toBe('queue-isp1');
    expect(reindexed[0]?.bytes_in).toBe(225000);

    // Queue rate calculation: valid delta then counter reset returns [null, null]
    const [rxMbps, txMbps] = computeRate([1000, 1000, 100000, 200000], 1010, 1010, 1350000, 450000);
    expect(rxMbps).toBe(1);
    expect(txMbps).toBe(0.2);
    const [resetRx, resetTx] = computeRate([1010, 1010, 1350000, 450000], 1020, 1020, 500, 200);
    expect(resetRx).toBeNull();
    expect(resetTx).toBeNull();
  });
});
