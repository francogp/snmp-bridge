import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import {
  CredentialVault,
  parseMasterKey,
  VaultConflictError
} from '../src/server/credentialVault.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { materializeSettingsFromVault } from '../src/server/vaultRuntime.ts';
import { VAULT_AUDIT_MAX_ROWS, type NodeDeviceProtocol } from '../src/shared/vault.ts';

function genKey(): string {
  return randomBytes(32).toString('base64');
}

describe('CredentialVault & SCHEMA_VERSION 23 (protocol-based hierarchy)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeDb(): { db: MetricsDB; dbPath: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'sb-vault-test-'));
    dirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = new MetricsDB(dbPath, 7);
    db.open();
    return { db, dbPath, dir };
  }

  it('rejects missing, non-canonical, wrong-length, and all-zero master keys', () => {
    expect(() => parseMasterKey('', 'VAULT_MASTER_KEY')).toThrow(/required/i);
    expect(() => parseMasterKey('not-valid-base64!', 'VAULT_MASTER_KEY')).toThrow(/canonical/i);
    expect(() => parseMasterKey(randomBytes(16).toString('base64'), 'VAULT_MASTER_KEY')).toThrow(
      /canonical|32 bytes/i
    );
    expect(() =>
      parseMasterKey(Buffer.alloc(32, 0).toString('base64'), 'VAULT_MASTER_KEY')
    ).toThrow(/all zeros/i);
    expect(parseMasterKey(genKey(), 'VAULT_MASTER_KEY')).toHaveLength(32);
  });

  it('encrypts with UUID-bound AAD, never leaks secrets in summaries, and detects tampering', () => {
    const { db } = makeDb();
    try {
      const vault = new CredentialVault(db.getConnection(), genKey());
      vault.rewrapAllIfNeeded();

      const created = vault.createProfile({
        protocol: 'snmp_v3',
        binding_level: 'template',
        node_id: null,
        last_ip: null,
        enabled: true,
        meta: { host: '192.168.88.1', auth_proto: 'SHA', priv_proto: 'AES' },
        secrets: { user: 'mon_v3', auth_pass: 'SuperSecretAuth!', priv_pass: 'SuperSecretPriv!' },
        actor: 'francogp'
      });

      const summaries = vault.listProfiles();
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.has_secret).toBe(true);
      expect(JSON.stringify(summaries)).not.toContain('SuperSecretAuth!');
      expect(JSON.stringify(summaries)).not.toContain('SuperSecretPriv!');

      const dec = vault.getProfileById(created.id);
      expect(dec?.secrets.auth_pass).toBe('SuperSecretAuth!');

      // Duplicate template must throw VaultConflictError (partial unique index)
      expect(() =>
        vault.createProfile({
          protocol: 'snmp_v3',
          binding_level: 'template',
          node_id: null,
          last_ip: null,
          enabled: true,
          meta: {},
          secrets: { user: 'dup', auth_pass: 'DupAuth!1234', priv_pass: 'DupPriv!1234' },
          actor: 'francogp'
        })
      ).toThrow(VaultConflictError);

      // Transplant ciphertext into another UUID row -> AAD mismatch must throw
      const row = db
        .getConnection()
        .prepare('SELECT * FROM credential_vault WHERE id = ?')
        .get(created.id) as Record<string, unknown>;
      const fakeId = '00000000-0000-4000-8000-000000000001';
      db.getConnection()
        .prepare(
          `INSERT INTO credential_vault (
             id, protocol, binding_level, node_id, last_ip, enabled, meta_json,
             wrapped_dek, dek_iv, dek_tag, secret_ct, secret_iv, secret_tag,
             key_version, updated_at, updated_by
           ) VALUES (?, 'snmp_v2c', 'template', NULL, NULL, 1, '{}', ?, ?, ?, ?, ?, ?, ?, ?, 'attacker')`
        )
        .run(
          fakeId,
          row.wrapped_dek as Uint8Array,
          row.dek_iv as Uint8Array,
          row.dek_tag as Uint8Array,
          row.secret_ct as Uint8Array,
          row.secret_iv as Uint8Array,
          row.secret_tag as Uint8Array,
          row.key_version as number,
          row.updated_at as number
        );
      expect(() => vault.getProfileById(fakeId)).toThrow(/unable to authenticate/i);
      vault.dispose();
    } finally {
      db.close();
    }
  });

  // 10-row parameterized TDD matrix covering inheritance, overrides, multi-protocol, and fallback
  it.each<{
    readonly caseId: string;
    readonly protocol: NodeDeviceProtocol;
    readonly hasTemplate: boolean;
    readonly templateEnabled: boolean;
    readonly bindingEnabled: boolean | null;
    readonly nodeOverrideBy: 'none' | 'node_id' | 'last_ip';
    readonly overrideEnabled: boolean;
    readonly expectedSource: 'node' | 'template' | 'none';
    readonly expectedSecret: string | null;
  }>([
    {
      caseId: 'R1: template only, no binding -> inherits template',
      protocol: 'snmp_v3',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: null,
      nodeOverrideBy: 'none',
      overrideEnabled: true,
      expectedSource: 'template',
      expectedSecret: 'tpl-secret'
    },
    {
      caseId: 'R2: template enabled, node binding enabled -> inherits template',
      protocol: 'snmp_v2c',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: true,
      nodeOverrideBy: 'none',
      overrideEnabled: true,
      expectedSource: 'template',
      expectedSecret: 'tpl-secret'
    },
    {
      caseId: 'R3: template enabled, node binding explicitly disabled -> none',
      protocol: 'snmp_v2c',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: false,
      nodeOverrideBy: 'none',
      overrideEnabled: true,
      expectedSource: 'none',
      expectedSecret: null
    },
    {
      caseId: 'R4: template disabled -> none',
      protocol: 'swos_http',
      hasTemplate: true,
      templateEnabled: false,
      bindingEnabled: true,
      nodeOverrideBy: 'none',
      overrideEnabled: true,
      expectedSource: 'none',
      expectedSecret: null
    },
    {
      caseId: 'R5: no template, no override -> none',
      protocol: 'nvr_isapi',
      hasTemplate: false,
      templateEnabled: false,
      bindingEnabled: true,
      nodeOverrideBy: 'none',
      overrideEnabled: true,
      expectedSource: 'none',
      expectedSecret: null
    },
    {
      caseId: 'R6: node_id override wins over template',
      protocol: 'snmp_v3',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: true,
      nodeOverrideBy: 'node_id',
      overrideEnabled: true,
      expectedSource: 'node',
      expectedSecret: 'node-secret'
    },
    {
      caseId: 'R7: last_ip override fallback wins over template when node_id differs',
      protocol: 'snmp_v2c',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: null,
      nodeOverrideBy: 'last_ip',
      overrideEnabled: true,
      expectedSource: 'node',
      expectedSecret: 'node-secret'
    },
    {
      caseId: 'R8: disabled node_id override blocks template fallback',
      protocol: 'router_rest',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: true,
      nodeOverrideBy: 'node_id',
      overrideEnabled: false,
      expectedSource: 'none',
      expectedSecret: null
    },
    {
      caseId: 'R9: no template, enabled node override resolves',
      protocol: 'tplink',
      hasTemplate: false,
      templateEnabled: false,
      bindingEnabled: true,
      nodeOverrideBy: 'node_id',
      overrideEnabled: true,
      expectedSource: 'node',
      expectedSecret: 'node-secret'
    },
    {
      caseId: 'R10: snmp_v1 override resolves without affecting snmp_v2c template',
      protocol: 'snmp_v1',
      hasTemplate: true,
      templateEnabled: true,
      bindingEnabled: true,
      nodeOverrideBy: 'node_id',
      overrideEnabled: true,
      expectedSource: 'node',
      expectedSecret: 'node-secret'
    }
  ])('matrix $caseId', (row) => {
    const { db } = makeDb();
    try {
      const vault = new CredentialVault(db.getConnection(), genKey());
      vault.rewrapAllIfNeeded();
      const secretKey =
        row.protocol === 'snmp_v2c' || row.protocol === 'snmp_v1'
          ? 'community'
          : row.protocol === 'tplink'
            ? 'password'
            : row.protocol === 'snmp_v3'
              ? 'auth_pass'
              : 'pass';
      if (row.hasTemplate) {
        vault.createProfile({
          protocol: row.protocol,
          binding_level: 'template',
          node_id: null,
          last_ip: null,
          enabled: row.templateEnabled,
          meta: {},
          secrets: { [secretKey]: 'tpl-secret' },
          actor: 'admin'
        });
      }
      if (row.bindingEnabled !== null) {
        vault.setNodeProtocolEnabled(
          'dev:AA:BB:CC:DD:EE:01',
          row.protocol,
          row.bindingEnabled,
          '192.168.88.50',
          'admin'
        );
      }
      if (row.nodeOverrideBy !== 'none') {
        const overrideNodeId =
          row.nodeOverrideBy === 'node_id' ? 'dev:AA:BB:CC:DD:EE:01' : 'ip:192.168.88.50';
        vault.createProfile({
          protocol: row.protocol,
          binding_level: 'node',
          node_id: overrideNodeId,
          last_ip: '192.168.88.50',
          enabled: row.overrideEnabled,
          meta: {},
          secrets: { [secretKey]: 'node-secret' },
          actor: 'admin'
        });
      }

      const resolved = vault.resolveProtocolCredential(
        row.protocol,
        'dev:AA:BB:CC:DD:EE:01',
        '192.168.88.50'
      );
      if (row.expectedSource === 'none') {
        expect(resolved).toBeNull();
      } else {
        expect(resolved?.source).toBe(row.expectedSource);
        expect(resolved?.profile.secrets[secretKey]).toBe(row.expectedSecret);
      }
      vault.dispose();
    } finally {
      db.close();
    }
  });

  it('supports key rotation via VAULT_MASTER_KEY_PREVIOUS and reports previous_key_removable', () => {
    const { db } = makeDb();
    try {
      const k1 = genKey();
      const k2 = genKey();
      const v1 = new CredentialVault(db.getConnection(), k1);
      v1.rewrapAllIfNeeded();
      v1.createProfile({
        protocol: 'telegram',
        binding_level: 'template',
        node_id: null,
        last_ip: null,
        enabled: true,
        meta: {},
        secrets: { bot_token: '123456:ABCDEF1234567890abcdef' },
        actor: 'admin'
      });
      v1.dispose();

      const wrong = new CredentialVault(db.getConnection(), k2);
      expect(() => wrong.rewrapAllIfNeeded()).toThrow(/does not match/i);
      wrong.dispose();

      const v2 = new CredentialVault(db.getConnection(), k2, k1);
      const res = v2.rewrapAllIfNeeded('admin', '127.0.0.1');
      expect(res).toEqual({ rotated: true, count: 1 });
      const status = v2.getStatus();
      expect(status.key_version).toBe(2);
      expect(status.previous_key_configured).toBe(true);
      expect(status.previous_key_removable).toBe(true);
      expect(v2.getTemplateProfile('telegram')?.secrets.bot_token).toBe(
        '123456:ABCDEF1234567890abcdef'
      );
      v2.dispose();
    } finally {
      db.close();
    }
  });

  it('hashes sensor tokens with SHA-256 and verifies in constant time', () => {
    const { db } = makeDb();
    try {
      const vault = new CredentialVault(db.getConnection(), genKey());
      vault.rewrapAllIfNeeded();
      const created = vault.createSensorToken('homelab-lan', 'francogp');
      expect(created.token_once.length).toBeGreaterThanOrEqual(32);
      expect(vault.hasActiveSensorTokens()).toBe(true);
      expect(vault.verifySensorTokenHash('homelab-lan', created.token_once)).toBe(true);
      expect(vault.verifySensorTokenHash('homelab-lan', 'wrong-token')).toBe(false);
      expect(vault.revokeSensorToken('homelab-lan')).toBe(true);
      expect(vault.hasActiveSensorTokens()).toBe(false);
      vault.dispose();
    } finally {
      db.close();
    }
  });

  it('migrates v21 to v23 preserving existing rows and supports backup + audit pruning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v23-mig-'));
    dirs.push(dir);
    const dbPath = join(dir, 'test.db');
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '21');
      INSERT INTO meta (key, value) VALUES ('site_name', 'Homelab');
    `);
    legacy.close();

    expect(SCHEMA_VERSION).toBe(30);
    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(db.getMeta('site_name')).toBe('Homelab');
      db.insertCredentialAuditLog({
        ts: 1_700_000_000,
        actor: 'admin',
        ip: '127.0.0.1',
        action: 'create',
        scope: 'snmp_v3',
        result: 'ok'
      });
      const audit = db.queryCredentialAuditLogs({ limit: 10 });
      expect(audit.total).toBe(1);
      expect(db.pruneCredentialAuditLogs(VAULT_AUDIT_MAX_ROWS)).toBe(0);

      const backupPath = join(dir, '.tmp', 'backup.db');
      db.createBackupSnapshot(backupPath);
      expect(statSync(backupPath).size).toBeGreaterThan(0);
      if (process.platform !== 'win32') {
        expect(statSync(join(dir, '.tmp')).mode & 0o777).toBe(0o700);
        expect(statSync(backupPath).mode & 0o777).toBe(0o600);
      } else {
        chmodSync(backupPath, 0o600);
      }
    } finally {
      db.close();
    }
  });

  it('covers node_id > last_ip precedence, delete revert to template, and telegram template', () => {
    const { db } = makeDb();
    try {
      const vault = new CredentialVault(db.getConnection(), genKey());
      vault.rewrapAllIfNeeded();

      vault.createProfile({
        protocol: 'snmp_v2c',
        binding_level: 'template',
        node_id: null,
        last_ip: null,
        enabled: true,
        meta: {},
        secrets: { community: 'tpl-comm' },
        actor: 'admin'
      });
      vault.createProfile({
        protocol: 'snmp_v2c',
        binding_level: 'node',
        node_id: 'ip:192.168.88.77',
        last_ip: '192.168.88.77',
        enabled: true,
        meta: {},
        secrets: { community: 'ip-comm' },
        actor: 'admin'
      });
      const byNode = vault.createProfile({
        protocol: 'snmp_v2c',
        binding_level: 'node',
        node_id: 'dev:AA:BB:CC:DD:EE:77',
        last_ip: '192.168.88.77',
        enabled: true,
        meta: {},
        secrets: { community: 'mac-comm' },
        actor: 'admin'
      });

      // node_id wins over last_ip when both exist
      expect(
        vault.resolveProtocolCredential('snmp_v2c', 'dev:AA:BB:CC:DD:EE:77', '192.168.88.77')
          ?.profile.secrets.community
      ).toBe('mac-comm');

      // Delete node_id override -> falls back to last_ip; delete last_ip -> reverts to template
      vault.deleteProfile(byNode.id);
      const afterMacDelete = vault.resolveProtocolCredential(
        'snmp_v2c',
        'dev:AA:BB:CC:DD:EE:77',
        '192.168.88.77'
      );
      expect(afterMacDelete?.source).toBe('node');
      expect(afterMacDelete?.profile.secrets.community).toBe('ip-comm');

      const ipOverride = vault
        .listProfiles({ level: 'node', protocol: 'snmp_v2c' })
        .find((p) => p.node_id === 'ip:192.168.88.77');
      if (ipOverride) vault.deleteProfile(ipOverride.id);
      const afterIpDelete = vault.resolveProtocolCredential(
        'snmp_v2c',
        'dev:AA:BB:CC:DD:EE:77',
        '192.168.88.77'
      );
      expect(afterIpDelete?.source).toBe('template');
      expect(afterIpDelete?.profile.secrets.community).toBe('tpl-comm');

      // Telegram template stores cleanly and is excluded from node bindings
      vault.createProfile({
        protocol: 'telegram',
        binding_level: 'template',
        node_id: null,
        last_ip: null,
        enabled: true,
        meta: { protect_content: true },
        secrets: { bot_token: '123456:ABCDEF1234567890abcdef' },
        actor: 'admin'
      });
      expect(vault.getTemplateProfile('telegram')?.secrets.bot_token).toBe(
        '123456:ABCDEF1234567890abcdef'
      );
      expect(
        vault.listNodeProtocolBindings('dev:AA:BB:CC:DD:EE:77').map((b) => b.protocol)
      ).not.toContain('telegram');

      vault.dispose();
    } finally {
      db.close();
    }
  });

  it('migrates a real legacy v22 credential_vault table (scope column) through Phase A and Phase B', async () => {
    const { createCipheriv, createHmac } = await import('node:crypto');
    const dir = mkdtempSync(join(tmpdir(), 'sb-v22-to-v23-'));
    dirs.push(dir);
    const dbPath = join(dir, 'legacy-v22.db');
    const masterKeyStr = genKey();
    const kek = parseMasterKey(masterKeyStr, 'VAULT_MASTER_KEY');
    const kekId = createHmac('sha256', kek).update('snmp-bridge-kek-id-v1').digest('hex');

    const encV22 = (scope: string, targetKey: string, payload: object) => {
      const dek = randomBytes(32);
      const dekIv = randomBytes(12);
      const dekCipher = createCipheriv('aes-256-gcm', kek, dekIv);
      dekCipher.setAAD(Buffer.from(`${scope}:${targetKey}:dek:v1`, 'utf8'));
      const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
      const dekTag = dekCipher.getAuthTag();
      const secIv = randomBytes(12);
      const secCipher = createCipheriv('aes-256-gcm', dek, secIv);
      secCipher.setAAD(Buffer.from(`${scope}:${targetKey}:secret`, 'utf8'));
      const secretCt = Buffer.concat([
        secCipher.update(JSON.stringify(payload), 'utf8'),
        secCipher.final()
      ]);
      const secretTag = secCipher.getAuthTag();
      return { wrappedDek, dekIv, dekTag, secretCt, secIv, secretTag };
    };

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '22');
      INSERT INTO meta (key, value) VALUES ('vault_kek_id', '${kekId}');
      CREATE TABLE credential_vault (
        scope TEXT NOT NULL,
        target_key TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        meta_json TEXT NOT NULL DEFAULT '{}',
        wrapped_dek BLOB NOT NULL,
        dek_iv BLOB NOT NULL,
        dek_tag BLOB NOT NULL,
        secret_ct BLOB NOT NULL,
        secret_iv BLOB NOT NULL,
        secret_tag BLOB NOT NULL,
        key_version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope, target_key)
      );
    `);
    const ins = legacy.prepare(
      `INSERT INTO credential_vault (
         scope, target_key, enabled, meta_json,
         wrapped_dek, dek_iv, dek_tag, secret_ct, secret_iv, secret_tag
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    );
    const sw = encV22('switch_snmp', '', { community: 'sw_comm' });
    ins.run(
      'switch_snmp',
      '',
      '{"host":"192.168.88.2","name":"OldSwitch"}',
      sw.wrappedDek,
      sw.dekIv,
      sw.dekTag,
      sw.secretCt,
      sw.secIv,
      sw.secretTag
    );
    const pr = encV22('printer_snmp', '', { community: 'prt_comm' });
    ins.run(
      'printer_snmp',
      '',
      '{"hosts":["192.168.88.40"]}',
      pr.wrappedDek,
      pr.dekIv,
      pr.dekTag,
      pr.secretCt,
      pr.secIv,
      pr.secretTag
    );
    const dh = encV22('sensor_dhcp_allowlist', '', {});
    ins.run(
      'sensor_dhcp_allowlist',
      '',
      '{"allowed_dhcp_servers":["192.168.88.0/24=192.168.88.1"]}',
      dh.wrappedDek,
      dh.dekIv,
      dh.dekTag,
      dh.secretCt,
      dh.secIv,
      dh.secretTag
    );
    legacy.close();

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(db.getMeta('schema_version')).toBe('30');
      expect(db.getSensorDhcpAllowlist()).toEqual(['192.168.88.0/24=192.168.88.1']);
      const vault = new CredentialVault(db.getConnection(), masterKeyStr);
      const migrated = vault.migrateLegacyV22IfNeeded();
      expect(migrated).toBeGreaterThanOrEqual(2);
      // Staging table dropped
      const staging = db
        .getConnection()
        .prepare(
          `SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential_vault_v22_legacy'`
        )
        .get();
      expect(staging).toBeUndefined();
      // meta.name stripped and printer community collision preserved as per-host override
      const tpl = vault.getTemplateProfile('snmp_v2c');
      expect(tpl?.secrets.community).toBe('sw_comm');
      expect(JSON.stringify(tpl?.meta)).not.toContain('OldSwitch');
      const prtOv = vault.getNodeOverrideProfile('snmp_v2c', 'ip:192.168.88.40');
      expect(prtOv?.secrets.community).toBe('prt_comm');
      vault.dispose();
    } finally {
      db.close();
    }
  });

  it('merges enabled node_protocol_bindings + overrides for multi-NVR and excludes enabled=0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-multinvr-'));
    dirs.push(dir);
    const db = new MetricsDB(join(dir, 'm.db'), 7);
    db.open();
    const key = genKey();
    const vault = new CredentialVault(db.getConnection(), key);
    try {
      // Global nvr_isapi template (pure — no host/IP)
      vault.createProfile({
        protocol: 'nvr_isapi',
        binding_level: 'template',
        node_id: null,
        last_ip: null,
        enabled: true,
        meta: { verify_tls: false, timeout_sec: 8 },
        secrets: { user: 'tpl-user', pass: 'tpl-pass' },
        actor: 'admin'
      });
      // Node 1: enabled binding only (inherits template creds)
      vault.setNodeProtocolEnabled('ip:192.168.88.34', 'nvr_isapi', true, '192.168.88.34', 'admin');
      // Node 2: enabled binding + per-node credential override
      vault.setNodeProtocolEnabled('ip:192.168.88.35', 'nvr_isapi', true, '192.168.88.35', 'admin');
      vault.createProfile({
        protocol: 'nvr_isapi',
        binding_level: 'node',
        node_id: 'ip:192.168.88.35',
        last_ip: '192.168.88.35',
        enabled: true,
        meta: { verify_tls: true, timeout_sec: 12 },
        secrets: { user: 'ov-user', pass: 'ov-pass' },
        actor: 'admin'
      });
      // Node 3: explicitly disabled binding -> must NOT appear in nvrTargets
      vault.setNodeProtocolEnabled(
        'ip:192.168.88.36',
        'nvr_isapi',
        false,
        '192.168.88.36',
        'admin'
      );

      const base = loadSettings({
        AUTH_ADMIN_USER: 'testadmin',
        AUTH_ADMIN_PASS: 'StrongAdminPass!99',
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        VAULT_MASTER_KEY: key
      });
      const materialized = materializeSettingsFromVault(base, vault, []);
      expect(materialized.nvrEnabled).toBe(true);
      expect(materialized.nvrTargets).toHaveLength(2);
      expect(materialized.nvrTargets[0]).toMatchObject({
        host: 'https://192.168.88.34',
        hostKey: '192.168.88.34',
        user: 'tpl-user',
        pass: 'tpl-pass',
        verifyTls: false,
        timeoutSec: 8
      });
      expect(materialized.nvrTargets[1]).toMatchObject({
        host: 'https://192.168.88.35',
        hostKey: '192.168.88.35',
        user: 'ov-user',
        pass: 'ov-pass',
        verifyTls: true,
        timeoutSec: 12
      });
    } finally {
      vault.dispose();
      db.close();
    }
  });
});
