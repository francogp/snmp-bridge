/**
 * Pure SQLite persistence helpers for Device Profile Templates (`device_profiles`)
 * and per-node profile assignments (`node_overrides.device_profile_id`).
 *
 * Uses native Node.js 26 `node:sqlite` (`Database` — no deprecated `*Sync` aliases).
 * All profiles are 100% non-secret and freely editable/deletable (no `is_builtin` lock).
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'node:sqlite';

import { isDeviceKind } from '../shared/deviceKinds.ts';
import {
  type CreateDeviceProfileInput,
  DEFAULT_DEVICE_PROFILES_SEED,
  type DeviceProfile,
  type DeviceProfileSummary,
  type UpdateDeviceProfileInput,
  normalizeDeviceProfileProtocols
} from '../shared/deviceProfiles.ts';
import type { NodeDeviceProtocol } from '../shared/vault.ts';

/**
 * Protocols eligible for network auto-discovery polling. When a device profile
 * is assigned or edited to exclude any of these, we explicitly persist
 * `enabled = 0` so runtime discovery never re-enables them silently.
 */
const AUTO_POLL_PROTOCOLS: readonly NodeDeviceProtocol[] = [
  'snmp_v3',
  'windows_exporter',
  'node_exporter'
];

export const DEVICE_PROFILES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS device_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  icon_kind TEXT,
  protocols_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_profiles_name_lower ON device_profiles(LOWER(name));
`;

export const DEVICE_PROFILES_DROP_SQL = `
DROP TABLE IF EXISTS device_profiles;
`;

export class DeviceProfileMutationError extends Error {
  public readonly code: 'duplicate_name' | 'not_found' | 'invalid';

  public constructor(code: 'duplicate_name' | 'not_found' | 'invalid', message: string) {
    super(message);
    this.name = 'DeviceProfileMutationError';
    this.code = code;
  }
}

function parseProtocolsJson(raw: unknown): NodeDeviceProtocol[] {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid protocols_json in device_profiles: expected string`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error('Corrupt protocols_json in device_profiles', { cause: err });
  }
  const normalized = normalizeDeviceProfileProtocols(parsed);
  if (!normalized) {
    throw new Error(`Invalid protocol entry in device_profiles.protocols_json: ${raw}`);
  }
  return normalized;
}

function mapDeviceProfileRow(r: Record<string, unknown>): DeviceProfile {
  if (typeof r.id !== 'string' || !r.id.trim()) {
    throw new Error('device_profiles row is missing id');
  }
  if (typeof r.name !== 'string' || !r.name.trim()) {
    throw new Error(`device_profiles row "${r.id}" is missing name`);
  }
  const iconRaw = r.icon_kind;
  if (iconRaw !== null && !isDeviceKind(iconRaw)) {
    throw new Error(
      `Invalid icon_kind in device_profiles row "${r.id}": ${JSON.stringify(iconRaw)}`
    );
  }
  if (typeof r.updated_at !== 'number' || !Number.isFinite(r.updated_at)) {
    throw new Error(`Invalid updated_at in device_profiles row "${r.id}"`);
  }
  if (typeof r.updated_by !== 'string' || !r.updated_by.trim()) {
    throw new Error(`Invalid updated_by in device_profiles row "${r.id}"`);
  }
  return {
    id: r.id,
    name: r.name,
    icon_kind: iconRaw,
    protocols: parseProtocolsJson(r.protocols_json),
    updated_at: r.updated_at,
    updated_by: r.updated_by
  };
}

function isDuplicateNameError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes('UNIQUE constraint failed');
}

export function seedDefaultDeviceProfilesIfEmpty(db: Database, nowSec?: number): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM device_profiles').get() as
    | { cnt?: number }
    | undefined;
  if (Number(row?.cnt ?? 0) > 0) return 0;
  const ts = nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO device_profiles
     (id, name, icon_kind, protocols_json, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  let inserted = 0;
  for (const seed of DEFAULT_DEVICE_PROFILES_SEED) {
    const res = stmt.run(
      seed.id,
      seed.name,
      seed.icon_kind,
      JSON.stringify(seed.protocols),
      ts,
      'seed'
    );
    inserted += Number(res.changes);
  }
  return inserted;
}

