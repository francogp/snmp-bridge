/**
 * Envelope-encrypted protocol-based credential vault (SQLite schema v23).
 * Uses native Node.js `node:crypto` AES-256-GCM with per-record random DEKs,
 * unique 12-byte IVs, AAD bound to `id`, strict zeroization of ephemeral DEKs
 * and decrypted plaintext buffers, fail-loud KEK validation, two-phase
 * `v22 -> v23` AAD migration, and 2-level resolution (`node -> template`).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from 'node:crypto';
import type { Database } from 'node:sqlite';

import {
  isVaultBindingLevel,
  isVaultProtocol,
  isVaultSecretKey,
  NODE_DEVICE_PROTOCOLS,
  type NodeDeviceProtocol,
  type NodeProtocolBinding,
  type SensorTokenSummary,
  type VaultBindingLevel,
  type VaultJsonMap,
  type VaultMutableStringMap,
  type VaultProfileSummary,
  type VaultProtocol,
  type VaultStatusSummary,
  type VaultStringMap
} from '../shared/vault.ts';
import { nowUnixSec } from './httpJson.ts';
import { hashSensorToken } from './sensorConfig.ts';
import { runInImmediateTx } from './usersDb.ts';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const CANONICAL_BASE64_32_RE = /^[A-Za-z0-9+/]{43}=$/;
const META_KEY_VERSION = 'vault_key_version';
const META_KEK_ID = 'vault_kek_id';
const SENSOR_TOKEN_BYTES = 32;

export class VaultConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'VaultConflictError';
  }
}

export function parseMasterKey(rawBase64: string, envName: string): Buffer {
  const trimmed = rawBase64.trim();
  if (!trimmed) {
    throw new Error(`${envName} is required (32-byte base64 key, e.g. openssl rand -base64 32)`);
  }
  if (!CANONICAL_BASE64_32_RE.test(trimmed)) {
    throw new Error(`${envName} must be canonical base64 encoding of exactly 32 bytes`);
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new Error(`${envName} must decode to exactly 32 bytes`);
  }
  if (buf.every((byte) => byte === 0)) {
    throw new Error(`${envName} must not be all zeros`);
  }
  return buf;
}

function computeKekId(kek: Buffer): string {
  return createHmac('sha256', kek).update('snmp-bridge-kek-id-v1').digest('hex');
}

interface CipherBlob {
  readonly ct: Buffer;
  readonly iv: Buffer;
  readonly tag: Buffer;
}

function aesGcmEncrypt(plaintext: Buffer, key: Buffer, aad: Buffer): CipherBlob {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ct, iv, tag };
}

function aesGcmDecrypt(blob: CipherBlob, key: Buffer, aad: Buffer): Buffer {
  const decipher = createDecipheriv(ALGORITHM, key, blob.iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(blob.tag);
  decipher.setAAD(aad);
  return Buffer.concat([decipher.update(blob.ct), decipher.final()]);
}

function buildDekAadV23(id: string, keyVersion: number): Buffer {
  return Buffer.from(`${id}:dek:v${String(keyVersion)}`, 'utf8');
}

function buildSecretAadV23(id: string): Buffer {
  return Buffer.from(`${id}:secret`, 'utf8');
}

function buildLegacyDekAadV22(scope: string, targetKey: string, keyVersion: number): Buffer {
  return Buffer.from(`${scope}:${targetKey}:dek:v${String(keyVersion)}`, 'utf8');
}

function buildLegacySecretAadV22(scope: string, targetKey: string): Buffer {
  return Buffer.from(`${scope}:${targetKey}:secret`, 'utf8');
}

function parseJsonObjectOrThrow(raw: string, label: string): VaultJsonMap {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Corrupt JSON object in ${label}`);
  }
  return parsed;
}

interface VaultRowV23 {
  id: string;
  protocol: VaultProtocol;
  binding_level: VaultBindingLevel;
  node_id: string | null;
  last_ip: string | null;
  enabled: number;
  meta_json: string;
  wrapped_dek: Uint8Array;
  dek_iv: Uint8Array;
  dek_tag: Uint8Array;
  secret_ct: Uint8Array;
  secret_iv: Uint8Array;
  secret_tag: Uint8Array;
  key_version: number;
  updated_at: number;
  updated_by: string;
}

interface LegacyVaultRowV22 {
  scope: string;
  target_key: string;
  enabled: number;
  meta_json: string;
  wrapped_dek: Uint8Array;
  dek_iv: Uint8Array;
  dek_tag: Uint8Array;
  secret_ct: Uint8Array;
  secret_iv: Uint8Array;
  secret_tag: Uint8Array;
  key_version: number;
  updated_at: number;
  updated_by: string;
}

export interface DecryptedVaultProfile {
  readonly id: string;
  readonly protocol: VaultProtocol;
  readonly binding_level: VaultBindingLevel;
  readonly node_id: string | null;
  readonly last_ip: string | null;
  readonly enabled: boolean;
  readonly meta: VaultJsonMap;
  readonly secrets: VaultStringMap;
  readonly key_version: number;
  readonly updated_at: number;
  readonly updated_by: string;
}

export interface UpsertVaultProfileInput {
  readonly id?: string;
  readonly protocol: VaultProtocol;
  readonly binding_level: VaultBindingLevel;
  readonly node_id: string | null;
  readonly last_ip: string | null;
  readonly enabled: boolean;
  readonly meta: VaultJsonMap;
  readonly secrets: VaultStringMap;
  readonly actor: string;
}

export interface ResolvedProtocolCredential {
  readonly source: 'node' | 'template';
  readonly profile: DecryptedVaultProfile;
}

function isVaultRowV23(val: unknown): val is VaultRowV23 {
  if (!val || typeof val !== 'object') return false;
  return (
    'id' in val &&
    typeof val.id === 'string' &&
    'protocol' in val &&
    isVaultProtocol(val.protocol) &&
    'binding_level' in val &&
    isVaultBindingLevel(val.binding_level) &&
    'wrapped_dek' in val &&
    'secret_ct' in val
  );
}

function isLegacyRowV22(val: unknown): val is LegacyVaultRowV22 {
  if (!val || typeof val !== 'object') return false;
  return (
    'scope' in val &&
    typeof val.scope === 'string' &&
    'target_key' in val &&
    typeof val.target_key === 'string' &&
    'wrapped_dek' in val &&
    'secret_ct' in val
  );
}

function stripLegacyName(meta: VaultJsonMap): VaultJsonMap {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'name') continue;
    out[k] = v;
  }
  return out;
}

export class CredentialVault {
  private readonly conn: Database;
  private readonly currentKek: Buffer;
  private readonly previousKek: Buffer | null;
  private readonly currentKekId: string;
  private readonly previousKekId: string | null;
  private activeKeyVersion = 1;

  public constructor(conn: Database, currentKekBase64: string, previousKekBase64?: string | null) {
    this.conn = conn;
    this.currentKek = parseMasterKey(currentKekBase64, 'VAULT_MASTER_KEY');
    this.currentKekId = computeKekId(this.currentKek);
    if (previousKekBase64 && previousKekBase64.trim().length > 0) {
      this.previousKek = parseMasterKey(previousKekBase64, 'VAULT_MASTER_KEY_PREVIOUS');
      this.previousKekId = computeKekId(this.previousKek);
    } else {
      this.previousKek = null;
      this.previousKekId = null;
    }
  }

  public dispose(): void {
    this.currentKek.fill(0);
    this.previousKek?.fill(0);
  }

  /**
   * Phase B of `v22 -> v23` migration: decrypts staged rows in
   * `credential_vault_v22_legacy` using v22 AAD, re-encrypts with v23 AAD
   * bound to UUID `id`, preserves colliding `printer_snmp` communities as
   * per-host `snmp_v2c` node overrides, and drops the staging table atomically.
   */
  public migrateLegacyV22IfNeeded(actor = 'system-migration'): number {
    const exists = this.conn
      .prepare(
        `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'credential_vault_v22_legacy'`
      )
      .get();
    if (!exists) return 0;

    const metaKekRow = this.conn
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(META_KEK_ID) as { value: string } | undefined;
    let kek: Buffer;
    if (!metaKekRow?.value || metaKekRow.value === this.currentKekId) {
      kek = this.currentKek;
    } else if (this.previousKek && metaKekRow.value === this.previousKekId) {
      kek = this.previousKek;
    } else {
      throw new Error(
        `v22->v23 migration aborted: VAULT_MASTER_KEY (and PREVIOUS) do not match vault_kek_id "${metaKekRow.value}"`
      );
    }

    const rawRows = this.conn.prepare('SELECT * FROM credential_vault_v22_legacy').all();
    const legacyRows: LegacyVaultRowV22[] = [];
    for (const r of rawRows) {
      if (isLegacyRowV22(r)) legacyRows.push(r);
    }

    let migratedCount = 0;
    runInImmediateTx(this.conn, () => {
      const insertProfile = (
        protocol: VaultProtocol,
        bindingLevel: VaultBindingLevel,
        nodeId: string | null,
        lastIp: string | null,
        enabled: boolean,
        meta: VaultJsonMap,
        secrets: VaultStringMap,
        keyVer: number,
        updatedAt: number,
        updatedBy: string
      ): void => {
        const id = randomUUID();
        const enc = this.encryptPayload(id, JSON.stringify(secrets), this.currentKek, keyVer);
        this.conn
          .prepare(
            `INSERT INTO credential_vault (
               id, protocol, binding_level, node_id, last_ip, enabled, meta_json,
               wrapped_dek, dek_iv, dek_tag, secret_ct, secret_iv, secret_tag,
               key_version, updated_at, updated_by
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            protocol,
            bindingLevel,
            nodeId,
            lastIp,
            enabled ? 1 : 0,
            JSON.stringify(meta),
            enc.dek.ct,
            enc.dek.iv,
            enc.dek.tag,
            enc.secret.ct,
            enc.secret.iv,
            enc.secret.tag,
            keyVer,
            updatedAt,
            updatedBy
          );
        migratedCount += 1;
      };

      const upsertBinding = (
        nodeId: string,
        protocol: NodeDeviceProtocol,
        enabled: boolean,
        lastIp: string | null,
        updatedAt: number,
        updatedBy: string
      ): void => {
        this.conn
          .prepare(
            `INSERT INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(node_id, protocol) DO UPDATE SET
               enabled = excluded.enabled,
               last_ip = excluded.last_ip,
               updated_at = excluded.updated_at,
               updated_by = excluded.updated_by`
          )
          .run(nodeId, protocol, enabled ? 1 : 0, lastIp, updatedAt, updatedBy);
      };

      const decryptedByScope = legacyRows.map((row) => {
        const plain = this.decryptLegacyV22Row(row, kek);
        const parsedSecrets = parseJsonObjectOrThrow(
          plain,
          `legacy:${row.scope}:${row.target_key}`
        );
        const secrets: VaultMutableStringMap = {};
        for (const [k, v] of Object.entries(parsedSecrets)) {
          if (isVaultSecretKey(k) && typeof v === 'string') secrets[k] = v;
        }
        const meta = stripLegacyName(
          parseJsonObjectOrThrow(row.meta_json, `legacy-meta:${row.scope}:${row.target_key}`)
        );
        return { row, meta, secrets };
      });

      const switchRow = decryptedByScope.find((d) => d.row.scope === 'switch_snmp');
      const switchCommunity = switchRow?.secrets.community ?? '';
      let hasV2cTemplate = false;

      const stripTargets = (m: VaultJsonMap): VaultJsonMap => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(m)) {
          if (k === 'host' || k === 'hosts' || k === 'urls') continue;
          out[k] = v;
        }
        return out;
      };

      const migrateTemplateWithHost = (
        protocol: 'snmp_v3' | 'snmp_v2c',
        row: (typeof decryptedByScope)[number]['row'],
        meta: VaultJsonMap,
        secrets: VaultStringMap,
        enabled: boolean
      ): void => {
        insertProfile(
          protocol,
          'template',
          null,
          null,
          enabled,
          stripTargets(meta),
          secrets,
          row.key_version,
          row.updated_at,
          row.updated_by
        );
        const host = typeof meta.host === 'string' ? meta.host.trim() : '';
        if (host) {
          insertProfile(
            protocol,
            'node',
            `ip:${host}`,
            host,
            enabled,
            { host },
            {},
            row.key_version,
            row.updated_at,
            row.updated_by
          );
          upsertBinding(`ip:${host}`, protocol, enabled, host, row.updated_at, row.updated_by);
        }
      };

      const migratePrinterRow = (
        row: LegacyVaultRowV22,
        meta: VaultJsonMap,
        secrets: VaultStringMap,
        enabled: boolean
      ): void => {
        const comm = secrets.community ?? '';
        const hosts = Array.isArray(meta.hosts)
          ? meta.hosts.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
          : [];
        if (!hasV2cTemplate && comm) {
          hasV2cTemplate = true;
          insertProfile(
            'snmp_v2c',
            'template',
            null,
            null,
            enabled,
            {},
            secrets,
            row.key_version,
            row.updated_at,
            row.updated_by
          );
        } else if (comm && comm !== switchCommunity) {
          for (const ip of hosts) {
            insertProfile(
              'snmp_v2c',
              'node',
              `ip:${ip}`,
              ip,
              enabled,
              { host: ip },
              secrets,
              row.key_version,
              row.updated_at,
              row.updated_by
            );
          }
        }
        for (const ip of hosts) {
          upsertBinding(`ip:${ip}`, 'snmp_v2c', enabled, ip, row.updated_at, row.updated_by);
        }
      };

      const migrateMultiHost = (opts: {
        readonly row: LegacyVaultRowV22;
        readonly protocol: 'router_rest' | 'tplink' | 'nvr_isapi';
        readonly rawTargets: readonly unknown[];
        readonly metaKey: 'urls' | 'hosts' | 'host';
        readonly requireUrlScheme: boolean;
        readonly enabled: boolean;
      }): void => {
        const { row, protocol, rawTargets, metaKey, requireUrlScheme, enabled } = opts;
        for (const rawEntry of rawTargets) {
          if (typeof rawEntry !== 'string') continue;
          const trimmed = rawEntry.trim();
          if (!trimmed) continue;
          const host = (() => {
            if (!requireUrlScheme && !trimmed.includes('://')) return trimmed;
            try {
              return new URL(trimmed).hostname;
            } catch {
              return requireUrlScheme ? null : trimmed;
            }
          })();
          if (!host) continue;
          const nodeMeta: VaultJsonMap =
            metaKey === 'host' ? { host: trimmed } : { [metaKey]: [trimmed] };
          insertProfile(
            protocol,
            'node',
            `ip:${host}`,
            host,
            enabled,
            nodeMeta,
            {},
            row.key_version,
            row.updated_at,
            row.updated_by
          );
          upsertBinding(`ip:${host}`, protocol, enabled, host, row.updated_at, row.updated_by);
        }
      };

      const migrateSnmpOverrideRow = (
        row: LegacyVaultRowV22,
        meta: VaultJsonMap,
        secrets: VaultStringMap,
        enabled: boolean
      ): void => {
        const parsedVal: unknown = JSON.parse(row.meta_json || '{}');
        const rawVer =
          parsedVal && typeof parsedVal === 'object' && 'version' in parsedVal
            ? parsedVal.version
            : undefined;
        const ver = typeof rawVer === 'string' ? rawVer : '3';
        const protocol: VaultProtocol =
          ver === '1' ? 'snmp_v1' : ver === '2c' ? 'snmp_v2c' : 'snmp_v3';
        const ip = row.target_key.trim();
        if (!ip) return;
        const nodeId = `ip:${ip}`;
        insertProfile(
          protocol,
          'node',
          nodeId,
          ip,
          enabled,
          meta,
          secrets,
          row.key_version,
          row.updated_at,
          row.updated_by
        );
        upsertBinding(nodeId, protocol, enabled, ip, row.updated_at, row.updated_by);
      };

      const migrateRouterRestOverrideRow = (
        row: LegacyVaultRowV22,
        meta: VaultJsonMap,
        secrets: VaultStringMap,
        enabled: boolean
      ): void => {
        const key = row.target_key.trim();
        if (!key) return;
        let host = key;
        try {
          host = new URL(key).hostname;
        } catch {
          // raw IP fallback
        }
        const nodeId = `ip:${host}`;
        insertProfile(
          'router_rest',
          'node',
          nodeId,
          host,
          enabled,
          { ...meta, urls: [key] },
          secrets,
          row.key_version,
          row.updated_at,
          row.updated_by
        );
        upsertBinding(nodeId, 'router_rest', enabled, host, row.updated_at, row.updated_by);
      };

      for (const item of decryptedByScope) {
        const { row, meta, secrets } = item;
        const enabled = row.enabled === 1;
        if (row.scope === 'sensor_dhcp_allowlist') continue;
        if (row.scope === 'router_snmp') {
          migrateTemplateWithHost('snmp_v3', row, meta, secrets, enabled);
        } else if (row.scope === 'switch_snmp') {
          hasV2cTemplate = true;
          migrateTemplateWithHost('snmp_v2c', row, meta, secrets, enabled);
        } else if (row.scope === 'printer_snmp') {
          migratePrinterRow(row, meta, secrets, enabled);
        } else if (
          row.scope === 'swos_http' ||
          row.scope === 'router_rest' ||
          row.scope === 'tplink' ||
          row.scope === 'nvr_isapi' ||
          row.scope === 'telegram'
        ) {
          insertProfile(
            row.scope,
            'template',
            null,
            null,
            enabled,
            stripTargets(meta),
            secrets,
            row.key_version,
            row.updated_at,
            row.updated_by
          );
          if (row.scope === 'router_rest' && Array.isArray(meta.urls)) {
            migrateMultiHost({
              row,
              protocol: 'router_rest',
              rawTargets: meta.urls,
              metaKey: 'urls',
              requireUrlScheme: true,
              enabled
            });
          } else if (row.scope === 'tplink' && Array.isArray(meta.hosts)) {
            migrateMultiHost({
              row,
              protocol: 'tplink',
              rawTargets: meta.hosts,
              metaKey: 'hosts',
              requireUrlScheme: false,
              enabled
            });
          } else if (row.scope === 'nvr_isapi' && typeof meta.host === 'string') {
            migrateMultiHost({
              row,
              protocol: 'nvr_isapi',
              rawTargets: [meta.host],
              metaKey: 'host',
              requireUrlScheme: false,
              enabled
            });
          }
        } else if (row.scope === 'snmp_override' || row.scope === 'printer_snmp_override') {
          migrateSnmpOverrideRow(row, meta, secrets, enabled);
        } else if (row.scope === 'router_rest_override') {
          migrateRouterRestOverrideRow(row, meta, secrets, enabled);
        }
      }

      this.conn.exec('DROP TABLE credential_vault_v22_legacy;');
      this.conn
        .prepare(
          `INSERT INTO credential_audit_logs (ts, actor, ip, action, scope, target_key, fields_json, result)
           VALUES (?, ?, 'local', 'import', 'vault_v23_migration', '', ?, 'ok')`
        )
        .run(nowUnixSec(), actor, JSON.stringify([`migrated=${String(migratedCount)}`]));
    });
    return migratedCount;
  }

  public rewrapAllIfNeeded(actor = 'system', ip = 'local'): { rotated: boolean; count: number } {
    this.migrateLegacyV22IfNeeded(actor);
    const metaKekRow = this.conn
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(META_KEK_ID) as { value: string } | undefined;
    const metaVerRow = this.conn
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(META_KEY_VERSION) as { value: string } | undefined;
    const countRow = this.conn.prepare('SELECT COUNT(*) AS cnt FROM credential_vault').get() as {
      cnt: number;
    };
    const storedKekId = metaKekRow?.value ?? null;
    const storedVer = metaVerRow ? Number.parseInt(metaVerRow.value, 10) : 1;
    const safeStoredVer = Number.isFinite(storedVer) && storedVer >= 1 ? storedVer : 1;

    if (storedKekId === null) {
      if (countRow.cnt > 0) {
        throw new Error(
          'Vault contains encrypted entries but meta.vault_kek_id is missing (refusing to guess key)'
        );
      }
      this.persistKeyMeta(this.currentKekId, 1);
      this.activeKeyVersion = 1;
      return { rotated: false, count: 0 };
    }

    if (storedKekId === this.currentKekId) {
      this.activeKeyVersion = safeStoredVer;
      return { rotated: false, count: 0 };
    }

    if (!this.previousKek || this.previousKekId !== storedKekId) {
      throw new Error(
        'VAULT_MASTER_KEY does not match stored vault key. Set VAULT_MASTER_KEY_PREVIOUS to the old key to rotate, or restore the original VAULT_MASTER_KEY.'
      );
    }

    const nextVer = safeStoredVer + 1;
    const rows = this.selectVaultRows('SELECT * FROM credential_vault');
    runInImmediateTx(this.conn, () => {
      const updateStmt = this.conn.prepare(
        `UPDATE credential_vault
         SET wrapped_dek = ?, dek_iv = ?, dek_tag = ?,
             secret_ct = ?, secret_iv = ?, secret_tag = ?,
             key_version = ?
         WHERE id = ?`
      );
      for (const row of rows) {
        const plain = this.decryptRowWithKek(row, this.previousKek as Buffer);
        const reenc = this.encryptPayload(row.id, plain, this.currentKek, nextVer);
        updateStmt.run(
          reenc.dek.ct,
          reenc.dek.iv,
          reenc.dek.tag,
          reenc.secret.ct,
          reenc.secret.iv,
          reenc.secret.tag,
          nextVer,
          row.id
        );
      }
      this.persistKeyMeta(this.currentKekId, nextVer);
      this.conn
        .prepare(
          `INSERT INTO credential_audit_logs (ts, actor, ip, action, scope, target_key, fields_json, result)
           VALUES (?, ?, ?, 'rotate_key', 'vault', '', ?, 'ok')`
        )
        .run(
          nowUnixSec(),
          actor,
          ip,
          JSON.stringify([
            `v${String(safeStoredVer)}->v${String(nextVer)}`,
            `count=${String(rows.length)}`
          ])
        );
    });
    this.activeKeyVersion = nextVer;
    return { rotated: true, count: rows.length };
  }

  public getStatus(): VaultStatusSummary {
    const countRow = this.conn.prepare('SELECT COUNT(*) AS cnt FROM credential_vault').get() as {
      cnt: number;
    };
    const oldRow = this.conn
      .prepare('SELECT COUNT(*) AS cnt FROM credential_vault WHERE key_version < ?')
      .get(this.activeKeyVersion) as { cnt: number };
    const previousConfigured = this.previousKek !== null;
    return {
      key_version: this.activeKeyVersion,
      entry_count: countRow.cnt,
      previous_key_configured: previousConfigured,
      previous_key_removable: previousConfigured && oldRow.cnt === 0
    };
  }

  public listProfiles(filter?: {
    readonly q?: string | null;
    readonly level?: VaultBindingLevel | null;
    readonly protocol?: VaultProtocol | null;
  }): VaultProfileSummary[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter?.level) {
      where.push('binding_level = ?');
      params.push(filter.level);
    }
    if (filter?.protocol) {
      where.push('protocol = ?');
      params.push(filter.protocol);
    }
    const sql = `SELECT * FROM credential_vault${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY binding_level ASC, protocol ASC, node_id ASC`;
    const rows = this.selectVaultRows(sql, ...params);
    const qNorm = filter?.q?.trim().toLowerCase() ?? '';
    const out: VaultProfileSummary[] = [];
    for (const row of rows) {
      const dec = this.decodeRow(row);
      const summary: VaultProfileSummary = {
        id: dec.id,
        protocol: dec.protocol,
        binding_level: dec.binding_level,
        node_id: dec.node_id,
        last_ip: dec.last_ip,
        enabled: dec.enabled,
        has_secret: Object.values(dec.secrets).some((v) => v.length > 0),
        key_version: dec.key_version,
        meta_non_secret: dec.meta,
        updated_at: dec.updated_at,
        updated_by: dec.updated_by
      };
      if (qNorm) {
        const hay =
          `${summary.protocol} ${summary.node_id ?? ''} ${summary.last_ip ?? ''} ${JSON.stringify(summary.meta_non_secret)}`.toLowerCase();
        if (!hay.includes(qNorm)) continue;
      }
      out.push(summary);
    }
    return out;
  }

  public getProfileById(id: string): DecryptedVaultProfile | null {
    const rows = this.selectVaultRows('SELECT * FROM credential_vault WHERE id = ?', id);
    return rows[0] ? this.decodeRow(rows[0]) : null;
  }

  public isNodeProtocolExplicitlyDisabled(
    protocol: NodeDeviceProtocol,
    nodeId: string,
    lastIp?: string | null
  ): boolean {
    const byId = this.conn
      .prepare('SELECT enabled FROM node_protocol_bindings WHERE node_id = ? AND protocol = ?')
      .get(nodeId, protocol) as { enabled: number } | undefined;
    if (byId) return byId.enabled !== 1;
    if (lastIp) {
      const byIp = this.conn
        .prepare('SELECT enabled FROM node_protocol_bindings WHERE node_id = ? AND protocol = ?')
        .get(`ip:${lastIp}`, protocol) as { enabled: number } | undefined;
      if (byIp) return byIp.enabled !== 1;
      const byLastIp = this.conn
        .prepare(
          'SELECT enabled FROM node_protocol_bindings WHERE last_ip = ? AND protocol = ? LIMIT 1'
        )
        .get(lastIp, protocol) as { enabled: number } | undefined;
      if (byLastIp) return byLastIp.enabled !== 1;
    }
    return false;
  }

  public getTemplateProfile(protocol: VaultProtocol): DecryptedVaultProfile | null {
    const rows = this.selectVaultRows(
      `SELECT * FROM credential_vault WHERE protocol = ? AND binding_level = 'template' LIMIT 1`,
      protocol
    );
    return rows[0] ? this.decodeRow(rows[0]) : null;
  }

  public getNodeOverrideProfile(
    protocol: VaultProtocol,
    nodeId: string,
    ip?: string | null
  ): DecryptedVaultProfile | null {
    const byNode = this.selectVaultRows(
      `SELECT * FROM credential_vault WHERE protocol = ? AND binding_level = 'node' AND node_id = ? LIMIT 1`,
      protocol,
      nodeId
    );
    if (byNode[0]) return this.decodeRow(byNode[0]);
    const cleanIp = ip?.trim();
    if (!cleanIp) return null;
    const byIp = this.selectVaultRows(
      `SELECT * FROM credential_vault WHERE protocol = ? AND binding_level = 'node' AND last_ip = ? LIMIT 1`,
      protocol,
      cleanIp
    );
    return byIp[0] ? this.decodeRow(byIp[0]) : null;
  }

  public listDecryptedByProtocolAndLevel(
    protocol: VaultProtocol,
    level: VaultBindingLevel
  ): DecryptedVaultProfile[] {
    const rows = this.selectVaultRows(
      `SELECT * FROM credential_vault WHERE protocol = ? AND binding_level = ? ORDER BY node_id ASC`,
      protocol,
      level
    );
    return rows.map((r) => this.decodeRow(r));
  }

  /**
   * Strict 2-level credential resolution (`node -> template`):
   *   1. If `node_protocol_bindings.enabled === 0` -> `null`.
   *   2. If a `node` override exists (matched by `node_id` first, then `last_ip`):
   *        - `enabled === 1` -> override (`source: 'node'`)
   *        - `enabled === 0` -> `null`
   *   3. Else if a `template` exists with `enabled === 1` -> template (`source: 'template'`).
   *   4. Else `null`.
   */
  public resolveProtocolCredential(
    protocol: VaultProtocol,
    nodeId?: string | null,
    ip?: string | null
  ): ResolvedProtocolCredential | null {
    if (nodeId) {
      const bRow = this.conn
        .prepare(`SELECT enabled FROM node_protocol_bindings WHERE node_id = ? AND protocol = ?`)
        .get(nodeId, protocol) as { enabled: number } | undefined;
      if (bRow && bRow.enabled !== 1) return null;
      const ov = this.getNodeOverrideProfile(protocol, nodeId, ip);
      if (ov) return ov.enabled ? { source: 'node', profile: ov } : null;
    } else if (ip?.trim()) {
      const byIp = this.selectVaultRows(
        `SELECT * FROM credential_vault WHERE protocol = ? AND binding_level = 'node' AND last_ip = ? LIMIT 1`,
        protocol,
        ip.trim()
      );
      if (byIp[0]) {
        const ov = this.decodeRow(byIp[0]);
        return ov.enabled ? { source: 'node', profile: ov } : null;
      }
    }
    const tpl = this.getTemplateProfile(protocol);
    if (tpl && tpl.enabled) return { source: 'template', profile: tpl };
    return null;
  }

  public createProfile(input: UpsertVaultProfileInput): VaultProfileSummary {
    const id = input.id ?? randomUUID();
    const now = nowUnixSec();
    const enc = this.encryptPayload(
      id,
      JSON.stringify(input.secrets),
      this.currentKek,
      this.activeKeyVersion
    );
    try {
      this.conn
        .prepare(
          `INSERT INTO credential_vault (
             id, protocol, binding_level, node_id, last_ip, enabled, meta_json,
             wrapped_dek, dek_iv, dek_tag, secret_ct, secret_iv, secret_tag,
             key_version, updated_at, updated_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.protocol,
          input.binding_level,
          input.node_id,
          input.last_ip,
          input.enabled ? 1 : 0,
          JSON.stringify(input.meta),
          enc.dek.ct,
          enc.dek.iv,
          enc.dek.tag,
          enc.secret.ct,
          enc.secret.iv,
          enc.secret.tag,
          this.activeKeyVersion,
          now,
          input.actor
        );
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        throw new VaultConflictError(
          `A ${input.binding_level} profile already exists for protocol "${input.protocol}"${input.node_id ? ` and node "${input.node_id}"` : ''}`
        );
      }
      throw err;
    }
    return this.buildProfileSummary(
      id,
      input.protocol,
      input.binding_level,
      input.node_id,
      input.last_ip,
      input.enabled,
      input.secrets,
      input.meta,
      now,
      input.actor
    );
  }

  private buildProfileSummary(
    id: string,
    protocol: VaultProtocol,
    bindingLevel: VaultBindingLevel,
    nodeId: string | null,
    lastIp: string | null,
    enabled: boolean,
    secrets: VaultStringMap,
    meta: VaultJsonMap,
    updatedAt: number,
    updatedBy: string
  ): VaultProfileSummary {
    return {
      id,
      protocol,
      binding_level: bindingLevel,
      node_id: nodeId,
      last_ip: lastIp,
      enabled,
      has_secret: Object.values(secrets).some((v) => v.length > 0),
      key_version: this.activeKeyVersion,
      meta_non_secret: meta,
      updated_at: updatedAt,
      updated_by: updatedBy
    };
  }

  public updateProfile(
    id: string,
    input: {
      readonly last_ip: string | null;
      readonly enabled: boolean;
      readonly meta: VaultJsonMap;
      readonly secrets: VaultStringMap;
      readonly actor: string;
    }
  ): VaultProfileSummary | null {
    const existing = this.getProfileById(id);
    if (!existing) return null;
    const now = nowUnixSec();
    const enc = this.encryptPayload(
      id,
      JSON.stringify(input.secrets),
      this.currentKek,
      this.activeKeyVersion
    );
    this.conn
      .prepare(
        `UPDATE credential_vault
         SET last_ip = ?, enabled = ?, meta_json = ?,
             wrapped_dek = ?, dek_iv = ?, dek_tag = ?,
             secret_ct = ?, secret_iv = ?, secret_tag = ?,
             key_version = ?, updated_at = ?, updated_by = ?
         WHERE id = ?`
      )
      .run(
        input.last_ip,
        input.enabled ? 1 : 0,
        JSON.stringify(input.meta),
        enc.dek.ct,
        enc.dek.iv,
        enc.dek.tag,
        enc.secret.ct,
        enc.secret.iv,
        enc.secret.tag,
        this.activeKeyVersion,
        now,
        input.actor,
        id
      );
    return this.buildProfileSummary(
      id,
      existing.protocol,
      existing.binding_level,
      existing.node_id,
      input.last_ip,
      input.enabled,
      input.secrets,
      input.meta,
      now,
      input.actor
    );
  }

  public upsertProfile(input: UpsertVaultProfileInput): VaultProfileSummary {
    const existing =
      input.binding_level === 'template'
        ? this.getTemplateProfile(input.protocol)
        : input.node_id
          ? this.getNodeOverrideProfile(input.protocol, input.node_id)
          : null;
    if (existing) {
      const updated = this.updateProfile(existing.id, input);
      if (!updated) {
        throw new Error(`Vault profile "${existing.id}" disappeared during update`);
      }
      return updated;
    }
    return this.createProfile(input);
  }

  public deleteProfile(id: string): boolean {
    const res = this.conn.prepare('DELETE FROM credential_vault WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  public setNodeProtocolEnabled(
    nodeId: string,
    protocol: NodeDeviceProtocol,
    enabled: boolean,
    lastIp: string | null,
    actor: string
  ): void {
    this.conn
      .prepare(
        `INSERT INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id, protocol) DO UPDATE SET
           enabled = excluded.enabled,
           last_ip = COALESCE(excluded.last_ip, node_protocol_bindings.last_ip),
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`
      )
      .run(nodeId, protocol, enabled ? 1 : 0, lastIp, nowUnixSec(), actor);
  }

  public listEnabledNodeBindings(
    protocol: NodeDeviceProtocol
  ): Array<{ node_id: string; last_ip: string | null }> {
    return this.conn
      .prepare(
        `SELECT node_id, last_ip FROM node_protocol_bindings
         WHERE protocol = ? AND enabled = 1`
      )
      .all(protocol) as Array<{ node_id: string; last_ip: string | null }>;
  }

  public listDisabledNodeBindings(
    protocol: NodeDeviceProtocol
  ): Array<{ node_id: string; last_ip: string | null }> {
    return this.conn
      .prepare(
        `SELECT node_id, last_ip FROM node_protocol_bindings
         WHERE protocol = ? AND enabled = 0`
      )
      .all(protocol) as Array<{ node_id: string; last_ip: string | null }>;
  }

  public listNodeProtocolBindings(nodeId: string, ip?: string | null): NodeProtocolBinding[] {
    let cleanIp: string | null = ip?.trim() || null;
    if (cleanIp && cleanIp.includes('://')) {
      try {
        cleanIp = new URL(cleanIp).hostname;
      } catch {
        // leave cleanIp as-is if URL parsing fails
      }
    }
    const bRows = this.conn
      .prepare(`SELECT protocol, enabled FROM node_protocol_bindings WHERE node_id = ?`)
      .all(nodeId) as Array<{ protocol: NodeDeviceProtocol; enabled: number }>;
    const enabledByProto = new Map<NodeDeviceProtocol, boolean>();
    if (cleanIp) {
      const ipRows = this.conn
        .prepare(
          `SELECT protocol, enabled FROM node_protocol_bindings WHERE node_id = ? OR last_ip = ?`
        )
        .all(`ip:${cleanIp}`, cleanIp) as Array<{ protocol: NodeDeviceProtocol; enabled: number }>;
      for (const r of ipRows) enabledByProto.set(r.protocol, r.enabled === 1);
    }
    for (const r of bRows) enabledByProto.set(r.protocol, r.enabled === 1);

    return NODE_DEVICE_PROTOCOLS.map((protocol) => {
      const ov = this.getNodeOverrideProfile(protocol, nodeId, cleanIp);
      const tpl = this.getTemplateProfile(protocol);
      // Never auto-enable a protocol on a node merely because a global template exists.
      const enabled = enabledByProto.get(protocol) ?? Boolean(ov?.enabled);
      const hasSecretOverride = Boolean(ov && Object.keys(ov.secrets).length > 0);
      const hasProtocolParamOverride = Boolean(
        ov &&
        tpl &&
        Object.entries(ov.meta).some(([k, v]) => {
          if (k === 'host' || k === 'hosts' || k === 'urls') return false;
          const tplMeta: Readonly<Record<string, unknown>> = tpl.meta;
          return tplMeta[k] !== v;
        })
      );
      const isTrueOverride = Boolean(
        ov && ov.enabled && (hasSecretOverride || hasProtocolParamOverride || !tpl?.enabled)
      );
      const source: 'node' | 'template' | 'none' = isTrueOverride
        ? 'node'
        : tpl && tpl.enabled
          ? 'template'
          : 'none';
      return {
        protocol,
        enabled,
        source: enabled ? source : 'none',
        override_profile_id: ov?.id ?? null,
        template_profile_id: tpl?.id ?? null
      };
    });
  }

  public listSensorTokens(): SensorTokenSummary[] {
    const rows = this.conn
      .prepare(
        `SELECT sensor_id, enabled, created_at, created_by, last_used_at
         FROM sensor_tokens ORDER BY sensor_id ASC`
      )
      .all() as Array<{
      sensor_id: string;
      enabled: number;
      created_at: number;
      created_by: string;
      last_used_at: number | null;
    }>;
    return rows.map((r) => ({
      sensor_id: r.sensor_id,
      enabled: r.enabled === 1,
      created_at: r.created_at,
      created_by: r.created_by,
      last_used_at: r.last_used_at
    }));
  }

  public hasActiveSensorTokens(): boolean {
    const row = this.conn
      .prepare('SELECT 1 AS ok FROM sensor_tokens WHERE enabled = 1 LIMIT 1')
      .get();
    return Boolean(row);
  }

  public createSensorToken(
    sensorId: string,
    actor: string
  ): { sensor_id: string; token_once: string; created_at: number } {
    const tokenOnce = randomBytes(SENSOR_TOKEN_BYTES).toString('base64url');
    const hash = hashSensorToken(tokenOnce).toString('hex');
    const createdAt = nowUnixSec();
    this.upsertSensorTokenHash(sensorId, hash, actor, createdAt);
    return { sensor_id: sensorId, token_once: tokenOnce, created_at: createdAt };
  }

  public upsertSensorTokenHash(
    sensorId: string,
    tokenSha256Hex: string,
    actor: string,
    createdAt = nowUnixSec()
  ): void {
    this.conn
      .prepare(
        `INSERT INTO sensor_tokens (sensor_id, token_sha256, enabled, created_at, created_by, last_used_at)
         VALUES (?, ?, 1, ?, ?, NULL)
         ON CONFLICT(sensor_id) DO UPDATE SET
           token_sha256 = excluded.token_sha256,
           enabled = 1,
           created_at = excluded.created_at,
           created_by = excluded.created_by,
           last_used_at = NULL`
      )
      .run(sensorId, tokenSha256Hex, createdAt, actor);
  }

  public revokeSensorToken(sensorId: string): boolean {
    const res = this.conn.prepare('DELETE FROM sensor_tokens WHERE sensor_id = ?').run(sensorId);
    return Number(res.changes ?? 0) > 0;
  }

  public verifySensorTokenHash(sensorId: string, presentedToken: string): boolean {
    const row = this.conn
      .prepare('SELECT token_sha256, enabled FROM sensor_tokens WHERE sensor_id = ?')
      .get(sensorId) as { token_sha256: string; enabled: number } | undefined;
    if (!row || row.enabled !== 1) return false;
    const expected = Buffer.from(row.token_sha256, 'hex');
    const actual = hashSensorToken(presentedToken);
    if (expected.length !== actual.length) return false;
    if (!timingSafeEqual(expected, actual)) return false;
    this.conn
      .prepare('UPDATE sensor_tokens SET last_used_at = ? WHERE sensor_id = ?')
      .run(nowUnixSec(), sensorId);
    return true;
  }

  private persistKeyMeta(kekId: string, keyVersion: number): void {
    const stmt = this.conn.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    stmt.run(META_KEK_ID, kekId);
    stmt.run(META_KEY_VERSION, String(keyVersion));
  }

  private encryptPayload(
    id: string,
    plaintextJson: string,
    kek: Buffer,
    keyVersion: number
  ): { dek: CipherBlob; secret: CipherBlob } {
    const dek = randomBytes(KEY_BYTES);
    try {
      const secret = aesGcmEncrypt(Buffer.from(plaintextJson, 'utf8'), dek, buildSecretAadV23(id));
      const wrapped = aesGcmEncrypt(dek, kek, buildDekAadV23(id, keyVersion));
      return { dek: wrapped, secret };
    } finally {
      dek.fill(0);
    }
  }

  private decryptEnvelope(
    row: {
      readonly wrapped_dek: Uint8Array;
      readonly dek_iv: Uint8Array;
      readonly dek_tag: Uint8Array;
      readonly secret_ct: Uint8Array;
      readonly secret_iv: Uint8Array;
      readonly secret_tag: Uint8Array;
    },
    kek: Buffer,
    dekAad: Buffer,
    secretAad: Buffer
  ): string {
    const dek = aesGcmDecrypt(
      {
        ct: Buffer.from(row.wrapped_dek),
        iv: Buffer.from(row.dek_iv),
        tag: Buffer.from(row.dek_tag)
      },
      kek,
      dekAad
    );
    try {
      const secretPlain = aesGcmDecrypt(
        {
          ct: Buffer.from(row.secret_ct),
          iv: Buffer.from(row.secret_iv),
          tag: Buffer.from(row.secret_tag)
        },
        dek,
        secretAad
      );
      try {
        return secretPlain.toString('utf8');
      } finally {
        secretPlain.fill(0);
      }
    } finally {
      dek.fill(0);
    }
  }

  private decryptRowWithKek(row: VaultRowV23, kek: Buffer): string {
    return this.decryptEnvelope(
      row,
      kek,
      buildDekAadV23(row.id, row.key_version),
      buildSecretAadV23(row.id)
    );
  }

  private decryptLegacyV22Row(row: LegacyVaultRowV22, kek: Buffer): string {
    return this.decryptEnvelope(
      row,
      kek,
      buildLegacyDekAadV22(row.scope, row.target_key, row.key_version),
      buildLegacySecretAadV22(row.scope, row.target_key)
    );
  }

  private selectVaultRows(sql: string, ...params: readonly (string | number)[]): VaultRowV23[] {
    const rawRows = this.conn.prepare(sql).all(...params);
    const out: VaultRowV23[] = [];
    for (const r of rawRows) {
      if (isVaultRowV23(r)) out.push(r);
    }
    return out;
  }

  private decodeRow(row: VaultRowV23): DecryptedVaultProfile {
    const plain = this.decryptRowWithKek(row, this.currentKek);
    const parsedSecrets = parseJsonObjectOrThrow(plain, `vault:${row.id}`);
    const secrets: VaultMutableStringMap = {};
    for (const [k, v] of Object.entries(parsedSecrets)) {
      if (isVaultSecretKey(k) && typeof v === 'string') secrets[k] = v;
    }
    return {
      id: row.id,
      protocol: row.protocol,
      binding_level: row.binding_level,
      node_id: row.node_id,
      last_ip: row.last_ip,
      enabled: row.enabled === 1,
      meta: parseJsonObjectOrThrow(row.meta_json, `vault-meta:${row.id}`),
      secrets,
      key_version: row.key_version,
      updated_at: row.updated_at,
      updated_by: row.updated_by
    };
  }
}
