/**
 * SQLite schema (v23) and audit-log helpers for the protocol-based encrypted
 * credential vault (`credential_vault`, `node_protocol_bindings`,
 * `sensor_tokens`, and `credential_audit_logs`).
 */
import type { Database } from 'node:sqlite';

import type {
  CredentialAuditAction,
  CredentialAuditEntry,
  CredentialAuditResult
} from '../shared/vault.ts';

export const VAULT_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS node_protocol_bindings;
DROP TABLE IF EXISTS credential_vault_v22_legacy;
DROP TABLE IF EXISTS credential_audit_logs;
DROP TABLE IF EXISTS sensor_tokens;
DROP TABLE IF EXISTS credential_vault;
`;

export const VAULT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS credential_vault (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL CHECK (protocol IN (
    'snmp_v3', 'snmp_v2c', 'snmp_v1', 'router_rest',
    'swos_http', 'nvr_isapi', 'tplink', 'windows_exporter', 'node_exporter', 'telegram'
  )),
  binding_level TEXT NOT NULL CHECK (binding_level IN ('template', 'node')),
  node_id TEXT,
  last_ip TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT NOT NULL DEFAULT '{}',
  wrapped_dek BLOB NOT NULL,
  dek_iv BLOB NOT NULL,
  dek_tag BLOB NOT NULL,
  secret_ct BLOB NOT NULL,
  secret_iv BLOB NOT NULL,
  secret_tag BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  CHECK (
    (binding_level = 'template' AND node_id IS NULL)
    OR (binding_level = 'node' AND node_id IS NOT NULL AND length(trim(node_id)) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_unique_template
  ON credential_vault(protocol) WHERE binding_level = 'template';
CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_unique_node
  ON credential_vault(protocol, node_id) WHERE binding_level = 'node';

CREATE TABLE IF NOT EXISTS node_protocol_bindings (
  node_id TEXT NOT NULL,
  protocol TEXT NOT NULL CHECK (protocol IN (
    'snmp_v3', 'snmp_v2c', 'snmp_v1', 'router_rest',
    'swos_http', 'nvr_isapi', 'tplink', 'windows_exporter', 'node_exporter'
  )),
  enabled INTEGER NOT NULL DEFAULT 1,
  last_ip TEXT,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (node_id, protocol)
);

CREATE TABLE IF NOT EXISTS sensor_tokens (
  sensor_id TEXT PRIMARY KEY,
  token_sha256 TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS credential_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  ip TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'create', 'update', 'delete', 'test', 'rotate_key', 'import',
    'sensor_token_create', 'sensor_token_revoke', 'step_up_failed'
  )),
  scope TEXT NOT NULL,
  target_key TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '[]',
  result TEXT NOT NULL CHECK (result IN ('ok', 'error'))
);

CREATE INDEX IF NOT EXISTS idx_cred_audit_ts ON credential_audit_logs (ts DESC, id DESC);
`;

export interface InsertCredentialAuditInput {
  readonly ts: number;
  readonly actor: string;
  readonly ip: string;
  readonly action: CredentialAuditAction;
  readonly scope: string;
  readonly target_key?: string;
  readonly fields?: readonly string[];
  readonly result: CredentialAuditResult;
}

export interface CredentialAuditFilter {
  readonly limit: number;
  readonly beforeId?: number | null;
  readonly scope?: string | null;
  readonly action?: string | null;
}

export function insertCredentialAuditLog(conn: Database, entry: InsertCredentialAuditInput): void {
  conn
    .prepare(
      `INSERT INTO credential_audit_logs (ts, actor, ip, action, scope, target_key, fields_json, result)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      Math.trunc(entry.ts),
      entry.actor.slice(0, 128),
      entry.ip.slice(0, 64),
      entry.action,
      entry.scope.slice(0, 64),
      (entry.target_key ?? '').slice(0, 256),
      JSON.stringify(entry.fields ?? []),
      entry.result
    );
}

export function queryCredentialAuditLogs(
  conn: Database,
  filter: CredentialAuditFilter
): { items: CredentialAuditEntry[]; total: number; next_before_id: number | null } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (filter.scope) {
    where.push('scope = ?');
    params.push(filter.scope);
  }
  if (filter.action) {
    where.push('action = ?');
    params.push(filter.action);
  }
  const countSql = `SELECT COUNT(*) AS cnt FROM credential_audit_logs${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
  const totalRow = conn.prepare(countSql).get(...params) as { cnt: number } | undefined;
  const total = totalRow?.cnt ?? 0;

  const pageWhere = [...where];
  const pageParams = [...params];
  if (typeof filter.beforeId === 'number' && Number.isFinite(filter.beforeId)) {
    pageWhere.push('id < ?');
    pageParams.push(Math.trunc(filter.beforeId));
  }
  const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit)));
  const sql = `SELECT id, ts, actor, ip, action, scope, target_key, fields_json, result
    FROM credential_audit_logs
    ${pageWhere.length ? `WHERE ${pageWhere.join(' AND ')}` : ''}
    ORDER BY ts DESC, id DESC
    LIMIT ?`;
  const rows = conn.prepare(sql).all(...pageParams, limit) as Array<{
    id: number;
    ts: number;
    actor: string;
    ip: string;
    action: CredentialAuditAction;
    scope: string;
    target_key: string;
    fields_json: string;
    result: CredentialAuditResult;
  }>;

  const items: CredentialAuditEntry[] = rows.map((row) => {
    let fields: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.fields_json);
      if (Array.isArray(parsed)) {
        fields = parsed.filter((v): v is string => typeof v === 'string');
      }
    } catch {
      fields = [];
    }
    return {
      id: row.id,
      ts: row.ts,
      actor: row.actor,
      ip: row.ip,
      action: row.action,
      scope: row.scope,
      target_key: row.target_key,
      fields,
      result: row.result
    };
  });

  const last = items.at(-1);
  return {
    items,
    total,
    next_before_id: items.length === limit && last ? last.id : null
  };
}

export function pruneCredentialAuditLogs(conn: Database, maxRows: number): number {
  const cap = Math.max(0, Math.trunc(maxRows));
  const row = conn
    .prepare(`SELECT id FROM credential_audit_logs ORDER BY ts DESC, id DESC LIMIT 1 OFFSET ?`)
    .get(cap) as { id: number } | undefined;
  if (!row) return 0;
  const res = conn.prepare('DELETE FROM credential_audit_logs WHERE id <= ?').run(row.id);
  return Number(res.changes ?? 0);
}