export function listDeviceProfiles(db: Database): DeviceProfile[] {
  const rows = db
    .prepare(
      `SELECT id, name, icon_kind, protocols_json, updated_at, updated_by
       FROM device_profiles
       ORDER BY LOWER(name) ASC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapDeviceProfileRow);
}

export function listDeviceProfilesWithCounts(db: Database): DeviceProfileSummary[] {
  const rows = db
    .prepare(
      `SELECT dp.id, dp.name, dp.icon_kind, dp.protocols_json, dp.updated_at, dp.updated_by,
              COUNT(no.node_id) AS node_count
       FROM device_profiles dp
       LEFT JOIN node_overrides no ON no.device_profile_id = dp.id
       GROUP BY dp.id
       ORDER BY LOWER(dp.name) ASC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    ...mapDeviceProfileRow(r),
    node_count: Number(r.node_count ?? 0)
  }));
}

export function getDeviceProfileById(db: Database, id: string): DeviceProfile | null {
  const row = db
    .prepare(
      `SELECT id, name, icon_kind, protocols_json, updated_at, updated_by
       FROM device_profiles
       WHERE id = ?`
    )
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapDeviceProfileRow(row) : null;
}

function getDeviceProfileSummaryById(db: Database, id: string): DeviceProfileSummary | null {
  const row = db
    .prepare(
      `SELECT dp.id, dp.name, dp.icon_kind, dp.protocols_json, dp.updated_at, dp.updated_by,
              COUNT(no.node_id) AS node_count
       FROM device_profiles dp
       LEFT JOIN node_overrides no ON no.device_profile_id = dp.id
       WHERE dp.id = ?
       GROUP BY dp.id`
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    ...mapDeviceProfileRow(row),
    node_count: Number(row.node_count ?? 0)
  };
}

