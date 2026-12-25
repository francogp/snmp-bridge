import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { collapseLaaFdbDuplicates } from '../src/server/mloCorrelation.ts';
import { shouldUpdateLastBand } from '../src/server/poller.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { formatWifiClientLinkLabel } from '../src/server/topologyNodes.ts';
import { appendRetainedOfflineNodes } from '../src/server/topologyRetained.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('live bugfixes regression suite', () => {
  it('merges winHostData metrics onto discovered Windows hosts in buildTopologyPayload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'win-host-data-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 7);
    db.open();
    try {
      const settings = loadSettings({
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        BRIDGE_DB_PATH: join(dir, 'metrics.db'),
        LAN_CIDRS: '192.168.88.0/24',
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false',
        TPLINK_ENABLED: 'false',
        NVR_ENABLED: 'false'
      });
      const oui = new OuiResolver(db, '', 30, 5, false);
      const router: ManagedDevice = {
        id: 'router',
        ip: '192.168.88.1',
        name: 'MikroTik-Franco',
        role: 'router',
        version: '3',
        sys_descr: 'RouterOS',
        macs: new Set(['AA:BB:CC:00:00:01']),
        metrics: { cpu_pct: 5, mem_used_pct: 30, interfaces: [] },
        topo: {
          router_macs: ['AA:BB:CC:00:00:01'],
          arp: [{ if_index: 2, ip: '192.168.88.250', mac: 'A0:36:BC:AC:E5:1A' }]
        },
        last_ok_ts: 1000,
        miss_count: 0
      };

      const { payload } = buildTopologyPayload({
        settings,
        devices: new Map([['router', router]]),
        lldpById: new Map(),
        lastParents: new Map(),
        oui,
        nvrData: null,
        nvrLastErr: null,
        wifiData: { aps: [], clients: [], stale: false },
        dhcpLeases: new Map([
          [
            'A0:36:BC:AC:E5:1A',
            { ip: '192.168.88.250', hostname: 'Franco-PC', comment: 'Franco-PC', status: 'bound' }
          ]
        ]),
        winHostData: new Map([
          [
            '192.168.88.250',
            {
              cpu_pct: 18.5,
              mem_used_pct: 47.2,
              uptime_sec: 3600,
              sys_descr: 'Windows 11 Home 26300',
              storage_used_pct: 62,
              storage: [{ name: 'C:', total_gb: 1000, free_gb: 380, used_pct: 62 }]
            }
          ]
        ])
      });

      const host = payload.nodes.find((n) => n.mac === 'A0:36:BC:AC:E5:1A');
      const link = payload.links.find((l) => l.target === host?.id);
      expect(host).toBeDefined();
      expect(host?.source).toBe('arp+win_exporter');
      expect(link?.label).toBe('win_exporter');
      expect(host?.cpu_pct).toBe(18.5);
      expect(host?.mem_used_pct).toBe(47.2);
      expect(host?.uptime_sec).toBe(3600);
      expect(host?.storage_used_pct).toBe(62);
    } finally {
      db.close();
    }
  });

  it('collapses IP-less LAA wifi_client duplicate against its primary wifi_client', () => {
    const primary: TopologyNode = {
      id: 'wifi:08:B3:39:19:27:89',
      name: 'Celular Franco - Poco F8 Ultra',
      type: 'wifi_client',
      ip: '192.168.88.245',
      mac: '08:B3:39:19:27:89',
      status: 'up'
    };
    const ghost: TopologyNode = {
      id: 'wifi:0A:B3:39:19:27:09',
      name: 'network_device',
      type: 'wifi_client',
      ip: null,
      mac: '0A:B3:39:19:27:09',
      status: 'down',
      source: 'offline_retained'
    };
    const linked = new Map<string, Set<string>>();
    const res = collapseLaaFdbDuplicates([primary, ghost], [], linked);
    expect(res.nodes.map((n) => n.id)).toEqual(['wifi:08:B3:39:19:27:89']);
    expect(linked.get('08:B3:39:19:27:89')?.has('0A:B3:39:19:27:09')).toBe(true);
  });

  it('reads SwOS mtxrGaugeTable temperature in whole degrees Celsius', async () => {
    const settings = loadSettings({
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'true',
      SWITCH_HOST: '192.168.88.2',
      SWITCH_SNMP_COMMUNITY: 'test-comm'
    });
    const client = new SnmpClient(settings);
    const getIntSpy = vi
      .spyOn(
        client as unknown as {
          safeGetInt: (v: string, d: string, h: string, oid: string) => Promise<number | null>;
        },
        'safeGetInt'
      )
      .mockImplementation(async (_v, _d, _h, oid) => {
        if (oid === '.1.3.6.1.4.1.14988.1.1.3.100.1.3.52.0') return 40;
        return null;
      });
    vi.spyOn(
      client as unknown as { safeWalkRows: () => Promise<readonly []> },
      'safeWalkRows'
    ).mockResolvedValue([]);

    const sensors = await client.probeSensors('2c', '/tmp/fake', '192.168.88.2');
    expect(getIntSpy).toHaveBeenCalled();
    expect(sensors.temp_c).toBe(40);
  });

  it('sanitizes wired 0dBm link labels', () => {
    expect(formatWifiClientLinkLabel('wired', 0)).toBe('wired');
    expect(formatWifiClientLinkLabel('unknown', 0)).toBeUndefined();
    expect(formatWifiClientLinkLabel('5G', -55)).toBe('5G -55dBm');
  });

  it('migrates SQLite v2 to v3 additively without wiping node_overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-v2-v3-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE node_overrides (
        node_id TEXT PRIMARY KEY,
        display_name TEXT,
        node_kind TEXT,
        icon_kind TEXT,
        hypervisor_name TEXT,
        notes TEXT,
        saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
        alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored')),
        detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1)),
        updated_at INTEGER NOT NULL,
        CHECK (NOT (alert_mode = 'ignored' AND saved = 0)),
        CHECK (NOT (detect_intruders = 1 AND saved = 0))
      );
      INSERT INTO node_overrides (node_id, display_name, saved, alert_mode, detect_intruders, updated_at)
      VALUES ('host:AA:BB', 'Saved PC', 1, 'critical', 0, 1000);
      CREATE TABLE offline_nodes (
        node_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        node_type TEXT NOT NULL,
        ip TEXT,
        mac TEXT,
        vendor TEXT,
        parent_id TEXT,
        parent_label TEXT,
        last_online_ts INTEGER NOT NULL,
        offline_since_ts INTEGER NOT NULL
      );
      INSERT INTO offline_nodes VALUES ('host:AA:BB', 'PC', 'host', '192.168.88.5', 'AA:BB:CC:00:00:01', 'Dell', 'router', 'ether2', 1000, 1100);
    `);
    raw.close();

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(SCHEMA_VERSION).toBe(5);
      expect(db.getMeta('schema_version')).toBe('5');
      expect(db.getNodeOverrides().get('host:AA:BB')?.display_name).toBe('Saved PC');
      expect(db.getNodeOverrides().get('host:AA:BB')?.alert_mode).toBe('critical');
      expect(db.getOfflineNodes().get('host:AA:BB')?.last_band).toBeNull();
    } finally {
      db.close();
    }
  });

  it('preserves prior Wi-Fi band against ambiguous wired rssi=0 updates', () => {
    expect(shouldUpdateLastBand('5G', 'wired', 0)).toBe(false);
    expect(shouldUpdateLastBand('2.4G', 'wired', 0)).toBe(false);
    expect(shouldUpdateLastBand('5G', 'wired', null)).toBe(true);
    expect(shouldUpdateLastBand('5G', '2.4G', -60)).toBe(true);
    expect(shouldUpdateLastBand(undefined, 'unknown', null)).toBe(false);
  });

  it('attaches last_band only to host/wifi_client retained nodes and replaces wired 0dBm labels', () => {
    const nodes: TopologyNode[] = [{ id: 'ap:1', name: 'AP', type: 'ap', status: 'up' }];
    const links: TopologyLink[] = [];
    const seen = new Set<string>(['ap:1']);
    appendRetainedOfflineNodes(
      {
        settings: { offlineRetentionHours: 72 },
        offlineNodes: new Map([
          [
            'wifi:1',
            {
              node_id: 'wifi:1',
              name: 'Phone',
              node_type: 'wifi_client',
              ip: '192.168.88.245',
              mac: '08:B3:39:19:27:89',
              vendor: null,
              parent_id: 'ap:1',
              parent_label: 'wired 0dBm',
              last_band: '5G',
              last_online_ts: 1000,
              offline_since_ts: 1100
            }
          ]
        ]),
        nowTs: 1200
      },
      seen,
      nodes,
      links,
      'ap:1'
    );
    const phone = nodes.find((n) => n.id === 'wifi:1');
    expect(phone?.type === 'wifi_client' ? phone.band : undefined).toBe('5G');
    expect(links.find((l) => l.target === 'wifi:1')?.label).toBe('5G');
  });
});
