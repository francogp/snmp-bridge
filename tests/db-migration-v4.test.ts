import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { parseRuntimeSnapshot, serializeRuntimeSnapshot } from '../src/server/topologySnapshot.ts';

const openDbs: MetricsDB[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

function withTempDbPath(fn: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v4-'));
  try {
    fn(join(dir, 'metrics.db'));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release delays in failed RED assertions.
    }
  }
}

describe('SQLite schema v3 -> v4 migration & node_identities', () => {
  it('exposes SCHEMA_VERSION = 12', () => {
    expect(SCHEMA_VERSION).toBe(20);
  });

  it('migrates v3 DB in-place merging host:/arp:/wifi: duplicates into dev:<MAC> and preserving meta/history', () => {
    withTempDbPath((dbPath) => {
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE router_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
        CREATE TABLE interface_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL, status TEXT, speed_mbps REAL, rx_mbps REAL, tx_mbps REAL, PRIMARY KEY (device, if_name, ts));
        CREATE TABLE nvr_camera_state (camera_id TEXT PRIMARY KEY, name TEXT, ever_online INTEGER NOT NULL DEFAULT 0, last_online_ts INTEGER);
        CREATE TABLE device_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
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
        CREATE TABLE oui_cache (prefix TEXT PRIMARY KEY, vendor TEXT NOT NULL);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE offline_nodes (
          node_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          node_type TEXT NOT NULL,
          ip TEXT,
          mac TEXT,
          vendor TEXT,
          parent_id TEXT,
          parent_label TEXT,
          last_band TEXT,
          last_online_ts INTEGER NOT NULL,
          offline_since_ts INTEGER NOT NULL
        );
        INSERT INTO meta VALUES ('schema_version', '3');
        INSERT INTO meta VALUES ('runtime_snapshot_v1', '{"version":1}');
        INSERT INTO meta VALUES ('ui_thresholds_v1', '{"global":{"temp":{"warn":70,"crit":85}}}');
        INSERT INTO router_samples VALUES (1000, 'router', 10, 20, 300, 40);

        INSERT INTO node_overrides VALUES ('host:a0:36:bc:ac:e5:1a', 'Franco-PC', 'desktop', 'desktop', NULL, 'note-host', 1, 'ignored', 0, 200);
        INSERT INTO node_overrides VALUES ('arp:A0:36:BC:AC:E5:1A', 'Franco-ARP', NULL, NULL, 'hv1', NULL, 0, 'normal', 0, 200);
        INSERT INTO node_overrides VALUES ('wifi:A0:36:BC:AC:E5:1A', NULL, NULL, NULL, NULL, NULL, 0, 'critical', 0, 150);

        INSERT INTO offline_nodes VALUES ('host:A0:36:BC:AC:E5:1A', 'Franco-PC', 'host', '192.168.88.250', 'A0:36:BC:AC:E5:1A', 'ASUS', 'switch', 'Ether 1', NULL, 500, 400);
        INSERT INTO offline_nodes VALUES ('arp:A0:36:BC:AC:E5:1A', 'Franco-PC-ARP', 'host', '192.168.88.250', 'A0:36:BC:AC:E5:1A', 'ASUS', 'router', 'ARP', NULL, 600, 550);
      `);
      raw.close();

      const db = new MetricsDB(dbPath, 7);
      db.open();
      openDbs.push(db);
      expect(db.getMeta('schema_version')).toBe('20');
      expect(db.getMeta('runtime_snapshot_v1')).toBeNull();
      expect(JSON.parse(db.getMeta('ui_thresholds_v1')!)).toMatchObject({
        global: {
          temp: { warn: 70, crit: 85 },
          printer_supply: { warn: 15, crit: 5 },
          wifi_rssi: { warn: -80, crit: -85 },
          optical_rx_dbm: { warn: -20, crit: -24 },
          sfp_temp_c: { warn: 65, crit: 75 },
          port_err_rate: { warn: 1, crit: 10 },
          port_flaps_1h: { warn: 3, crit: 10 }
        }
      });

      const ov = db.getNodeOverrides();
      expect(ov.size).toBe(1);
      const merged = ov.get('dev:A0:36:BC:AC:E5:1A');
      expect(merged?.saved).toBe(true);
      expect(merged?.alert_mode).toBe('critical');
      expect(merged?.display_name).toBe('Franco-PC');
      expect(merged?.hypervisor_name).toBe('hv1');
      expect(merged?.notes).toBe('note-host');

      const offline = db.getOfflineNodes();
      expect(offline.size).toBe(1);
      const off = offline.get('dev:A0:36:BC:AC:E5:1A');
      expect(off?.name).toBe('Franco-PC-ARP');
      expect(off?.last_online_ts).toBe(600);
      expect(off?.offline_since_ts).toBe(400);

      // Verify historical row survived
      const check = new Database(dbPath);
      const count = check.prepare('SELECT COUNT(*) as c FROM router_samples').get() as {
        c: number;
      };
      expect(count.c).toBe(1);
      check.close();
      db.close();
    });
  });

  it('chains v2 -> v3 -> v4 migration when offline_nodes.last_band is missing', () => {
    withTempDbPath((dbPath) => {
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE router_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
        CREATE TABLE interface_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, if_name TEXT NOT NULL, status TEXT, speed_mbps REAL, rx_mbps REAL, tx_mbps REAL, PRIMARY KEY (device, if_name, ts));
        CREATE TABLE nvr_camera_state (camera_id TEXT PRIMARY KEY, name TEXT, ever_online INTEGER NOT NULL DEFAULT 0, last_online_ts INTEGER);
        CREATE TABLE device_samples (ts INTEGER NOT NULL, device TEXT NOT NULL, cpu_pct REAL, mem_used_pct REAL, uptime_sec INTEGER, temp_c REAL, PRIMARY KEY (device, ts));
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
        CREATE TABLE oui_cache (prefix TEXT PRIMARY KEY, vendor TEXT NOT NULL);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
        INSERT INTO meta VALUES ('schema_version', '2');
        INSERT INTO node_overrides VALUES ('arp:24:5E:BE:41:1C:DE', 'NAS Franco', NULL, 'nas', NULL, NULL, 1, 'normal', 0, 100);
      `);
      raw.close();

      const db = new MetricsDB(dbPath, 7);
      db.open();
      openDbs.push(db);
      expect(db.getMeta('schema_version')).toBe('20');
      expect(db.getNodeOverrides().get('dev:24:5E:BE:41:1C:DE')?.saved).toBe(true);
      db.close();
    });
  });

  it('enforces manual > auto precedence and atomic linkNodeIdentityWithMerge', () => {
    withTempDbPath((dbPath) => {
      const db = new MetricsDB(dbPath, 7);
      db.open();
      openDbs.push(db);
      db.setNodeState('dev:08:B3:39:19:27:89', true, 'normal', 100);
      db.setNodeState('dev:08:B3:39:9C:27:89', false, 'critical', 200);
      db.setNodeCustomName('dev:08:B3:39:9C:27:89', 'Poco Secondary', 200);

      db.linkNodeIdentityWithMerge('dev:08:B3:39:19:27:89', '08:B3:39:9C:27:89', 300);

      const ids = db.getNodeIdentities();
      expect(ids).toEqual([
        {
          id_type: 'mac',
          id_value: '08:B3:39:9C:27:89',
          node_id: 'dev:08:B3:39:19:27:89',
          source: 'manual',
          updated_at: 300
        }
      ]);

      // Auto upsert must NOT overwrite manual row
      db.upsertNodeIdentities([
        {
          id_type: 'mac',
          id_value: '08:B3:39:9C:27:89',
          node_id: 'dev:AA:AA:AA:AA:AA:99',
          source: 'auto',
          updated_at: 400
        }
      ]);
      expect(db.getNodeIdentities()[0]?.node_id).toBe('dev:08:B3:39:19:27:89');
      expect(db.getNodeIdentities()[0]?.source).toBe('manual');

      const ov = db.getNodeOverrides();
      expect(ov.has('dev:08:B3:39:9C:27:89')).toBe(false);
      expect(ov.get('dev:08:B3:39:19:27:89')?.saved).toBe(true);
      expect(ov.get('dev:08:B3:39:19:27:89')?.alert_mode).toBe('critical');
      expect(ov.get('dev:08:B3:39:19:27:89')?.display_name).toBe('Poco Secondary');

      expect(db.deleteNodeIdentity('mac', '08:B3:39:9C:27:89')).toBe(true);
      expect(db.getNodeIdentities()).toEqual([]);
      db.close();
    });
  });
});

