/**
 * SQLite persistence layer for per-user Telegram opt-in settings, node alert subscriptions,
 * and anti-flapping delivery state (SCHEMA_VERSION = 11).
 */
import type { Database } from 'node:sqlite';

import {
  DEFAULT_ON_TELEGRAM_ALERT_KEYS,
  isRecoveryOnlyAllowed,
  isTelegramAlertSettingMode,
  isTelegramNodeAlertKey,
  TELEGRAM_NODE_ALERT_BY_KEY,
  type TelegramAlertSettingMode,
  type TelegramNodeAlertKey
} from '../shared/alertRegistry.ts';
import { asText } from '../shared/normalize.ts';
import {
  TELEGRAM_LIMITS,
  type TelegramNodeAlertModeMap,
  type TelegramNodeId
} from '../shared/telegram.ts';

export type TelegramDeliveryStatus = 'pending' | 'baseline' | 'sent' | 'resolved';

export interface DbUserTelegramSettings {
  readonly username_lower: string;
  readonly enabled: boolean;
  readonly chat_id: string | null;
  readonly thread_id: number | null;
  readonly notify_new_intruder: boolean;
  readonly notify_ip_conflict: boolean;
  readonly notify_topology_move: boolean;
  readonly notify_security_anomaly: boolean;
  readonly cooldown_sec: number | null;
  readonly updated_at: number;
}

export interface DbTelegramDeliveryState {
  readonly username_lower: string;
  readonly node_id: string;
  readonly alert_key: string;
  readonly state: TelegramDeliveryStatus;
  readonly first_seen_ts: number;
  readonly last_seen_ts: number;
  readonly last_sent_ts: number | null;
}

export interface BulkNodeAlertDelta {
  readonly nodeId: string;
  readonly set: ReadonlyArray<readonly [TelegramNodeAlertKey, TelegramAlertSettingMode]>;
  readonly remove: readonly TelegramNodeAlertKey[];
}

export interface AlertTransitionResult {
  readonly resetDeliveryKeys: readonly TelegramNodeAlertKey[];
  readonly downgradedToAlertKeys: readonly TelegramNodeAlertKey[];
}