export function createDeviceProfile(
  db: Database,
  input: CreateDeviceProfileInput,
  actor: string,
  nowSec?: number
): DeviceProfileSummary {
  const id = randomUUID();
  const ts = nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
  try {
    db.prepare(
      `INSERT INTO device_profiles
       (id, name, icon_kind, protocols_json, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, input.name, input.icon_kind, JSON.stringify(input.protocols), ts, actor);
  } catch (err) {
    if (isDuplicateNameError(err)) {
      throw new DeviceProfileMutationError(
        'duplicate_name',
        `A device profile named "${input.name}" already exists.`
      );
    }
    throw err;
  }
  return {
    id,
    name: input.name,
    icon_kind: input.icon_kind,
    protocols: [...input.protocols],
    updated_at: ts,
    updated_by: actor,
    node_count: 0
  };
}

function syncProfileBindingsForNode(
  db: Database,
  nodeId: string,
  protocols: readonly NodeDeviceProtocol[],
  lastIp: string | null,
  ts: number,
  updatedBy: string
): void {
  const targetSet = new Set<NodeDeviceProtocol>(protocols);
  const upsertStmt = db.prepare(
    `INSERT INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id, protocol) DO UPDATE SET
       enabled = excluded.enabled,
       last_ip = COALESCE(excluded.last_ip, node_protocol_bindings.last_ip),
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`
  );
  // Enable all protocols declared by the template.
  for (const protocol of targetSet) {
    upsertStmt.run(nodeId, protocol, 1, lastIp, ts, updatedBy);
  }
  // Disable every existing binding not in the template.
  const existingRows = db
    .prepare('SELECT protocol FROM node_protocol_bindings WHERE node_id = ?')
    .all(nodeId) as Array<{ protocol: NodeDeviceProtocol }>;
  for (const row of existingRows) {
    if (!targetSet.has(row.protocol)) {
      upsertStmt.run(nodeId, row.protocol, 0, lastIp, ts, updatedBy);
    }
  }
  // Persist explicit opt-out for auto-discovery protocols absent from the template.
  for (const proto of AUTO_POLL_PROTOCOLS) {
    if (!targetSet.has(proto)) {
      upsertStmt.run(nodeId, proto, 0, lastIp, ts, updatedBy);
    }
  }
}

export function updateDeviceProfile(
  db: Database,
  id: string,
  input: UpdateDeviceProfileInput,
  actor: string,
  nowSec?: number
): {
  profile: DeviceProfileSummary;
  addedProtocols: NodeDeviceProtocol[];
  removedProtocols: NodeDeviceProtocol[];
} | null {
  const existing = getDeviceProfileById(db, id);
  if (!existing) return null;
  const nextName = input.name ?? existing.name;
  const nextIcon = input.icon_kind !== undefined ? input.icon_kind : existing.icon_kind;
  const nextProtocols =
    input.protocols !== undefined ? [...input.protocols] : [...existing.protocols];
  const prevSet = new Set(existing.protocols);
  const nextSet = new Set(nextProtocols);
  const addedProtocols = nextProtocols.filter((p) => !prevSet.has(p));
  const removedProtocols = existing.protocols.filter((p) => !nextSet.has(p));
  const ts = nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE device_profiles
       SET name = ?, icon_kind = ?, protocols_json = ?, updated_at = ?, updated_by = ?
       WHERE id = ?`
    ).run(nextName, nextIcon, JSON.stringify(nextProtocols), ts, actor, id);
    if (addedProtocols.length > 0 || removedProtocols.length > 0) {
      const assignedRows = db
        .prepare('SELECT node_id FROM node_overrides WHERE device_profile_id = ?')
        .all(id) as Array<{ node_id?: string }>;
      const knownIpStmt = db.prepare(
        'SELECT last_ip FROM node_protocol_bindings WHERE node_id = ? AND last_ip IS NOT NULL LIMIT 1'
      );
      const upsertStmt = db.prepare(
        `INSERT INTO node_protocol_bindings (node_id, protocol, enabled, last_ip, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id, protocol) DO UPDATE SET
           enabled = excluded.enabled,
           last_ip = COALESCE(excluded.last_ip, node_protocol_bindings.last_ip),
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`
      );
      for (const row of assignedRows) {
        if (typeof row.node_id !== 'string' || !row.node_id.trim()) continue;
        const ipRow = knownIpStmt.get(row.node_id) as { last_ip?: string } | undefined;
        const knownIp = ipRow?.last_ip ?? null;
        for (const proto of addedProtocols) {
          upsertStmt.run(row.node_id, proto, 1, knownIp, ts, 'device-profile');
        }
        for (const proto of removedProtocols) {
          upsertStmt.run(row.node_id, proto, 0, knownIp, ts, 'device-profile');
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (isDuplicateNameError(err)) {
      throw new DeviceProfileMutationError(
        'duplicate_name',
        `A device profile named "${nextName}" already exists.`
      );
    }
    throw err;
  }
  const summary = getDeviceProfileSummaryById(db, id);
  return summary ? { profile: summary, addedProtocols, removedProtocols } : null;
}

export function deleteDeviceProfile(
  db: Database,
  id: string
): { deleted: boolean; unassignedNodes: number } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const unassigned = db
      .prepare('UPDATE node_overrides SET device_profile_id = NULL WHERE device_profile_id = ?')
      .run(id);
    const del = db.prepare('DELETE FROM device_profiles WHERE id = ?').run(id);
    db.exec('COMMIT');
    return {
      deleted: Number(del.changes) > 0,
      unassignedNodes: Number(unassigned.changes)
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function setNodeDeviceProfile(
  db: Database,
  nodeId: string,
  profileId: string | null,
  lastIp: string | null,
  nowSec?: number
): DeviceProfile | null {
  const ts = nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
  if (profileId === null) {
    const existing = db
      .prepare('SELECT node_id FROM node_overrides WHERE node_id = ?')
      .get(nodeId) as { node_id?: string } | undefined;
    if (existing) {
      db.prepare(
        'UPDATE node_overrides SET device_profile_id = NULL, updated_at = ? WHERE node_id = ?'
      ).run(ts, nodeId);
    }
    return null;
  }
  const profile = getDeviceProfileById(db, profileId);
  if (!profile) {
    throw new DeviceProfileMutationError('not_found', `Device profile "${profileId}" not found.`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare('SELECT node_id FROM node_overrides WHERE node_id = ?')
      .get(nodeId) as { node_id?: string } | undefined;
    if (existing) {
      db.prepare(
        'UPDATE node_overrides SET device_profile_id = ?, updated_at = ? WHERE node_id = ?'
      ).run(profileId, ts, nodeId);
    } else {
      db.prepare(
        `INSERT INTO node_overrides
         (node_id, name_source, saved, alert_mode, detect_intruders, wol_enabled, ignore_label_drift, device_profile_id, updated_at)
         VALUES (?, 'auto', 0, 'normal', 0, 0, 0, ?, ?)`
      ).run(nodeId, profileId, ts);
    }
    syncProfileBindingsForNode(db, nodeId, profile.protocols, lastIp, ts, 'device-profile');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return profile;
}