describe('topologySnapshot v2', () => {
  it('rejects snapshot version 1 and strips stale ip_conflicts on parse', () => {
    const legacy = JSON.stringify({
      version: 1,
      saved_at: 1000,
      site_name: 'test',
      devices: [],
      topology: { nodes: [], links: [] },
      last_online_ts: [],
      dhcp_leases: [],
      router_queues_rest: []
    });
    expect(parseRuntimeSnapshot(legacy, 'test')).toBeNull();

    const raw = serializeRuntimeSnapshot({
      siteName: 'test',
      savedAt: 1000,
      devices: new Map(),
      topology: {
        nodes: [
          {
            id: 'dev:AA:AA:AA:AA:AA:01',
            type: 'host',
            name: 'PC-A',
            is_intruder: true,
            ip_conflicts: [
              {
                ip: '192.168.88.50',
                peer_id: 'dev:BA:BB:BB:BB:BB:02',
                peer_name: 'PC-B',
                peer_mac: 'BA:BB:BB:BB:BB:02',
                reason: 'active_arp_clash'
              }
            ]
          }
        ],
        links: []
      },
      lastOnlineTs: new Map(),
      dhcpLeases: new Map(),
      routerQueuesRest: []
    });
    const parsed = parseRuntimeSnapshot(raw, 'test');
    expect(parsed?.topology.nodes[0]?.is_intruder).toBeUndefined();
    expect(parsed?.topology.nodes[0]?.ip_conflicts).toBeUndefined();
  });
});