export const TELEGRAM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_telegram_settings (
  username_lower TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  chat_id TEXT,
  thread_id INTEGER CHECK (thread_id IS NULL OR thread_id >= 1),
  notify_new_intruder INTEGER NOT NULL DEFAULT 0 CHECK (notify_new_intruder IN (0, 1)),
  notify_ip_conflict INTEGER NOT NULL DEFAULT 0 CHECK (notify_ip_conflict IN (0, 1)),
  notify_topology_move INTEGER NOT NULL DEFAULT 0 CHECK (notify_topology_move IN (0, 1)),
  notify_security_anomaly INTEGER NOT NULL DEFAULT 0 CHECK (notify_security_anomaly IN (0, 1)),
  cooldown_sec INTEGER CHECK (cooldown_sec IS NULL OR (cooldown_sec >= 0 AND cooldown_sec <= 86400)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_node_telegram_alerts (
  username_lower TEXT NOT NULL,
  node_id TEXT NOT NULL,
  alert_type TEXT NOT NULL CHECK (LENGTH(TRIM(alert_type)) > 0),
  mode TEXT NOT NULL CHECK (mode IN ('off', 'alert', 'alert_and_recovery', 'recovery_only')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (username_lower, node_id, alert_type)
);
CREATE INDEX IF NOT EXISTS idx_user_node_tg_node ON user_node_telegram_alerts(node_id);

CREATE TABLE IF NOT EXISTS telegram_delivery_state (
  username_lower TEXT NOT NULL,
  node_id TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'baseline', 'sent', 'resolved')),
  first_seen_ts INTEGER NOT NULL,
  last_seen_ts INTEGER NOT NULL,
  last_sent_ts INTEGER,
  PRIMARY KEY (username_lower, node_id, alert_key)
);
CREATE INDEX IF NOT EXISTS idx_tg_delivery_node ON telegram_delivery_state(node_id);
CREATE INDEX IF NOT EXISTS idx_tg_delivery_cleanup ON telegram_delivery_state(state, last_seen_ts);
`;

export const TELEGRAM_DROP_TABLES_SQL = `
DROP TABLE IF EXISTS telegram_delivery_state;
DROP TABLE IF EXISTS user_node_telegram_alerts;
DROP TABLE IF EXISTS user_telegram_settings;
`;

const SETTINGS_SELECT_COLS = `username_lower, enabled, chat_id, thread_id, notify_new_intruder, notify_ip_conflict, notify_topology_move, notify_security_anomaly, cooldown_sec, updated_at`;
const DELIVERY_SELECT_COLS = `username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts`;

function mapSettingsRow(row: Record<string, unknown>): DbUserTelegramSettings {
  return {
    username_lower: asText(row.username_lower),
    enabled: Boolean(row.enabled),
    chat_id: typeof row.chat_id === 'string' ? row.chat_id : null,
    thread_id: typeof row.thread_id === 'number' ? row.thread_id : null,
    notify_new_intruder: Boolean(row.notify_new_intruder),
    notify_ip_conflict: Boolean(row.notify_ip_conflict),
    notify_topology_move: Boolean(row.notify_topology_move),
    notify_security_anomaly: Boolean(row.notify_security_anomaly),
    cooldown_sec: typeof row.cooldown_sec === 'number' ? row.cooldown_sec : null,
    updated_at: Number(row.updated_at ?? 0)
  };
}

function parseAlertModeOrThrow(
  raw: unknown,
  alertType: TelegramNodeAlertKey
): TelegramAlertSettingMode {
  if (!isTelegramAlertSettingMode(raw)) {
    throw new Error(`Invalid user_node_telegram_alerts.mode value: ${String(raw)}`);
  }
  if (raw === 'off') {
    const desc = TELEGRAM_NODE_ALERT_BY_KEY.get(alertType);
    if (!desc || desc.defaultMode !== 'alert') {
      throw new Error(`Invalid off mode for non-default-on alert_type=${alertType}`);
    }
    return raw;
  }
  if (raw === 'recovery_only' && !isRecoveryOnlyAllowed(alertType)) {
    throw new Error(`Invalid recovery_only mode for alert_type=${alertType}`);
  }
  return raw;
}

function mapDeliveryRow(row: Record<string, unknown>): DbTelegramDeliveryState {
  if (typeof row.node_id !== 'string' || row.node_id.trim().length === 0) {
    throw new Error('telegram_delivery_state row is missing node_id');
  }
  const rawState = asText(row.state);
  if (
    rawState !== 'pending' &&
    rawState !== 'baseline' &&
    rawState !== 'sent' &&
    rawState !== 'resolved'
  ) {
    throw new Error(`Invalid telegram_delivery_state.state value: ${rawState}`);
  }
  const state: TelegramDeliveryStatus = rawState;
  return {
    username_lower: asText(row.username_lower),
    node_id: row.node_id,
    alert_key: asText(row.alert_key),
    state,
    first_seen_ts: Number(row.first_seen_ts ?? 0),
    last_seen_ts: Number(row.last_seen_ts ?? 0),
    last_sent_ts: typeof row.last_sent_ts === 'number' ? row.last_sent_ts : null
  };
}

export function extractAlertBaseType(alertKey: string): string {
  const idx = alertKey.indexOf(':');
  return idx > 0 ? alertKey.slice(0, idx) : alertKey;
}

export function getUserTelegramSettings(
  db: Database,
  usernameLower: string
): DbUserTelegramSettings | null {
  const row = db
    .prepare(`SELECT ${SETTINGS_SELECT_COLS} FROM user_telegram_settings WHERE username_lower = ?`)
    .get(usernameLower) as Record<string, unknown> | undefined;
  return row ? mapSettingsRow(row) : null;
}

export function getAllUserTelegramSettings(db: Database): DbUserTelegramSettings[] {
  const rows = db
    .prepare(`SELECT ${SETTINGS_SELECT_COLS} FROM user_telegram_settings`)
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapSettingsRow);
}

export function upsertUserTelegramSettings(db: Database, entry: DbUserTelegramSettings): void {
  db.prepare(
    `INSERT INTO user_telegram_settings (
       username_lower, enabled, chat_id, thread_id,
       notify_new_intruder, notify_ip_conflict, notify_topology_move, notify_security_anomaly, cooldown_sec, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(username_lower) DO UPDATE SET
       enabled = excluded.enabled,
       chat_id = excluded.chat_id,
       thread_id = excluded.thread_id,
       notify_new_intruder = excluded.notify_new_intruder,
       notify_ip_conflict = excluded.notify_ip_conflict,
       notify_topology_move = excluded.notify_topology_move,
       notify_security_anomaly = excluded.notify_security_anomaly,
       cooldown_sec = excluded.cooldown_sec,
       updated_at = excluded.updated_at`
  ).run(
    entry.username_lower,
    entry.enabled ? 1 : 0,
    entry.chat_id,
    entry.thread_id,
    entry.notify_new_intruder ? 1 : 0,
    entry.notify_ip_conflict ? 1 : 0,
    entry.notify_topology_move ? 1 : 0,
    entry.notify_security_anomaly ? 1 : 0,
    entry.cooldown_sec,
    entry.updated_at
  );
}

export function getUserTelegramSubscriptions(
  db: Database,
  usernameLower: string
): Record<TelegramNodeId, TelegramNodeAlertModeMap> {
  const rows = db
    .prepare(
      `SELECT node_id, alert_type, mode
       FROM user_node_telegram_alerts
       WHERE username_lower = ?
       ORDER BY node_id, alert_type`
    )
    .all(usernameLower) as Array<{ node_id?: unknown; alert_type?: unknown; mode?: unknown }>;
  const out: Record<
    TelegramNodeId,
    Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>>
  > = {};
  for (const r of rows) {
    if (typeof r.node_id !== 'string' || !isTelegramNodeAlertKey(r.alert_type)) continue;
    const mode = parseAlertModeOrThrow(r.mode, r.alert_type);
    const nodeId = r.node_id as TelegramNodeId;
    const map = out[nodeId] ?? {};
    map[r.alert_type] = mode;
    out[nodeId] = map;
  }
  return out;
}

export function getAllUserTelegramSubscriptions(
  db: Database
): Map<string, Map<string, Map<TelegramNodeAlertKey, TelegramAlertSettingMode>>> {
  const rows = db
    .prepare(`SELECT username_lower, node_id, alert_type, mode FROM user_node_telegram_alerts`)
    .all() as Array<{
    username_lower?: unknown;
    node_id?: unknown;
    alert_type?: unknown;
    mode?: unknown;
  }>;
  const out = new Map<string, Map<string, Map<TelegramNodeAlertKey, TelegramAlertSettingMode>>>();
  for (const r of rows) {
    if (
      typeof r.username_lower !== 'string' ||
      typeof r.node_id !== 'string' ||
      !isTelegramNodeAlertKey(r.alert_type)
    ) {
      continue;
    }
    const mode = parseAlertModeOrThrow(r.mode, r.alert_type);
    let userMap = out.get(r.username_lower);
    if (!userMap) {
      userMap = new Map();
      out.set(r.username_lower, userMap);
    }
    let nodeMap = userMap.get(r.node_id);
    if (!nodeMap) {
      nodeMap = new Map();
      userMap.set(r.node_id, nodeMap);
    }
    nodeMap.set(r.alert_type, mode);
  }
  return out;
}

function deleteDeliveryForNodeAlertTypes(
  db: Database,
  usernameLower: string,
  nodeId: string,
  removedTypes: ReadonlyArray<TelegramNodeAlertKey>
): void {
  if (!removedTypes.length) return;
  const delStmt = db.prepare(
    `DELETE FROM telegram_delivery_state
     WHERE username_lower = ? AND node_id = ?
       AND (alert_key = ? OR alert_key LIKE ?)`
  );
  for (const alertType of removedTypes) {
    delStmt.run(usernameLower, nodeId, alertType, `${alertType}:%`);
  }
}

function countUserSubscriptions(db: Database, usernameLower: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM user_node_telegram_alerts WHERE username_lower = ?')
    .get(usernameLower) as { cnt?: unknown } | undefined;
  return Number(row?.cnt ?? 0);
}

function classifyModeTransition(
  prevMode: TelegramAlertSettingMode | undefined,
  nextMode: TelegramAlertSettingMode | undefined
): 'reset' | 'downgrade' | 'preserve' {
  if (prevMode === nextMode) return 'preserve';
  if (nextMode === 'off') return 'reset';
  if (prevMode === 'off') return 'reset';
  if (prevMode !== undefined && nextMode === undefined) return 'reset';
  if (prevMode === 'recovery_only' || nextMode === 'recovery_only') return 'reset';
  if (prevMode === 'alert_and_recovery' && nextMode === 'alert') return 'downgrade';
  return 'preserve';
}

function readExistingNodeAlertModes(
  db: Database,
  usernameLower: string,
  nodeId: string
): Map<TelegramNodeAlertKey, TelegramAlertSettingMode> {
  const existingRows = db
    .prepare(
      `SELECT alert_type, mode FROM user_node_telegram_alerts
       WHERE username_lower = ? AND node_id = ?`
    )
    .all(usernameLower, nodeId) as Array<{ alert_type?: unknown; mode?: unknown }>;
  const existingMap = new Map<TelegramNodeAlertKey, TelegramAlertSettingMode>();
  for (const r of existingRows) {
    if (isTelegramNodeAlertKey(r.alert_type)) {
      existingMap.set(r.alert_type, parseAlertModeOrThrow(r.mode, r.alert_type));
    }
  }
  return existingMap;
}

export function replaceUserNodeTelegramAlerts(
  db: Database,
  usernameLower: string,
  nodeId: string,
  nextAlerts: TelegramNodeAlertModeMap,
  updatedAt: number
): AlertTransitionResult {
  const nextMap = new Map<TelegramNodeAlertKey, TelegramAlertSettingMode>();
  for (const [k, v] of Object.entries(nextAlerts)) {
    if (!isTelegramNodeAlertKey(k) || v === undefined) continue;
    nextMap.set(k, parseAlertModeOrThrow(v, k));
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const existingMap = readExistingNodeAlertModes(db, usernameLower, nodeId);
    const resetDeliveryKeys: TelegramNodeAlertKey[] = [];
    const downgradedToAlertKeys: TelegramNodeAlertKey[] = [];
    const allKeys = new Set<TelegramNodeAlertKey>([...existingMap.keys(), ...nextMap.keys()]);
    for (const key of allKeys) {
      const action = classifyModeTransition(existingMap.get(key), nextMap.get(key));
      if (action === 'reset') resetDeliveryKeys.push(key);
      else if (action === 'downgrade') downgradedToAlertKeys.push(key);
    }
    const totalBefore = countUserSubscriptions(db, usernameLower);
    const netTotal = totalBefore - existingMap.size + nextMap.size;
    if (netTotal > TELEGRAM_LIMITS.maxSubsPerUser) {
      throw new Error(
        `Subscription limit exceeded (${String(netTotal)} > ${String(TELEGRAM_LIMITS.maxSubsPerUser)})`
      );
    }
    const delStmt = db.prepare(
      `DELETE FROM user_node_telegram_alerts
       WHERE username_lower = ? AND node_id = ? AND alert_type = ?`
    );
    for (const oldKey of existingMap.keys()) {
      if (!nextMap.has(oldKey)) delStmt.run(usernameLower, nodeId, oldKey);
    }
    const upsert = db.prepare(
      `INSERT INTO user_node_telegram_alerts (username_lower, node_id, alert_type, mode, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(username_lower, node_id, alert_type) DO UPDATE SET
         mode = excluded.mode,
         updated_at = excluded.updated_at`
    );
    for (const [key, mode] of nextMap) {
      upsert.run(usernameLower, nodeId, key, mode, updatedAt);
    }
    deleteDeliveryForNodeAlertTypes(db, usernameLower, nodeId, resetDeliveryKeys);
    db.exec('COMMIT');
    return { resetDeliveryKeys, downgradedToAlertKeys };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function saveBulkUserNodeTelegramAlerts(
  db: Database,
  usernameLower: string,
  deltas: ReadonlyArray<BulkNodeAlertDelta>,
  updatedAt: number
): Map<string, AlertTransitionResult> {
  const transitionsByNode = new Map<string, AlertTransitionResult>();
  db.exec('BEGIN IMMEDIATE');
  try {
    const upsert = db.prepare(
      `INSERT INTO user_node_telegram_alerts (username_lower, node_id, alert_type, mode, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(username_lower, node_id, alert_type) DO UPDATE SET
         mode = excluded.mode,
         updated_at = excluded.updated_at`
    );
    const del = db.prepare(
      `DELETE FROM user_node_telegram_alerts
       WHERE username_lower = ? AND node_id = ? AND alert_type = ?`
    );
    for (const delta of deltas) {
      const existingMap = readExistingNodeAlertModes(db, usernameLower, delta.nodeId);
      const resetDeliveryKeys: TelegramNodeAlertKey[] = [];
      const downgradedToAlertKeys: TelegramNodeAlertKey[] = [];
      for (const remKey of delta.remove) {
        const res = del.run(usernameLower, delta.nodeId, remKey);
        if (Number(res.changes) > 0) resetDeliveryKeys.push(remKey);
      }
      for (const [key, mode] of delta.set) {
        const validatedMode = parseAlertModeOrThrow(mode, key);
        const action = classifyModeTransition(existingMap.get(key), validatedMode);
        upsert.run(usernameLower, delta.nodeId, key, validatedMode, updatedAt);
        if (action === 'reset') resetDeliveryKeys.push(key);
        else if (action === 'downgrade') downgradedToAlertKeys.push(key);
      }
      if (resetDeliveryKeys.length > 0 || downgradedToAlertKeys.length > 0) {
        transitionsByNode.set(delta.nodeId, { resetDeliveryKeys, downgradedToAlertKeys });
        deleteDeliveryForNodeAlertTypes(db, usernameLower, delta.nodeId, resetDeliveryKeys);
      }
    }
    const netTotal = countUserSubscriptions(db, usernameLower);
    if (netTotal > TELEGRAM_LIMITS.maxSubsPerUser) {
      throw new Error(
        `Subscription limit exceeded (${String(netTotal)} > ${String(TELEGRAM_LIMITS.maxSubsPerUser)})`
      );
    }
    db.exec('COMMIT');
    return transitionsByNode;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function clearInvalidatedDeliveryState(
  db: Database,
  usernameLower: string,
  enabled: boolean,
  disabledGlobalKeys: ReadonlySet<string>
): void {
  if (!enabled) {
    db.prepare('DELETE FROM telegram_delivery_state WHERE username_lower = ?').run(usernameLower);
    return;
  }
  const del = db.prepare(
    'DELETE FROM telegram_delivery_state WHERE username_lower = ? AND alert_key = ?'
  );
  for (const key of disabledGlobalKeys) {
    del.run(usernameLower, key);
  }
}

export function getAllTelegramDeliveryStates(db: Database): DbTelegramDeliveryState[] {
  const rows = db
    .prepare(`SELECT ${DELIVERY_SELECT_COLS} FROM telegram_delivery_state`)
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapDeliveryRow);
}

export function upsertTelegramDeliveryStates(
  db: Database,
  rows: ReadonlyArray<DbTelegramDeliveryState>
): void {
  if (!rows.length) return;
  const stmt = db.prepare(
    `INSERT INTO telegram_delivery_state (
       username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(username_lower, node_id, alert_key) DO UPDATE SET
       state = excluded.state,
       first_seen_ts = excluded.first_seen_ts,
       last_seen_ts = excluded.last_seen_ts,
       last_sent_ts = excluded.last_sent_ts`
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) {
      stmt.run(
        r.username_lower,
        r.node_id,
        r.alert_key,
        r.state,
        r.first_seen_ts,
        r.last_seen_ts,
        r.last_sent_ts
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function mergeTelegramNodeIdentityInTx(
  db: Database,
  secondaryId: string,
  validTargetId: string
): void {
  db.prepare(
    `INSERT OR IGNORE INTO user_node_telegram_alerts (username_lower, node_id, alert_type, mode, updated_at)
     SELECT username_lower, ?, alert_type, mode, updated_at
     FROM user_node_telegram_alerts
     WHERE node_id = ?`
  ).run(validTargetId, secondaryId);
  db.prepare('DELETE FROM user_node_telegram_alerts WHERE node_id = ?').run(secondaryId);

  db.prepare(
    `INSERT OR IGNORE INTO telegram_delivery_state (
       username_lower, node_id, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts
     )
     SELECT username_lower, ?, alert_key, state, first_seen_ts, last_seen_ts, last_sent_ts
     FROM telegram_delivery_state
     WHERE node_id = ?`
  ).run(validTargetId, secondaryId);
  db.prepare('DELETE FROM telegram_delivery_state WHERE node_id = ?').run(secondaryId);
}

export function deleteTelegramNodeData(db: Database, nodeId: string): void {
  const camKey = `camera:nvr:${nodeId}`;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM user_node_telegram_alerts WHERE node_id = ?').run(nodeId);
    db.prepare('DELETE FROM telegram_delivery_state WHERE node_id = ? OR alert_key = ?').run(
      nodeId,
      camKey
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function pruneTelegramDeliveryState(db: Database, cutoffResolvedTs: number): number {
  const defaultOnPlaceholders = DEFAULT_ON_TELEGRAM_ALERT_KEYS.map(() => '?').join(', ');
  const baseKeyExpr = `CASE
    WHEN instr(telegram_delivery_state.alert_key, ':') > 0
    THEN substr(telegram_delivery_state.alert_key, 1, instr(telegram_delivery_state.alert_key, ':') - 1)
    ELSE telegram_delivery_state.alert_key
  END`;
  const res = db
    .prepare(
      `DELETE FROM telegram_delivery_state
       WHERE (state = 'resolved' AND last_seen_ts < ?)
          OR NOT EXISTS (
            SELECT 1 FROM user_telegram_settings s
            WHERE s.username_lower = telegram_delivery_state.username_lower
              AND s.enabled = 1
          )
          OR (
            alert_key = 'global:new_intruder'
            AND NOT EXISTS (
              SELECT 1 FROM user_telegram_settings s
              WHERE s.username_lower = telegram_delivery_state.username_lower
                AND s.enabled = 1 AND s.notify_new_intruder = 1
            )
          )
          OR (
            alert_key = 'global:ip_conflict'
            AND NOT EXISTS (
              SELECT 1 FROM user_telegram_settings s
              WHERE s.username_lower = telegram_delivery_state.username_lower
                AND s.enabled = 1 AND s.notify_ip_conflict = 1
            )
          )
          OR (
            alert_key = 'global:topology_move'
            AND NOT EXISTS (
              SELECT 1 FROM user_telegram_settings s
              WHERE s.username_lower = telegram_delivery_state.username_lower
                AND s.enabled = 1 AND s.notify_topology_move = 1
            )
          )
          OR (
            alert_key = 'global:security_anomaly'
            AND NOT EXISTS (
              SELECT 1 FROM user_telegram_settings s
              WHERE s.username_lower = telegram_delivery_state.username_lower
                AND s.enabled = 1 AND s.notify_security_anomaly = 1
            )
          )
          OR (
            alert_key NOT IN ('global:new_intruder', 'global:ip_conflict', 'global:topology_move', 'global:security_anomaly')
            AND EXISTS (
              SELECT 1 FROM user_node_telegram_alerts a
              WHERE a.username_lower = telegram_delivery_state.username_lower
                AND a.node_id = telegram_delivery_state.node_id
                AND a.alert_type = ${baseKeyExpr}
                AND a.mode = 'off'
            )
          )
          OR (
            alert_key NOT IN ('global:new_intruder', 'global:ip_conflict', 'global:topology_move', 'global:security_anomaly')
            AND ${baseKeyExpr} NOT IN (${defaultOnPlaceholders})
            AND NOT EXISTS (
              SELECT 1 FROM user_node_telegram_alerts a
              WHERE a.username_lower = telegram_delivery_state.username_lower
                AND a.node_id = telegram_delivery_state.node_id
                AND a.alert_type = ${baseKeyExpr}
                AND a.mode != 'off'
            )
          )`
    )
    .run(cutoffResolvedTs, ...DEFAULT_ON_TELEGRAM_ALERT_KEYS);
  return Number(res.changes);
}
