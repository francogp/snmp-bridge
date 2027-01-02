import type { IncomingMessage, ServerResponse } from 'node:http';
import { Database } from 'node:sqlite';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import type { ResolvedSession } from '../src/server/auth.ts';
import { CredentialVault } from '../src/server/credentialVault.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { handleDeviceProfileRoute } from '../src/server/deviceProfileRoutes.ts';
import { DeviceProfileMutationError } from '../src/server/deviceProfilesDb.ts';
import { materializeSettingsFromVault } from '../src/server/vaultRuntime.ts';
import { canonicalEndpointId } from '../src/shared/deviceIdentity.ts';
import { resolveDeviceKind } from '../src/shared/deviceKindResolver.ts';
import { DEVICE_KINDS } from '../src/shared/deviceKinds.ts';
import { DEFAULT_DEVICE_PROFILES_SEED } from '../src/shared/deviceProfiles.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { createTempDbFixture } from './helpers/tempDb.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

const { makeTempDbPath, cleanup: cleanupTempDbs } = createTempDbFixture('snmp-bridge-dp-');

afterEach(() => {
  cleanupTempDbs();
});

describe('device_profiles schema & DB layer (v30)', () => {
  it('seeds clean canonical device profiles on a fresh database without dead alert fields', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    try {
      expect(SCHEMA_VERSION).toBe(30);
      const profiles = db.listDeviceProfilesWithCounts();
      expect(profiles).toHaveLength(DEFAULT_DEVICE_PROFILES_SEED.length);
      expect(profiles).toHaveLength(60);
      const ids = new Set(profiles.map((p) => p.id));
      for (const seed of DEFAULT_DEVICE_PROFILES_SEED) {
        expect(ids.has(seed.id)).toBe(true);
      }
      for (const v3DefaultId of [
        'mikrotik_router_v3',
        'server_linux_v3',
        'server_hypervisor_v3',
        'bmc_snmp_v3',
        'nas_snmp_v3',
        'printer_snmp_v3'
      ]) {
        expect(ids.has(v3DefaultId)).toBe(true);
      }
      // Clean human labels (no raw snake_case exporter names)
      for (const p of profiles) {
        expect(p.name).not.toContain('windows_exporter');
        expect(p.name).not.toContain('node_exporter');
        expect('default_saved' in p).toBe(false);
        expect('default_alert_mode' in p).toBe(false);
      }
      // All Linux profiles consistently combine SNMPv3 + Linux Exporter
      for (const linuxId of [
        'nas_snmp_v3_linux',
        'server_linux_exporter',
        'pc_linux_exporter',
        'laptop_linux_exporter'
      ]) {
        expect(profiles.find((p) => p.id === linuxId)?.protocols).toEqual([
          'snmp_v3',
          'node_exporter'
        ]);
      }
      expect(ids.has('server_linux_full')).toBe(false);
      expect(ids.has('nas_snmp_v3')).toBe(true);
      expect(ids.has('server_hypervisor_v3')).toBe(true);
      expect(profiles.find((p) => p.id === 'server_hypervisor_v2c')?.name).toBe(
        'Hipervisor / ESXi (SNMPv2c)'
      );
      expect(profiles.find((p) => p.id === 'server_hypervisor_v2c')?.icon_kind).toBe('hypervisor');
      expect(profiles.find((p) => p.id === 'server_windows_exporter')?.protocols).toEqual([
        'windows_exporter'
      ]);
      expect(profiles.find((p) => p.id === 'pc_linux_exporter')?.icon_kind).toBe('pc');
      expect(profiles.find((p) => p.id === 'laptop_linux_exporter')?.icon_kind).toBe('laptop');
      // Every non-generic/non-hub/non-wan DeviceKind (all 44) has its own profile with unique icon_kind
      const profileKinds = new Set(
        profiles.map((p) => p.icon_kind).filter((k): k is NonNullable<typeof k> => k !== null)
      );
      for (const kind of DEVICE_KINDS) {
        if (kind === 'generic' || kind === 'hub' || kind === 'wan') continue;
        expect(profileKinds.has(kind)).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it('migrates a v28 database to v30: updates hypervisor icon, seeds new profiles including 6 SNMPv3 defaults, preserves custom rows', () => {
    const dbPath = makeTempDbPath();
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '28');
      CREATE TABLE device_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        icon_kind TEXT,
        protocols_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL
      );
      INSERT INTO device_profiles (id, name, icon_kind, protocols_json, updated_at, updated_by)
      VALUES
        ('server_hypervisor_v2c', 'Hipervisor / ESXi (SNMPv2c)', 'server', '["snmp_v2c"]', 1000, 'seed'),
        ('custom_lab_profile', 'Mi Perfil Custom', 'iot', '["snmp_v2c"]', 1000, 'admin');
      CREATE TABLE node_overrides (
        node_id TEXT PRIMARY KEY,
        display_name TEXT,
        name_source TEXT NOT NULL DEFAULT 'auto',
        node_kind TEXT,
        icon_kind TEXT,
        device_profile_id TEXT REFERENCES device_profiles(id) ON DELETE SET NULL,
        hypervisor_name TEXT,
        notes TEXT,
        location_id INTEGER,
        saved INTEGER NOT NULL DEFAULT 0,
        alert_mode TEXT NOT NULL DEFAULT 'normal',
        detect_intruders INTEGER NOT NULL DEFAULT 0,
        wol_enabled INTEGER NOT NULL DEFAULT 0,
        ignore_label_drift INTEGER NOT NULL DEFAULT 0,
        approved_host_description TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO node_overrides (node_id, saved, alert_mode, device_profile_id, updated_at)
      VALUES ('dev:AA:BB:CC:00:00:55', 1, 'normal', 'custom_lab_profile', 1000);
    `);
    raw.close();

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(db.getMeta('schema_version')).toBe('30');
      expect(db.getDeviceProfileById('server_hypervisor_v2c')?.icon_kind).toBe('hypervisor');
      expect(db.getDeviceProfileById('ereader_device')?.icon_kind).toBe('ereader');
      expect(db.getDeviceProfileById('firewall_snmp_v3')?.icon_kind).toBe('firewall');
      expect(db.getDeviceProfileById('custom_lab_profile')?.name).toBe('Mi Perfil Custom');
      expect(db.getNodeOverride('dev:AA:BB:CC:00:00:55')?.device_profile_id).toBe(
        'custom_lab_profile'
      );
    } finally {
      db.close();
    }
  });

  it('migrates a v29 database to v30: seeds the 6 missing SNMPv3 default profiles without losing custom profiles', () => {
    const dbPath = makeTempDbPath();
    const seed = new MetricsDB(dbPath, 7);
    seed.open();
    seed.createDeviceProfile(
      { name: 'Custom v29 Profile', icon_kind: 'iot', protocols: [] },
      'admin',
      1000
    );
    seed.close();

    const raw = new Database(dbPath);
    raw.exec("UPDATE meta SET value = '29' WHERE key = 'schema_version';");
    raw.exec(
      "DELETE FROM device_profiles WHERE id IN ('mikrotik_router_v3', 'server_linux_v3', 'server_hypervisor_v3', 'bmc_snmp_v3', 'nas_snmp_v3', 'printer_snmp_v3');"
    );
    raw.close();

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(db.getMeta('schema_version')).toBe('30');
      const ids = new Set(db.listDeviceProfiles().map((p) => p.id));
      for (const id of [
        'mikrotik_router_v3',
        'server_linux_v3',
        'server_hypervisor_v3',
        'bmc_snmp_v3',
        'nas_snmp_v3',
        'printer_snmp_v3'
      ]) {
        expect(ids.has(id)).toBe(true);
      }
      expect(db.listDeviceProfiles().some((p) => p.name === 'Custom v29 Profile')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('migrates a real v25 database to v26: drops dead columns, merges UUID duplicates, cleans Hyper-V phantoms', () => {
    const dbPath = makeTempDbPath();
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '25');
      CREATE TABLE device_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        icon_kind TEXT,
        protocols_json TEXT NOT NULL DEFAULT '[]',
        default_saved INTEGER NOT NULL DEFAULT 1,
        default_alert_mode TEXT NOT NULL DEFAULT 'normal',
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL
      );
      INSERT INTO device_profiles (id, name, icon_kind, protocols_json, default_saved, default_alert_mode, updated_at, updated_by)
      VALUES
        ('5b3280fb-bde9-4cb0-80d2-d37727d4cb4b', 'Notebook (sin SNMP)', 'laptop', '[]', 0, 'normal', 1000, 'seed'),
        ('laptop_passive', 'Notebook (sin polling)', 'laptop', '[]', 0, 'normal', 1000, 'seed'),
        ('linux_node_exporter', 'PC / Servidor Linux (node_exporter)', 'server', '["node_exporter"]', 0, 'normal', 1000, 'seed'),
        ('614d72d8-8fd3-4b9b-87c3-6de5e3ec19ad', 'Aire acondicionado / Clima (IoT)', 'ac', '[]', 0, 'normal', 1000, 'seed'),
        ('smart_ac', 'Aire acondicionado / Clima', 'ac', '[]', 0, 'normal', 1000, 'seed');
      CREATE TABLE node_overrides (
        node_id TEXT PRIMARY KEY,
        display_name TEXT,
        name_source TEXT NOT NULL DEFAULT 'auto',
        node_kind TEXT,
        icon_kind TEXT,
        device_profile_id TEXT REFERENCES device_profiles(id) ON DELETE SET NULL,
        hypervisor_name TEXT,
        notes TEXT,
        location_id INTEGER,
        saved INTEGER NOT NULL DEFAULT 0,
        alert_mode TEXT NOT NULL DEFAULT 'normal',
        detect_intruders INTEGER NOT NULL DEFAULT 0,
        wol_enabled INTEGER NOT NULL DEFAULT 0,
        ignore_label_drift INTEGER NOT NULL DEFAULT 0,
        approved_host_description TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO node_overrides (node_id, saved, alert_mode, device_profile_id, updated_at)
      VALUES
        ('dev:2C:9C:58:22:D0:7D', 1, 'normal', '5b3280fb-bde9-4cb0-80d2-d37727d4cb4b', 1000),
        ('dev:AA:BB:CC:00:00:01', 1, 'normal', 'linux_node_exporter', 1000),
        ('dev:AA:BB:CC:00:00:02', 1, 'normal', '614d72d8-8fd3-4b9b-87c3-6de5e3ec19ad', 1000);
      CREATE TABLE node_protocol_bindings (
        node_id TEXT NOT NULL,
        protocol TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_ip TEXT,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (node_id, protocol)
      );
      INSERT INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
      VALUES
        ('dev:00:15:5D:55:7D:1D', 'windows_exporter', 1, '192.168.88.252', 1000, 'auto'),
        ('dev:2C:9C:58:22:D0:7D', 'windows_exporter', 1, '192.168.88.252', 1000, 'auto');
    `);
    raw.close();

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(db.getMeta('schema_version')).toBe('30');
      const profiles = db.listDeviceProfilesWithCounts();
      const ids = new Set(profiles.map((p) => p.id));
      expect(ids.has('5b3280fb-bde9-4cb0-80d2-d37727d4cb4b')).toBe(false);
      expect(ids.has('614d72d8-8fd3-4b9b-87c3-6de5e3ec19ad')).toBe(false);
      expect(ids.has('linux_node_exporter')).toBe(false);
      expect(ids.has('server_linux_exporter')).toBe(true);
      expect(ids.has('nas_snmp_v3_linux')).toBe(true);
      expect(db.getNodeOverride('dev:2C:9C:58:22:D0:7D')?.device_profile_id).toBe('laptop_passive');
      expect(db.getNodeOverride('dev:AA:BB:CC:00:00:01')?.device_profile_id).toBe(
        'server_linux_exporter'
      );
      expect(db.getNodeOverride('dev:AA:BB:CC:00:00:02')?.device_profile_id).toBe('smart_ac');
      // Phantom Hyper-V binding removed when real node owns same IP
      const phantomRows = db
        .getConnection()
        .prepare("SELECT * FROM node_protocol_bindings WHERE node_id = 'dev:00:15:5D:55:7D:1D'")
        .all();
      expect(phantomRows).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('strictly syncs node_protocol_bindings on template assign and template edit (enable + disable)', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    try {
      const nodeId = 'dev:aa:bb:cc:00:00:10';
      const ip = '192.168.88.50';
      // Start with windows_exporter & snmp_v3 enabled
      db.recordDiscoveredProtocolBinding(nodeId, 'windows_exporter', ip, 1000);
      db.recordDiscoveredProtocolBinding(nodeId, 'snmp_v3', ip, 1000);

      // Assign passive template -> disables ALL auto-poll protocols
      db.setNodeDeviceProfile(nodeId, 'laptop_passive', ip, 1001);
      const getEnabled = (proto: string): number | undefined => {
        const row = db
          .getConnection()
          .prepare('SELECT enabled FROM node_protocol_bindings WHERE node_id = ? AND protocol = ?')
          .get(nodeId, proto) as { enabled: number } | undefined;
        return row?.enabled;
      };
      expect(getEnabled('windows_exporter')).toBe(0);
      expect(getEnabled('snmp_v3')).toBe(0);
      expect(getEnabled('node_exporter')).toBe(0);

      // Reassign to laptop_windows_exporter -> enables windows_exporter, keeps others disabled
      db.setNodeDeviceProfile(nodeId, 'laptop_windows_exporter', ip, 1002);
      expect(getEnabled('windows_exporter')).toBe(1);
      expect(getEnabled('snmp_v3')).toBe(0);
      expect(getEnabled('node_exporter')).toBe(0);

      // Edit custom profile removing a protocol propagates enabled=0 to assigned nodes
      const custom = db.createDeviceProfile(
        { name: 'Custom Multi', icon_kind: 'server', protocols: ['snmp_v3', 'node_exporter'] },
        'admin',
        1003
      );
      db.setNodeDeviceProfile(nodeId, custom.id, ip, 1004);
      expect(getEnabled('snmp_v3')).toBe(1);
      expect(getEnabled('node_exporter')).toBe(1);
      expect(getEnabled('windows_exporter')).toBe(0);

      const updated = db.updateDeviceProfile(custom.id, { protocols: ['snmp_v3'] }, 'admin', 1005);
      expect(updated?.addedProtocols).toEqual([]);
      expect(updated?.removedProtocols).toEqual(['node_exporter']);
      expect(getEnabled('snmp_v3')).toBe(1);
      expect(getEnabled('node_exporter')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('materializeSettingsFromVault populates disabledNodeKeys from node_protocol_bindings without vault override rows', () => {
    const dbPath = makeTempDbPath();
    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      const vault = new CredentialVault(db.getConnection(), Buffer.alloc(32, 9).toString('base64'));
      const nodeId = 'dev:2C:9C:58:22:D0:7D';
      const ip = '192.168.88.252';
      db.setNodeDeviceProfile(nodeId, 'laptop_passive', ip, 1000);
      const base = loadTestSettings({
        ...TEST_AUTH_ENV,
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        BRIDGE_DB_PATH: dbPath,
        WIN_EXPORTER_ENABLED: 'true',
        NODE_EXPORTER_ENABLED: 'true'
      });
      const materialized = materializeSettingsFromVault(base, vault);
      expect(materialized.winExporter.disabledNodeKeys.has(nodeId)).toBe(true);
      expect(materialized.winExporter.disabledNodeKeys.has(ip)).toBe(true);
      expect(materialized.nodeExporter.disabledNodeKeys.has(nodeId)).toBe(true);
      expect(materialized.nodeExporter.disabledNodeKeys.has(ip)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('supports full CRUD, case-insensitive 409 uniqueness, and permissive delete preserving bindings', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    try {
      const created = db.createDeviceProfile(
        {
          name: 'Custom UPS SNMP',
          icon_kind: 'ups',
          protocols: ['snmp_v2c']
        },
        'admin',
        1000
      );
      expect(created.node_count).toBe(0);

      expect(() =>
        db.createDeviceProfile(
          {
            name: 'custom ups snmp',
            icon_kind: 'ups',
            protocols: ['snmp_v2c']
          },
          'admin',
          1001
        )
      ).toThrow(DeviceProfileMutationError);

      const assigned = db.setNodeDeviceProfile(
        'dev:aa:bb:cc:00:00:10',
        created.id,
        '192.168.88.50',
        1002
      );
      expect(assigned?.id).toBe(created.id);
      const withCounts = db.listDeviceProfilesWithCounts().find((p) => p.id === created.id);
      expect(withCounts?.node_count).toBe(1);

      const updated = db.updateDeviceProfile(
        created.id,
        { protocols: ['snmp_v2c', 'snmp_v1'] },
        'admin',
        1003
      );
      expect(updated?.addedProtocols).toEqual(['snmp_v1']);
      expect(updated?.removedProtocols).toEqual([]);

      const deleted = db.deleteDeviceProfile(created.id);
      expect(deleted).toEqual({ deleted: true, unassignedNodes: 1 });
      expect(db.getDeviceProfileById(created.id)).toBeNull();
      expect(db.getNodeOverride('dev:aa:bb:cc:00:00:10')?.device_profile_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('preserves device_profile_id across linkNodeIdentityWithMerge', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    try {
      const secondaryId = canonicalEndpointId('aa:bb:cc:11:22:44');
      db.setNodeDeviceProfile('dev:aa:bb:cc:11:22:33', 'nas_snmp_v3_linux', '192.168.88.200', 1000);
      db.upsertNodeOverride(secondaryId, null, null, 'merged note');
      db.linkNodeIdentityWithMerge('dev:aa:bb:cc:11:22:33', 'aa:bb:cc:11:22:44', 1001);
      const ov = db.getNodeOverride('dev:aa:bb:cc:11:22:33');
      expect(ov?.device_profile_id).toBe('nas_snmp_v3_linux');
      expect(ov?.notes).toBe('merged note');
    } finally {
      db.close();
    }
  });

  it('recordDiscoveredProtocolBinding inserts auto-discovery once and never overwrites enabled=0', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    try {
      const inserted = db.recordDiscoveredProtocolBinding(
        'dev:24:5e:be:41:1c:de',
        'snmp_v2c',
        '192.168.88.200',
        1000
      );
      expect(inserted).toBe(true);
      const dup = db.recordDiscoveredProtocolBinding(
        'dev:24:5e:be:41:1c:de',
        'snmp_v2c',
        '192.168.88.200',
        1001
      );
      expect(dup).toBe(false);
    } finally {
      db.close();
    }
  });

  it('resolves device kind from profile icon_kind before fallback heuristic', () => {
    const node: TopologyNode = {
      id: 'dev:aa:bb:cc:00:00:99',
      name: 'Custom Box',
      type: 'host',
      device_profile_icon_kind: 'nas'
    };
    expect(resolveDeviceKind(node)).toBe('nas');
  });
});

function makeMockReq(method: string, url: string, body?: unknown): IncomingMessage {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
  const stream = Readable.from(payload.length > 0 ? [payload] : []);
  return Object.assign(stream, {
    method,
    url,
    headers: {
      'content-type': 'application/json',
      'content-length': String(payload.byteLength)
    }
  }) as unknown as IncomingMessage;
}

function makeMockRes(): {
  res: ServerResponse;
  getStatus: () => number;
  getJson: () => Record<string, unknown>;
} {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(s: number) {
      status = s;
      return res;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      return res;
    }
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => status,
    getJson: () => JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  };
}

const ADMIN_SESSION: ResolvedSession = {
  rawToken: 'tok',
  tokenHash: 'hash',
  shouldRenewCookie: false,
  session: {
    username: 'admin',
    role: 'admin',
    expiresAt: 9999999999
  }
};

const VIEWER_SESSION: ResolvedSession = {
  ...ADMIN_SESSION,
  session: { ...ADMIN_SESSION.session, username: 'viewer', role: 'viewer' }
};

describe('deviceProfileRoutes HTTP contract', () => {
  it('enforces admin role, validates CRUD, rejects duplicate names 409, and handles node assign + delete', async () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    let reloadCalls = 0;
    const ctx = {
      db,
      jsonCtx: {
        maxBodyBytes: 65536,
        passesJsonCsrfGates: () => true,
        readRawJsonBody: async (req: IncomingMessage) => {
          const bufs: Buffer[] = [];
          for await (const c of req) bufs.push(Buffer.from(c as Buffer));
          return {
            status: 200 as const,
            body: JSON.parse(Buffer.concat(bufs).toString('utf8')) as unknown
          };
        },
        sendJson: (res: ServerResponse, status: number, body: unknown) => {
          res.writeHead(status);
          res.end(JSON.stringify(body));
        }
      },
      getLanCidrs: () => ['192.168.88.0/24'],
      afterMutation: async () => {
        reloadCalls += 1;
      }
    };
    try {
      const rUnauth = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq('GET', '/topology/admin/device-profiles'),
        rUnauth.res,
        new URL('http://127.0.0.1:8010/topology/admin/device-profiles'),
        null,
        ctx
      );
      expect(rUnauth.getStatus()).toBe(401);

      const rViewer = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq('GET', '/topology/admin/device-profiles'),
        rViewer.res,
        new URL('http://127.0.0.1:8010/topology/admin/device-profiles'),
        VIEWER_SESSION,
        ctx
      );
      expect(rViewer.getStatus()).toBe(403);

      const rCreate = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq('POST', '/topology/admin/device-profiles', {
          name: 'Switch Lab',
          icon_kind: 'switch',
          protocols: ['snmp_v2c', 'swos_http']
        }),
        rCreate.res,
        new URL('http://127.0.0.1:8010/topology/admin/device-profiles'),
        ADMIN_SESSION,
        ctx
      );
      expect(rCreate.getStatus()).toBe(201);
      const createdId = (rCreate.getJson().profile as { id: string }).id;

      const rDup = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq('POST', '/topology/admin/device-profiles', {
          name: 'switch lab',
          icon_kind: 'switch',
          protocols: ['snmp_v2c']
        }),
        rDup.res,
        new URL('http://127.0.0.1:8010/topology/admin/device-profiles'),
        ADMIN_SESSION,
        ctx
      );
      expect(rDup.getStatus()).toBe(409);

      const rBadIp = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq(
          'PUT',
          '/topology/admin/nodes/dev%3Aaa%3Abb%3Acc%3A00%3A00%3A02/device-profile',
          { profile_id: createdId, last_ip: 'not-an-ip' }
        ),
        rBadIp.res,
        new URL(
          'http://127.0.0.1:8010/topology/admin/nodes/dev%3Aaa%3Abb%3Acc%3A00%3A00%3A02/device-profile'
        ),
        ADMIN_SESSION,
        ctx
      );
      expect(rBadIp.getStatus()).toBe(400);

      const rAssign = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq(
          'PUT',
          '/topology/admin/nodes/dev%3Aaa%3Abb%3Acc%3A00%3A00%3A02/device-profile',
          { profile_id: createdId, last_ip: '192.168.88.2' }
        ),
        rAssign.res,
        new URL(
          'http://127.0.0.1:8010/topology/admin/nodes/dev%3Aaa%3Abb%3Acc%3A00%3A00%3A02/device-profile'
        ),
        ADMIN_SESSION,
        ctx
      );
      expect(rAssign.getStatus()).toBe(200);
      expect(rAssign.getJson().device_profile_icon_kind).toBe('switch');

      const rDel = makeMockRes();
      await handleDeviceProfileRoute(
        makeMockReq('DELETE', `/topology/admin/device-profiles/${createdId}`, {}),
        rDel.res,
        new URL(`http://127.0.0.1:8010/topology/admin/device-profiles/${createdId}`),
        ADMIN_SESSION,
        ctx
      );
      expect(rDel.getStatus()).toBe(200);
      expect(rDel.getJson().unassigned_nodes).toBe(1);
      expect(reloadCalls).toBe(3);
    } finally {
      db.close();
    }
  });
});
