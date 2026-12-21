import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  isIpAllowed,
  isIpInCidr,
  loadSettings,
  parseCidr,
  parseSnmpPortOverrides,
  snmpPortFor
} from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { computeRate, isPublicIp, negBackoffSec } from '../src/server/poller.ts';
import { OID_HR_STORAGE_FIXED_DISK, OID_HR_STORAGE_RAM } from '../src/server/snmpOids.ts';
import {
  classifyDeviceCapabilities,
  formatSwitchPortName,
  parseLldpRemRows,
  parseSizeKb,
  parseTimeticksSec,
  splitKv
} from '../src/server/snmpParsers.ts';
import { parseHrStorage } from '../src/server/snmpStorageParsers.ts';
import { inferMultiDeviceTree } from '../src/server/topologyBuilder.ts';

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

  it('validates BRIDGE_API_KEY and loads defaults cleanly', () => {
    expect(() => loadSettings({ BRIDGE_API_KEY: 'change-me' })).toThrow('BRIDGE_API_KEY');
    const s = loadSettings({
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
  it('stores samples, camera state, OUI cache, prefs meta, and cleans old samples only', () => {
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

    const deleted = db.cleanupOld(now);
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
});
