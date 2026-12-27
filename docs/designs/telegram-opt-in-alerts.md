# Per-User Opt-In Telegram Alerts & Dynamic Alarm Registry

- **Author:** Franco Gastón Pellegrini
- **Status:** Implemented (superseded for auth/whitelist by `SCHEMA_VERSION = 9` — `auth_users` + per-user `viewer` Chat ID whitelist managed in `Settings -> Users`, replacing `AUTH_VIEWER_*` and `TELEGRAM_ACCESS_MODE`)
- **SQLite Schema Version:** `SCHEMA_VERSION = 9` (additive `v2..v8` -> `v9` migration)
- **Date:** 2026-12-26

> **UI Language Note:** Repository code, comments, HTTP keys, and this design document are in English (`documentation.language: 'en'`). User-facing UI labels rendered inside `snmp-bridge` are in Spanish (quoted inline inside backticks below verbatim).

---

## Overview

This design connects `snmp-bridge` to the official Telegram Bot API using environment-configured bot credentials (one global bot plus an optional default channel) so every authenticated user (`admin` and `viewer`) can configure opt-in Telegram notifications for their own account. All alerts are **OFF by default**, driven by a single **Dynamic Alarm Registry** (`alertRegistry.ts` under `src/shared/`) with zero duplicated hardcoded lists across shared contracts, server validation, UI checkboxes, or message formatting.

### Core Design Decisions

1. **Dynamic Alarm Registry (`alertRegistry.ts` under `src/shared/`)**: Every alarm category is declared once in `ALERT_CATEGORY_REGISTRY`. `AlertCategory`, `ALERT_CATEGORY_META`, `TelegramNodeAlertKey`, runtime guards, UI checkboxes, bulk editor toggles, and exhaustive TypeScript format maps (`satisfies Record<TelegramNodeAlertKey, string>`) all derive directly from that registry. Adding a new alarm updates Telegram automatically and fails compilation if formatting metadata is omitted.
2. **Shared Alert Evaluation SSoT (`nodeAlerts.ts` under `src/shared/`)**: Extract `getNodeAlerts()` from `src/ui/` into `src/shared/` and replace `wifi_weak_rssi: number` with a descending `wifi_rssi: ThresholdPair` (`warn: -80`, `crit: -85`), ensuring every metric alert delivered to Telegram matches UI evaluation strictly.
3. **Per-Node Collapsible Section + Bulk Account Editor**: Every authenticated user gets a collapsed, OFF-by-default Telegram section in each node's detail drawer and a dedicated `Telegram` sub-tab inside Settings with search/kind/status filters, tri-state master selection, delta-mode bulk editing, and explicit Save/Discard buttons.
4. **Anti-Spam & Anti-Cascade**: Silent startup baseline (`state = 'baseline'`), post-crash reconciliation of un-ACKed rows, `60s` configurable hold-down, per-`signalKey` hysteresis, transitive parent-child suppression (excluding `wan` links), collector-health & per-printer failure freeze rules, `15s` batching per `(usernameLower, chatId, threadId)`, strict Telegram rate limits, and HTTP `200` ACK stamping.
5. **No `location` Field Yet**: Manual/SNMP `location` is intentionally deferred until that concept is designed separately. `formatTelegramEventHtml()` accepts optional `location?: string | null` and omits the line while `null`.
6. **Authorized Emoji Exception**: `scripts/auditors/validate_no_emoji.ts` receives a narrow single-file exemption solely for `telegramFormat.ts` (under `src/server/`) so Telegram chat messages may include emojis while keeping `src/ui/` and the rest of `src/` strictly Font Awesome Free inline SVGs.

---

## Alternatives Considered

1. **In-process evaluator on SQLite (chosen)** vs. outgoing webhook to Alertmanager/n8n: keeps the single-container, zero-extra-service deployment (`compose.yaml`, `256m` RAM) self-contained.
2. **One global `.env` bot + per-user `chat_id` in SQLite (chosen)** vs. per-user `bot_token` stored in SQLite: avoids storing bot secrets at rest and matches the project's `.env`-only credential model.
3. **Dynamic registry in `alertRegistry.ts` (under `src/shared/`) + compile-time checks (chosen)** vs. fixed SQL `CHECK (alert_type IN (...))`: new alarm categories appear across UI, API, SQLite, and evaluator with zero schema migrations and compile-time exhaustiveness.

---

## Non-Goals & Operational Limits (v1)

- No incoming Telegram webhooks or interactive bot commands (`/status`, `/mute`).
- No `location` column or SNMP `sysLocation` collection yet (`location?: string | null` omitted when `null`).
- No quiet hours or multiple simultaneous destinations per user in v1.
- Operational limits:
  - `MAX_SUBSCRIPTIONS_PER_USER = 5_000`
  - `MAX_BULK_NODE_IDS = 500`
  - `MAX_QUEUE_GLOBAL = 200`
  - `MAX_QUEUE_PER_USER = 50`
  - `TEST_RATE_LIMIT = 5` requests per `60s` per user
  - `MAX_FIELD_CHARS = 256` per plain-text field before HTML escaping
  - Telegram message length ceiling `4096` characters (chunked strictly between event blocks)

---

## Risks & Mitigations

| Risk                                                           | Impact                                  | Mitigation                                                                                                                                                                                                                                                                                                                                                       | Accepted v1 Trade-Off                                   |
| :------------------------------------------------------------- | :-------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------ |
| `TELEGRAM_BOT_TOKEN` leak via URL in logs/errors               | Full bot compromise                     | `redactTelegramSecrets()` applied to URLs, messages, and `err.cause`; token never stored in SQLite, snapshots, or HTTP responses                                                                                                                                                                                                                                 | Rotating the bot token requires container restart       |
| RBAC escalation / anonymous write (`AUTH_PUBLIC_VIEWER`)       | Unauthorized alert writes or SQLite DoS | `/topology/me/telegram*` requires `resolved !== null`; `viewer` destination fields blocked (`403`); `5_000` subscription cap and `50`/user queue cap with `admin` priority                                                                                                                                                                                       | Maximum 2 `.env` accounts in current auth architecture  |
| Alert storms (startup, parent switch/collector drop, flapping) | Spam and HTTP `429`                     | Silent baseline (`state = 'baseline'`), post-crash reconciliation, `60s` hold-down, per-`signalKey` hysteresis, transitive parent-child suppression (excluding `wan`), `CollectorHealthSnapshot` (including `failingPrinterNodeIds`), metric freeze when offline/stale, `15s` batching, and rate limiting (`20/min` group/channel, `1/s` private, `25/s` global) | Minimum delivery latency is `holdDownSec + <=15s` batch |
| Permanent `400`/`403` retry loops or `SIGTERM` mid-batch       | API hammering/bans or DB close race     | `onDeliveryDropped` moves un-ACKed persistent `sent` rows to `'baseline'` (halting retries and phantom recovery) + `600s` per-destination circuit-breaker; bounded `<= 2s` flush in `waitForTelegramStop()` awaited before `db.close()`                                                                                                                          | Best-effort delivery (dropped after 3 retries)          |
| SQLite WAL contention (`node:sqlite` + `historyWorker`)        | Event-loop stalls every `30s`           | Write-through RAM cache in `telegramEvaluator` (zero `SELECT` on poll) + single `BEGIN IMMEDIATE` delta transaction per poll                                                                                                                                                                                                                                     | Requires explicit cache sync hooks on every mutation    |

---

## Phase 1 — `src/shared/` (Dynamic Registry, Critical `wifi_rssi`, SSoT Alert Engine & Contracts)

### `[NEW]` `deviceKindResolver.ts` (under `src/shared/`)

- Extract `resolveDeviceKind(node)` and its pure regex/vendor lookup tables from `src/ui/deviceIcons.ts` (zero DOM imports).
- Export canonical `AlertIconKey` and `ALERT_ICON_KEYS`.

### `[NEW]` `alertLabels.ts` (under `src/shared/`)

- Extract pure DOM-free formatters from `src/ui/detailLabels.ts`: `humanizeFallback`, `DISK_STATUS_LABELS`, `SMART_STATUS_LABELS`, `formatIpConflictReason`, `formatIpConflictText`, `formatDiskStatus`, `formatSmartStatus`, `formatPrinterErrorFlag`, and `formatPrinterInkColor`.
- Update `src/ui/detailLabels.ts` to import them directly (no duplication).

### `[MODIFY]` `src/shared/thresholds.ts`

- Replace `wifi_weak_rssi: number` with descending `wifi_rssi: ThresholdPair`:
  - `DEFAULT_THRESHOLDS.global.wifi_rssi = { warn: -80, crit: -85 }`
  - `METRIC_BOUNDS.wifi_rssi = { min: -120, max: 0 }` validated with `validateDescendingPair()` (`warn > crit`).
- Update `ALL_METRICS`, `METRIC_APPLICABILITY_BY_KIND`, `resolveThresholdsForKind()`, `validateMetricValue()`, and `validateThresholdsConfig()`.
- Move `evalFanStatus()` and `FanStatus` from `src/ui/metricThresholds.ts` into `src/shared/thresholds.ts`.

### `[NEW]` `alertRegistry.ts` (under `src/shared/`)

- Declare `ALERT_CATEGORY_REGISTRY` (`as const`), where each entry specifies:
  - `id`
  - `icon: AlertIconKey`
  - `label` (Spanish UI label)
  - `telegramLabel` (Spanish Telegram toggle label)
  - `telegramScope: 'node' | 'connectivity' | 'global'`
  - `telegramMinLevel: AlertLevel` (`'warn'` for `'camera'` so NVR dropped cameras alert while keeping amber UI severity; `'crit'` for all other node categories)
  - `appliesToNode(node: TopologyNode, kind: DeviceKind): boolean`
- Scope assignments:
  - `'offline'` -> `telegramScope: 'connectivity'` (split into `disconnect` and `connect`)
  - `'intruder'` -> `telegramScope: 'global'` (handled by `new_intruder`)
  - `'ip_conflict'`, `'temp'`, `'disk'`, `'cpu'`, `'mem'`, `'fan'`, `'camera'`, `'wifi'`, `'printer'` -> `telegramScope: 'node'`
- Derive dynamically:
  - `AlertCategory` & `ALERT_CATEGORY_META`
  - `TELEGRAM_CONNECTIVITY_EVENTS` (`disconnect`, `connect`)
  - `TELEGRAM_NODE_ALERT_REGISTRY` (11 keys: `disconnect`, `connect`, `ip_conflict`, `temp`, `disk`, `cpu`, `mem`, `fan`, `camera`, `wifi`, `printer`)
  - `TelegramNodeAlertKey` & `isTelegramNodeAlertKey()`
  - `TELEGRAM_GLOBAL_EVENT_REGISTRY` (`new_intruder`, `topology_move`)
  - `TelegramGlobalEventKey` & `isTelegramGlobalEventKey()`
- Exact `appliesToNode(node, kind)` table (primary check uses `DeviceKind` + `node.type` so `offline_retained` nodes keep their toggles, unioned with live telemetry):
  - `disconnect` / `connect`: `node.type !== 'hub'`
  - `ip_conflict`: `node.type !== 'hub' && node.type !== 'wan'`
  - `camera`: `node.type === 'nvr'` (individual cameras use `disconnect` / `connect`)
  - `printer`: `kind === 'printer' || ('printer' in node && Boolean(node.printer))`
  - `wifi`: `node.type === 'wifi_client' || (node.type === 'host' && (node.rssi != null || METRIC_APPLICABILITY_BY_KIND[kind].includes('wifi_rssi')))`
  - `temp`: `METRIC_APPLICABILITY_BY_KIND[kind].includes('temp') || METRIC_APPLICABILITY_BY_KIND[kind].includes('hdd_temp')`
  - `disk`: `METRIC_APPLICABILITY_BY_KIND[kind].includes('disk') || METRIC_APPLICABILITY_BY_KIND[kind].includes('hdd_temp') || node.type === 'nvr'`
  - `cpu` / `mem` / `fan`: `METRIC_APPLICABILITY_BY_KIND[kind].includes(key)`
- `getApplicableTelegramAlerts(node, existingKeys?)`: returns `[]` for `hub`; otherwise returns applicable descriptors unioned with any `existingKeys` already subscribed on that node (prevents losing subscriptions when editing offline nodes).

### `[NEW]` `nodeAlerts.ts` (under `src/shared/`) & `[DELETE]` old UI `nodeAlerts.ts`

- Move `getNodeAlerts()`, `AlertLevel`, and `NodeAlert` into `nodeAlerts.ts` under `src/shared/` (zero backward-compatible re-exports).
- Add required `readonly signalKey: string` to `NodeAlert`:
  - `cpu`, `mem`, `temp:cpu`, `temp:hdd`, `disk:space`, `disk:health`, `disk:smart:${d.id}`, `disk:reallocated:${d.id}`, `fan`, `wifi`, `ip_conflict:${c.ip}`, `camera:dropped`, `camera:nvr`, `printer:ink:${s.color}` (`s.color !== 'other'`), `printer:supply:${s.key}` (`s.color === 'other'`), `printer:receptacle:${s.key}`, `printer:flag:${flag}`, `printer:cover`, `printer:table:${entry.index}`, `offline`, `offline:stale`, `intruder`.
- Evaluate `wifi_rssi` on `node.type === 'wifi_client' || (node.type === 'host' && node.rssi != null)` guarded by `node.band !== 'wired' && node.rssi !== 0`:
  - `rssi <= th.wifi_rssi.crit` -> `level: 'crit'` (`Señal crítica (${rssi} dBm)`)
  - else `rssi <= th.wifi_rssi.warn` -> `level: 'warn'` (`Señal débil (${rssi} dBm)`)
- Add `resolveConnectivityState(node): ConnectivityState` (`'online' | 'offline' | 'stale' | 'inactive'`):
  - For `node.type === 'camera'`: `status === 'up'` -> `'online'`; else if `dropped === true || alert_mode === 'critical'` -> `'offline'`; else -> `'inactive'` (unused/never-online NVR channel; excluded from disappeared-node `disconnect`, and `'inactive' -> 'online'` fires `connect`).
  - For all other nodes: `status === 'down' || source === 'offline_retained' || source === 'critical_retained' || (alert_mode === 'critical' && status === 'arp')` -> `'offline'`; `status === 'stale'` -> `'stale'`; else -> `'online'`.
- Update all direct importers (`9` for `nodeAlerts`, `10` for `deviceIcons`, `5` for `detailLabels`).

### `[NEW]` `telegram.ts` (under `src/shared/`)

- `TELEGRAM_CHAT_ID_RE = /^-?[1-9][0-9]{4,19}$|^@[A-Za-z](?!.*__)[A-Za-z0-9_]{3,30}[A-Za-z0-9]$/`
- `TELEGRAM_LIMITS`:
  - `cooldownMinViewer: 60`
  - `cooldownMinAdmin: 0`
  - `cooldownMax: 86_400`
  - `threadIdMin: 1`
  - `threadIdMax: 2_147_483_647`
  - `maxBulkNodes: 500`
  - `maxSubsPerUser: 5_000`
- Canonical helper `resolveEffectiveCooldownSec(dbCooldownSec: number | null, envDefaultSec: number, role: AuthRole): number`:
  - Returns `Math.max(role === 'admin' ? TELEGRAM_LIMITS.cooldownMinAdmin : TELEGRAM_LIMITS.cooldownMinViewer, dbCooldownSec ?? envDefaultSec)`.
  - Prevents a `.env` value of `TELEGRAM_COOLDOWN_SECONDS < 60` from breaking `viewer` updates with `400`. Used in `GET`, `PUT` (when `cooldown_sec` is omitted/`null`), and `telegramEvaluator`. Explicit numeric values `< min_cooldown_sec` still fail with `400`.
- Exact DTO interfaces (using `readonly ok: boolean` for `@francogp/domain-type(no-boolean-literal-annotation)`):

```ts
export interface TelegramBotPublicStatus {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly bot_username: string | null;
  readonly default_channel_configured: boolean;
  readonly hold_down_sec: number;
  readonly default_cooldown_sec: number;
  readonly last_error: string | null;
}

export interface UserTelegramSettings {
  readonly enabled: boolean;
  readonly chat_id: string | null;
  readonly thread_id: number | null;
  readonly use_default_channel: boolean;
  readonly notify_recovery: boolean;
  readonly notify_new_intruder: boolean;
  readonly notify_topology_move: boolean;
  readonly cooldown_sec: number;
}

export interface TelegramMePayload {
  readonly bot: TelegramBotPublicStatus;
  readonly can_use_default_channel: boolean;
  readonly min_cooldown_sec: number;
  readonly settings: UserTelegramSettings;
  readonly subscriptions: Readonly<Record<string, readonly TelegramNodeAlertKey[]>>;
}

export interface UserTelegramSettingsPatch {
  readonly enabled?: boolean;
  readonly chat_id?: string | null;
  readonly thread_id?: number | null;
  readonly use_default_channel?: boolean;
  readonly notify_recovery?: boolean;
  readonly notify_new_intruder?: boolean;
  readonly notify_topology_move?: boolean;
  readonly cooldown_sec?: number | null;
}

export interface TelegramTestBody {
  readonly chat_id?: string | null;
  readonly thread_id?: number | null;
  readonly use_default_channel?: boolean;
}

export interface TelegramTestResult {
  readonly ok: boolean;
}

export interface NodeTelegramAlertsBody {
  readonly id: string;
  readonly alerts: readonly TelegramNodeAlertKey[];
}

export interface BulkTelegramBody {
  readonly node_ids: readonly string[];
  readonly enable: readonly TelegramNodeAlertKey[];
  readonly disable: readonly TelegramNodeAlertKey[];
}

export interface TelegramNotificationEvent {
  readonly deliverySeq: number;
  readonly usernameLower: string;
  readonly role: AuthRole;
  readonly chatId: string;
  readonly threadId: number | null;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly alertKey: string;
  readonly iconKey: TelegramNodeAlertKey | TelegramGlobalEventKey;
  readonly isRecovery: boolean;
  readonly reason: string;
  readonly location?: string | null;
  readonly ts: number;
}
```

- Merge & draft rules:
  - `PUT /topology/me/telegram` applies a **partial merge** over the current row (defaults when absent: `enabled: false`, `chat_id: null`, `thread_id: null`, `use_default_channel: false`, `notify_recovery: true`, `notify_new_intruder: false`, `notify_topology_move: false`, `cooldown_sec` via `resolveEffectiveCooldownSec`).
  - `chat_id: ""` or `null` clears `chat_id`; `thread_id: null` clears `thread_id`; `cooldown_sec: null` stores `NULL` in SQLite (inherits `.env` default clamped by role).
  - When `effectiveUseDefaultChannel === true`: reject `403` if `role !== 'admin'`; reject `400` if `!default_channel_configured && (effectiveEnabled === true || patch.use_default_channel === true)` (so `{ enabled: false }` still succeeds if `.env` removes the default channel later); reject `400` if the patch supplies `thread_id != null`; preserve saved personal `chat_id` in DB; resolve `(chatId, threadId)` from `.env`.
  - When `effectiveUseDefaultChannel === false`: reject `400` if `chat_id` is a positive numeric private chat ID with `thread_id != null`.
  - Reject `400` if `effectiveEnabled === true` with no effective destination.
  - `POST /topology/me/telegram/test` is permitted even when `enabled === false`. If the body includes `chat_id` without `use_default_channel`, assume `use_default_channel = false`; if no overrides are sent, inherit saved settings and re-validate `effectiveUseDefaultChannel && role !== 'admin'` -> `403`.
- Runtime type guard: `isTelegramMePayload(raw: unknown): raw is TelegramMePayload`.

---

## Phase 2 — `src/server/` (`.env`, `httpPostJson`, SQLite `SCHEMA_VERSION = 8`, later bumped to `9`)

### `[MODIFY]` `src/server/config.ts` & `.env.example`

- Add `resolveTelegramSettings(env)`:
  - `TELEGRAM_ENABLED` (default `false`)
  - `TELEGRAM_BOT_TOKEN` (`^[0-9]{6,15}:[A-Za-z0-9_-]{20,80}$`)
  - `TELEGRAM_TIMEOUT_SECONDS` (default `10`, range `2..60`)
  - `TELEGRAM_HOLD_DOWN_SECONDS` (default `60`, range `0..3600`)
  - `TELEGRAM_COOLDOWN_SECONDS` (default `300`, range `0..86400`)
- Fail loudly on any non-empty malformed value even when `TELEGRAM_ENABLED=false`. Fail loudly if `TELEGRAM_ENABLED=true` without a valid token.

### `[MODIFY]` `src/server/httpClient.ts`

- Add optional `readonly signal?: AbortSignal` to `HttpClientOptions`, combined with the internal timeout signal via `AbortSignal.any([controller.signal, options.signal])`.
- Add `httpPostJson(url, body, options, headers)` using `verifyTls: true`, `redirect: 'manual'`, and `maxBytes = 65_536`.

### `[MODIFY]` `src/server/db.ts` & `[NEW]` `telegramDb.ts` (under `src/server/`)

- Original Telegram migration bumped `SCHEMA_VERSION = 8`, adding `const SCHEMA_V7 = 7;` (subsequently superseded by `SCHEMA_VERSION = 9` for `auth_users` and unconditional `401` on unauthenticated `/topology/me/telegram*`).
- Update `initializeOrResetSchema()` and `runAdditiveMigration()` to accept `storedVersion: 2 | 3 | 4 | 5 | 6 | 7`, chaining `if (storedVersion < SCHEMA_V7) migrateV6ToV7(db); if (storedVersion < SCHEMA_VERSION) migrateV7ToV8(db);`.
- Add the 3 new tables to `DROP_ALL_TABLES_SQL`.
- `migrateV7ToV8(db)` executes inside `runAdditiveMigration()`'s existing `BEGIN IMMEDIATE` transaction (never opens a nested transaction):
  - `migrateWifiRssiValue(rawWarn)`: assert `typeof rawWarn === 'number' && Number.isFinite(rawWarn)` (fail loudly on corrupt JSON); `const warn = Math.max(-119, Math.min(0, rawWarn)); const crit = Math.max(-120, warn - 5); return { warn, crit };`.
  - Migrate both `cfg.global` and every plain object entry in `cfg.by_kind` (delete `wifi_weak_rssi`, set `wifi_rssi`, backfill `DEFAULT_THRESHOLDS.global.wifi_rssi` if absent on `global`).
- Add `db.getCameraHistory(): Map<string, CameraHistoryEntry>` and delegate `db.updateAndGetCameraHistory(nowTs, cameras)` reads (including the `cameras.length === 0` branch) to `this.getCameraHistory()` so transient empty camera responses never wipe `this.cameraHistory`.
- Exact SQLite DDL (explicit column lists in all queries, zero `SELECT *`, `MAX_SUBSCRIPTIONS_PER_USER` checked atomically inside `BEGIN IMMEDIATE`):

```sql
CREATE TABLE IF NOT EXISTS user_telegram_settings (
  username_lower TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  chat_id TEXT,
  thread_id INTEGER CHECK (thread_id IS NULL OR thread_id >= 1),
  use_default_channel INTEGER NOT NULL DEFAULT 0 CHECK (use_default_channel IN (0, 1)),
  notify_recovery INTEGER NOT NULL DEFAULT 1 CHECK (notify_recovery IN (0, 1)),
  notify_new_intruder INTEGER NOT NULL DEFAULT 0 CHECK (notify_new_intruder IN (0, 1)),
  notify_topology_move INTEGER NOT NULL DEFAULT 0 CHECK (notify_topology_move IN (0, 1)),
  cooldown_sec INTEGER CHECK (cooldown_sec IS NULL OR (cooldown_sec >= 0 AND cooldown_sec <= 86400)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_node_telegram_alerts (
  username_lower TEXT NOT NULL,
  node_id TEXT NOT NULL,
  alert_type TEXT NOT NULL CHECK (LENGTH(TRIM(alert_type)) > 0),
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
```

- Canonical `alert_key -> alert_type` mapping (shared across pruning and unsubscribe cleanup):
  - `'global:new_intruder'` -> active iff `user_telegram_settings.enabled = 1 AND notify_new_intruder = 1`.
  - `'global:topology_move'` -> active iff `user_telegram_settings.enabled = 1 AND notify_topology_move = 1`.
  - All node keys -> `baseType = CASE WHEN instr(alert_key, ':') > 0 THEN substr(alert_key, 1, instr(alert_key, ':') - 1) ELSE alert_key END`, active iff `user_telegram_settings.enabled = 1` and `(username_lower, node_id, baseType)` exists in `user_node_telegram_alerts`.
- Lifecycle hooks:
  - `linkNodeIdentityWithMerge()`: inside the same `BEGIN IMMEDIATE`, run `INSERT OR IGNORE ... SELECT` from `secondaryId` into `validTargetId`, then `DELETE` `secondaryId` from `user_node_telegram_alerts` and `telegram_delivery_state`.
  - `deleteTelegramNodeData(nodeId)`: delete rows with `node_id = nodeId` from both tables **and** rows in `telegram_delivery_state` where `alert_key = 'camera:nvr:' || nodeId`. Called from `BridgeState.deleteNode(nodeId)`.
  - `pruneTelegramDeliveryState(cutoffResolvedTs)`: called from `executeDailyCleanup()`, pruning **only** `telegram_delivery_state` (`state = 'resolved' AND last_seen_ts < cutoffResolvedTs` with TTL `30 * 86_400 s` plus rows lacking an active subscription/global toggle via `baseType`). Never deletes `user_node_telegram_alerts` or `user_telegram_settings`.

---

## Phase 3 — Telegram Engine & Routes

### `[NEW]` `telegramFormat.ts` (under `src/server/`, Sole File Exempted in `validate_no_emoji.ts`)

- `escapeTelegramHtml(text)` escaping `&`, `<`, `>`.
- Truncate plain-text fields to `MAX_FIELD_CHARS = 256` **before** HTML escaping/wrapping.
- `TELEGRAM_ALERT_EMOJI satisfies Record<TelegramNodeAlertKey, string>` and `TELEGRAM_GLOBAL_EVENT_EMOJI satisfies Record<TelegramGlobalEventKey, string>`.
- `formatTelegramEventHtml(event)` (optional `location?: string | null` omitted when `null`).
- `formatTelegramBatchHtml(events, siteName): string[]` chunking strictly between complete event blocks (`<= 4096` chars).

### `[NEW]` `telegramClient.ts` (under `src/server/`)

- `redactTelegramSecrets(text, token)`: replaces `/bot[0-9]+:[A-Za-z0-9_-]+/g` with `/bot[REDACTED]` and strips literal token occurrences from every log, error message, and `err.cause`.
- Fixed origin `https://api.telegram.org`; `sendMessage` always sends `parse_mode: 'HTML'` and `link_preview_options: { is_disabled: true }`; injectable queue limits (`maxQueueGlobal = 200`, `maxQueuePerUser = 50`).
- `getMe()`: single-flight with TTL cache (`600s` success, `60s` failure).
- `sendTestMessage(...)`: bypasses `15s` batching for immediate response; returns sanitized Spanish error hints; successful test clears the `400`/`403` breaker for that destination.
- Batching: `15s` window keyed by `(usernameLower, chatId, threadId)` with `.unref()` timers.
- Exact overflow eviction policy:
  - Per-user cap (`50`): evict oldest unsent item for that user.
  - Global cap (`200`): when an `admin` item arrives, evict oldest `viewer` item (falling back to oldest item if all are `admin`); when a `viewer` item arrives, evict oldest `viewer` item (or drop incoming if all `200` are `admin`).
  - Every evicted item invokes `onDeliveryDropped`.
- Rate limiting: per `chatId` (`-` and `@` -> `20 msg/min`; positive numeric -> `1 msg/s`) plus global `25 msg/s` cap.
- HTTP response classification & circuit-breakers:
  - HTTP `200` -> `onDeliveryConfirmed(items, sentTs)`.
  - `400`/`403` -> drop + `lastErrorByUser` + `600s` per-destination `(chatId, threadId)` breaker (cleared on `PUT /topology/me/telegram` or passing `/test`) + `onDeliveryDropped(items)`.
  - `401` -> `300s` global breaker + `onDeliveryDropped(items)`.
  - `429` -> up to `3` retries honoring `parameters.retry_after + 1s`; then `onDeliveryDropped(items)`.
  - `5xx`/network -> up to `3` exponential backoff retries; then `onDeliveryDropped(items)`.
- Cancellation & shutdown:
  - `cancelUnsentAlert(usernameLower, nodeId, alertKey, deliverySeq): boolean`
  - `cancelUserNodeAlertTypes(usernameLower, nodeId, alertTypes: ReadonlySet<TelegramNodeAlertKey>): void` (filters by `baseType(item.alertKey)`)
  - `cancelUserAlertKey(usernameLower, alertKey: string): void`
  - `cancelNode(nodeId)` (cancels `item.nodeId === nodeId || item.alertKey === 'camera:nvr:' + nodeId`)
  - `cancelUser(usernameLower)` & `clearDestinationBreaker(chatId, threadId)`
  - `async stop()`: bounded flush (`<= 2_000 ms`), then aborts external `AbortController` passed into `httpPostJson` and clears timers.

### `[MODIFY]` `src/server/topologyBuilder.ts`, `src/server/topologyNodes.ts`, `src/server/poller.ts`

- Add `cameraHistory?: ReadonlyMap<string, CameraHistoryEntry>` to `TopologyBuildInput` (`topologyBuilder.ts`).
- In `poller.ts`: load `this.cameraHistory = this.db.getCameraHistory()` in `reloadPersistedState()`, update `this.cameraHistory = this.db.updateAndGetCameraHistory(nowTs, data.cameras)` in `collectNvrOnce()`, and pass `cameraHistory: this.cameraHistory` into `buildTopologyPayload({...})`.
- In `appendNvrNodes()` (`topologyNodes.ts`): for each `cam` in `nvr.cameras`, compute `const hist = input.cameraHistory?.get(String(cam.id)); const everOnline = cam.online || Boolean(hist?.ever_online); const dropped = !cam.online && everOnline;`; set `cameras_dropped_count` and `details.cameras` (with `{ ...cam, ever_online: everOnline, dropped }`) on the `nvr` node **before** pushing it, **and** pass `ever_online: everOnline, dropped` on every emitted `CameraNode`.
- `BridgeState` constructs `telegramClient` and `telegramEvaluator` (optional DI for tests) without touching SQLite in the constructor; hydrates inside `reloadPersistedState()` via `telegramEvaluator.hydrateFromDb()` (which reloads only SQLite caches while preserving volatile runtime state during live `forceRefresh()` calls at `poller.ts:1160-1175`). Active accounts are derived from `Settings` (`resolveActiveAccountRoles(this.s)` — no `AuthService` dependency).
- Backward-compatible signature: `public rebuildTopology(nowTsParam?, localArpRowsParam?, reason: RebuildReason = 'mutation'): void` (`'poll' | 'mutation' | 'discovery_progress' | 'wol_probe'`). Run `telegramEvaluator.evaluate(...)` **exclusively** when `reason === 'poll'` (the `8` poll sites: `pollAllOnce`, `collectMetricsOnce`, `discoverHostSnmpv3`, `collectTopoOnce`, `collectWifiOnce`, `collectNvrOnce`, `collectDhcpOnce`, `collectPrintersOnce`, plus final `discoverDevicesOnce()` close; `refreshDeviceIdentities`, discovery progress ticks, `runWolFastProbeTick`, and mutations pass non-`'poll'`).
- Baseline gate ordering:
  - `pollAllOnce()` sets `this.firstPollAllDone = true` **before** calling `this.rebuildTopology(undefined, undefined, 'poll')`.
  - `collectPrintersOnce()` tracks `const wasFirstUnsettled = !this.firstPrinterPollSettled; let rebuilt = false;`, sets **`this.firstPrinterPollSettled = true` before `if (res.changed)`** (so a `res.changed === true` rebuild commits baseline immediately), and in `finally` sets `this.firstPrinterPollSettled = true` and runs `if (wasFirstUnsettled && !rebuilt && !this.stopped) this.rebuildTopology(undefined, undefined, 'poll')`.
  - Gate condition: `firstPollAllDone && (!s.snmpDiscoveryEnabled || initialDiscoveryDone) && (!s.printerEnabled || firstPrinterPollSettled)`.
- `CollectorHealthSnapshot` passed to `evaluate(...)` **after** `syncOfflineTransitions()`:
  - `wifiStale = this.s.tplinkEnabled && (this.wifiData.stale || this.wifiData.last_ok_ts === null)`
  - `nvrStale = this.s.nvrEnabled && (this.nvrData === null || this.nvrLastErr !== null)`
  - `printerStale = this.s.printerEnabled && Boolean(buildPrinterCollectorStatus(...)?.stale)`
  - `failingPrinterNodeIds`: collect `failingIps` (IPs in `this.printerData` with `miss_count > 0` + `[ip, untilSec]` in `this.printerBackoffUntil` with `untilSec > nowTs`), resolve `nodeId` via `n.ip`/`n.all_ips` or `normalizeMac(n.mac) === entry.mac` across `payload.nodes` and `this.lastKnownNodes`, plus `resolveEndpointNodeId(entry.mac, this.nodeIdentities)` when `entry.mac` is present.
  - `failingManagedDeviceIds`: devices in `this.devices.values()` with `miss_count > 0`.
- Lifecycle & shutdown hooks in `poller.ts`:
  - `deleteNode(nodeId)`: `db.deleteTelegramNodeData(nodeId)`, `telegramClient.cancelNode(nodeId)`, `telegramEvaluator.evictNode(nodeId)`.
  - `linkNodeIdentity(targetNodeId, rawMac)`: `telegramClient.cancelNode(secondaryId)`, `telegramEvaluator.handleNodeMerged(secondaryId, targetNodeId)`.
  - `setNodeState(nodeId, saved, alertMode)`: if `alertMode === 'ignored'`, call `telegramClient.cancelNode(nodeId)` and `telegramEvaluator.silenceNode(nodeId)`.
  - `executeDailyCleanup()`: call `db.pruneTelegramDeliveryState(cutoffResolvedTs)` and `telegramEvaluator.reloadDeliveryStateFromDb()`.
  - Keep `public stop(): void` synchronous (starting `this.telegramStopInFlight ??= this.telegramClient?.stop() ?? Promise.resolve()`), expose `public async waitForTelegramStop(): Promise<void>`, and `await state.waitForTelegramStop();` in `src/server/main.ts` `shutdown()` before `db.close()`.

### `[NEW]` `telegramEvaluator.ts` (under `src/server/`)

- Write-through RAM cache: `hydrateFromDb()`, `reloadUserSettings()`, `reloadUserSubscriptions()`, `handleNodeMerged()`, `evictNode()` (also removes `alert_key === 'camera:nvr:' + nodeId`), `silenceNode()` (also silences `alert_key === 'camera:nvr:' + nodeId`), `reloadDeliveryStateFromDb()`. Writes only changed `telegram_delivery_state` rows in one `BEGIN IMMEDIATE` transaction per poll.
- Defense-in-depth RBAC destination resolver: allow `use_default_channel` **only** when `role === 'admin' && defaultChannelConfigured`; otherwise treat user as having no valid destination and skip dispatch.
- Post-crash / baseline reconciliation over SQLite rows:
  - Prior `state === 'sent' && last_sent_ts === null` -> `'baseline'` if still active, else `'resolved'`.
  - Prior `'pending'` -> `'baseline'` if still active, else `'resolved'`.
  - Prior `'sent'` with `last_sent_ts !== null` -> remain `'sent'` if still active (preserving legitimate recovery), else silently `'resolved'`.
  - Newly observed active conditions at baseline -> `'baseline'` (`last_sent_ts = null`).
  - Nodes under degraded collectors at baseline are seeded into `suppressedOfflineIds`.
- Evaluator-owned connectivity & metadata: `lastNodeConnectivity: Map<string, { state: ConnectivityState; offlineSinceTs: number | null; offlineConfirmed: boolean; meta: NodeMetaSnapshot }>`. Any previously `'online'` subscribed node absent from `payload.nodes` on poll `T` (even with `offlineRetentionHours === 0`) is treated immediately as `'offline'` using `offlineNodes` / `lastNodeConnectivity.meta`, freezing its metrics.
- Anti-cascade graph (excluding `wan`, multi-parent): `parentsByTarget: Map<string, string[]>` built from `payload.links` excluding any link whose `source` has `type === 'wan'`, plus fallback `offlineNodes.parent_id` / `lastNodeConnectivity.meta.parentId` (ignoring `synthetic: true`, cycle-guarded).
- Metric Freeze rule: while `resolveConnectivityState(node) !== 'online'` or the owning collector is degraded (`wifi` -> `wifiStale`, `camera` -> `nvrStale`, `printer` -> `printerStale || failingPrinterNodeIds.has(nodeId)`, managed -> `failingManagedDeviceIds.has(nodeId)`), cancel `'pending'` silently and freeze `'sent'`/`'baseline'` without emitting false recovery.
- `signalKey` deduplication & NVR `camera`: collapse `getNodeAlerts(node)` into `Map<string, NodeAlert>` keyed by `signalKey` (preferring `'crit'` over `'warn'`). For `nvr` nodes, skip aggregate `signalKey === 'camera:nvr'` and emit per-camera `camera:nvr:${camNode.id}` for cameras with `dropped === true && camNode.alert_mode !== 'ignored' && nodeOverrides.get(camNode.id)?.alert_mode !== 'ignored'`; resolve silently any existing `camera:nvr:<camId>` row whose camera is now ignored.
- `alert_mode === 'ignored'`: checked on both `node?.alert_mode` and `nodeOverrides.get(nodeId)?.alert_mode`. Suppresses all alerts and resolves silently.
- Deterministic state machine with `deliverySeq`:
  - Persistent keys (`metrics`, `disconnect`, `camera:nvr:<id>`, `global:new_intruder`):
    - `none`/`resolved` + trigger -> `sent` (`last_sent_ts = null`, new `deliverySeq`) if `holdDownSec === 0` and cooldown expired (`resolveEffectiveCooldownSec`), else `pending`.
    - `pending` + trigger past hold-down & cooldown -> `sent` + enqueue; `sent`/`baseline` + trigger -> hold without re-sending.
    - `pending` + (`warn` for `crit` metrics | `ok` | `suppressed`) -> silent `resolved`.
    - `sent`/`baseline` + `warn` (for `crit` metrics) -> hold (hysteresis).
    - `baseline` + `ok` -> silent `resolved`.
    - `sent` + `ok`: if `last_sent_ts === null`, call `cancelUnsentAlert(...)`: canceled before HTTP -> silent `resolved`; HTTP already in flight -> set `pendingRecoveryOnAck` in RAM so `onDeliveryConfirmed` emits recovery after HTTP `200`. If `last_sent_ts !== null` -> `resolved` (keep `last_sent_ts`) and emit recovery if `notify_recovery === true` (never for `global:new_intruder`, and skip recovery for `disconnect` when `connect` is also subscribed on that node).
    - `onDeliveryConfirmed(items, sentTs)` (guarded by `deliverySeq`, RAM + SQLite write-through): for `isRecovery === false`, stamp `last_sent_ts = sentTs` (never reopening `'resolved'` rows); flush `pendingRecoveryOnAck` if set.
    - `onDeliveryDropped(items)` (guarded by `deliverySeq`, ignores `isRecovery === true`, RAM + SQLite write-through): move persistent `state === 'sent' && last_sent_ts === null` rows to `'baseline'` (stops `400`/`403` retry loops and phantom recoveries).
  - Connectivity `'stale'` & `connect`: `'stale'` freezes and never triggers `disconnect` or `connect`. `offlineConfirmed` becomes `true` only on baseline offline, `disconnect` reaching `'sent'`, or continuous unsuppressed `'offline'` for `>= holdDownSec`. `connect` fires only on `offlineConfirmed -> 'online'` or `'inactive' -> 'online'` (`holdDownSec = 0`, subject to `cooldown_sec`), moves to `'resolved'` (`onDeliveryConfirmed` stamps `last_sent_ts`), and updates `lastNodeConnectivity` to `'online'`.
  - `global:topology_move` (instant transition, no recovery): evaluated only when `status === 'up'`, `!link.synthetic`, `!link.anchored`, live `source` (not `'arp'`, `'arp_fallback'`, `'offline_retained'`, `'critical_retained'`, or `'arp+*'`), excluding `source.type === 'wan'` and `target.type === 'wan' | 'hub' | 'camera'`. Traverse `hub` taking `normalizedPortLabel` from `realParent -> hub` (`.trim().toLowerCase()`, skipping unlabeled wired links or `isRouterFallbackLinkLabel(link.label)`). Wi-Fi links (`band` in `2.4G`/`5G`/`6G`/`backhaul` or `type === 'wifi_client'`) fingerprint as `ap:${parentId}`. Baseline and first observation seed `confirmedAttachment` silently; requires `holdDownSec` and `>= 2` stable polls; updates `confirmedAttachment` and transitions to `'resolved'` after emission.

### `[NEW]` `telegramRoutes.ts` (under `src/server/`) & `[MODIFY]` `src/server/main.ts`

- Zero circular imports: `main.ts` passes `{ sendJson, readRawJsonBody, passesJsonCsrfGates }` via route context object.
- Mounted before the `role !== 'admin'` gate. `resolved === null` -> `403` when `publicViewerEnabled`, `401` otherwise. Unsupported methods -> `405`. `passesJsonCsrfGates` only on `PUT`/`POST`. Normalize `usernameLower = resolved.session.username.trim().toLowerCase()`.
- Post-mutation sync sequences:
  - `PUT /topology/me/telegram`: save settings and delete invalidated `telegram_delivery_state` rows in one transaction (all rows if `enabled === false`, or disabled `'global:*'` rows); if `enabled === false` or `(effChatId, effThreadId)` changed call `telegramClient.cancelUser(usernameLower)`; for disabled global events call `telegramClient.cancelUserAlertKey(usernameLower, key)`; if effective destination exists call `telegramClient.clearDestinationBreaker(effChatId, effThreadId)`; sync RAM via `telegramEvaluator.reloadUserSettings(usernameLower)` and `telegramEvaluator.reloadDeliveryStateFromDb()`.
  - `PUT /topology/me/telegram/node` & `POST /topology/me/telegram/subscriptions/bulk`: update `user_node_telegram_alerts` and delete unsubscribed `(node_id, baseType)` rows from `telegram_delivery_state` in one transaction; call `telegramClient.cancelUserNodeAlertTypes(usernameLower, nodeId, removedSet)` per affected node; sync RAM via `telegramEvaluator.reloadUserSubscriptions(usernameLower)` and `telegramEvaluator.reloadDeliveryStateFromDb()`.
- HTTP contract table:

| Route                                           | Request                            | `200` Response                        | Error Statuses                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :---------------------------------------------- | :--------------------------------- | :------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /topology/me/telegram`                     | _(none)_                           | `TelegramMePayload`                   | `401`, `403` (anon `public_viewer`), `405`                                                                                                                                                                                                                                                                                                                                                                                         |
| `PUT /topology/me/telegram`                     | `UserTelegramSettingsPatch`        | `TelegramMePayload`                   | `400` (unknown keys, `enabled: true` without destination, `use_default_channel: true` without `.env` default when `effectiveEnabled === true \|\| patch.use_default_channel === true` or with `thread_id != null`, `thread_id` on positive private chat, explicit `cooldown_sec` outside `[min_cooldown_sec, 86400]`), `403` (`effectiveUseDefaultChannel && role !== 'admin'`), `415`                                             |
| `POST /topology/me/telegram/test`               | `TelegramTestBody` (`{}` or draft) | `TelegramTestResult` (`{ ok: true }`) | `400`, `403` (`effectiveUseDefaultChannel && role !== 'admin'`), `503` (disabled/unconfigured), `429` (`Retry-After`, `5/60s` evaluated after `400`/`403`/`503`), `502` (`{ detail }` sanitized)                                                                                                                                                                                                                                   |
| `PUT /topology/me/telegram/node`                | `NodeTelegramAlertsBody`           | `TelegramMePayload`                   | `400` (`hub:*`, unknown/inapplicable key unless already subscribed, exceeds `5_000`), `404` (unknown `id` with no prior subscriptions; `alerts: []` allowed for orphan cleanup)                                                                                                                                                                                                                                                    |
| `POST /topology/me/telegram/subscriptions/bulk` | `BulkTelegramBody`                 | `TelegramMePayload`                   | `400` (empty or `> 500` deduplicated `node_ids`, empty `enable`+`disable`, `enable ∩ disable != ∅`, `hub:*`, unknown key, exceeds net `5_000`), `404` (unknown `node_id` when `enable` non-empty; `disable` allows orphan cleanup). Inapplicable `(node_id, key)` pairs in heterogeneous selections are silently skipped using `getApplicableTelegramAlerts(resolvedNode)` (with minimal descriptor fallback from `offlineNodes`). |

---

## Phase 4 — `src/ui/` (Collapsible Node Section, Settings Sub-Tabs, Bulk Editor & SCSS)

### `[MODIFY]` `src/ui/deviceIcons.ts`

- Import `resolveDeviceKind`, `AlertIconKey`, `ALERT_ICON_KEYS` from `deviceKindResolver.ts` (under `src/shared/`).
- Add `'paperPlane'` (`fa-paper-plane` Free Solid v6, `viewBox: '0 0 512 512'`) to `FA_UI_ICONS` and its `satisfies` key union.

### `[MODIFY]` `src/ui/nodeSearch.ts`

- Export `normalizeSearchText` and `buildSearchHaystack` for reuse in `telegramSettingsTab.ts` and `detailPanel.ts`.

### `[NEW]` `telegramApi.ts` (under `src/ui/`)

- Pure HTTP client sending `Content-Type: application/json`, body `'{}'` on `/test`, and validating payloads with `isTelegramMePayload()`.

### `[NEW]` `detailTelegramEditor.ts` (under `src/ui/`) & `[MODIFY]` `src/ui/detailPanel.ts`

- Add 12th slot `.sb-dp-telegram-slot` immediately after `.sb-dp-alerts-slot` (before `.sb-dp-alias-slot`, preserving `.sb-dp-wol-slot` before `.sb-dp-alerts-slot` for `tests/wol-modal.test.ts:165`).
- Mount with in-place `.sync(...)` handle (`DetailTelegramHandle { cleanup, sync, isDirty }`), never `replaceSlot`.
- Call `existing.telegramHandle?.sync(...)` **before** the `if (existing.globalSig === sigs.globalSig) return;` early return inside `updateDetailSession()`.
- Extend session reuse guard at `src/ui/detailPanel.ts:1242` to `existing.nodeId === node.id && existing.readOnly === readOnly && existing.canConfigureTelegram === canConfigureTelegram && existing.username === username`.
- Hidden on `hub` nodes and anonymous sessions; `<button type="button" aria-expanded="false" aria-controls="...">` collapsed by default (first expand triggers lazy `fetchTelegramMe()` if `telegramMePayload === null`); all checkboxes OFF by default with explicit `id`, `name`, and `<label>`; inline notice when `alert_mode === 'ignored'` or destination is unconfigured (with shortcut button to Settings -> Telegram); explicit Save (`Guardar`) and Discard (`Descartar`) buttons (`.sync()` ignores refreshes while `dirty || saving`, even under `forceDetailRefresh = true`).

### `[NEW]` `telegramSettingsTab.ts` (under `src/ui/`), `[MODIFY]` `src/ui/settingsPanel.ts`, `[MODIFY]` `src/ui/plugin.ts`

- `settingsPanel.ts`:
  - Replace `wifi_weak_rssi` with `wifi_rssi` (add to `isDescending` and enforce `-120 <= crit < warn <= 0`).
  - Keep new `SettingsPanelOptions` fields optional (preserving `tests/ui-plugin-interactions.test.ts:274`).
  - Expose `openSubTab('general' | 'telegram')`, `setRole(isAdmin)`, `updateTelegram(payload, nodes, links)`, and `resetTelegramState()` on `SettingsPanelHandle`.
  - Accessible `role="tablist"` sub-tabs: `General y umbrales` (`admin` only, default for `admin`) and `Telegram` (`admin` + `viewer`, default for `viewer`, DOM rendering deferred until `activeTab === 'settings'` to preserve `tests/ui-login-prefs.test.ts:456`).
- `telegramSettingsTab.ts`:
  - Card 1: Bot status + personal account form (`chat_id`, `thread_id`, default-channel toggle for `admin`, recovery toggle, cooldown, 2 global switches `new_intruder` and `topology_move`, test button, save button).
  - Card 2: Bulk device editor with filters (`normalizeSearchText` + `buildSearchHaystack`, `DeviceKind`, `NodeStatus`, active-only toggle, excluding `hub`), tri-state master checkbox, dynamic delta tri-state bar driven by `TELEGRAM_NODE_ALERT_REGISTRY`, and explicit Save/Discard buttons. Every `<input>` and `<select>` carries both `id` and `name`.
- `plugin.ts`:
  - In `applyAuthRoleUi()` (`src/ui/plugin.ts:624-628`): keep `refreshBtn.hidden = !admin`, change only `tabSettings.hidden` and the `sb-settings-open` guard to `!isAuthenticated`, and call `settingsPanel.setRole(admin)`.
  - Single-flight lazy `fetchTelegramMe()` guarded by monotonic `telegramFetchSeq` (triggered only when `isAuthenticated === true` on first open of the `Telegram` sub-tab or first expand of the detail panel Telegram section; discards responses when `seq !== telegramFetchSeq || destroyed || !isAuthenticated`).
  - Shared `syncTelegramViews()` helper re-syncs open `detailPanel` (when `selectedNodeId !== null`) and `settingsPanel.updateTelegram(...)` (when `activeTab === 'settings'`).
  - Full session cleanup (`telegramMePayload = null`, `telegramFetchSeq += 1`, `settingsPanel.resetTelegramState()`, `destroyDetailPanel(detailPanel)`) inside `resetAuthState()`, `logoutBtn`, `onCancelToViewer`, username switch in `enterAppWithSession()`, and `handleForbiddenDowngrade()` whenever `wasAuthenticated && !isAuthenticated` (preserving state only when `session.authenticated === true`).

### `[NEW]` `_telegram.scss` (under `src/ui/styles/`) & `[MODIFY]` `src/ui/styles/topology.scss`

- Add `@use 'telegram';` in `topology.scss`; strictly use `--sb-*` tokens (`allowScopedColors: false`, `maxNestingDepth <= 3`, `>= 36px` touch targets).

---

## Phase 5 — Custom Auditor, Complete File Allowlist & Verification Plan

### `[MODIFY]` `scripts/auditors/validate_no_emoji.ts`

- Inside `scanSourceForEmojis()`, compute `posixFile = normalizePosixPath(file).replace(/^\.\//, '')` and return `[]` if `posixFile` matches the exempted `telegramFormat.ts` path under `src/server/` (POSIX or suffix match).

### Complete Existing-File Allowlist

- **Server:** `src/server/config.ts`, `src/server/httpClient.ts`, `src/server/db.ts`, `src/server/poller.ts`, `src/server/topologyBuilder.ts`, `src/server/topologyNodes.ts`, `src/server/main.ts`
- **Shared:** `src/shared/thresholds.ts`
- **UI:** `src/ui/alertsPanel.ts`, `src/ui/detailFields.ts`, `src/ui/detailFieldExtra.ts`, `src/ui/detailLabels.ts`, `src/ui/detailPanel.ts`, `src/ui/detailTables.ts`, `src/ui/deviceIcons.ts`, `src/ui/gauges.ts`, `src/ui/historyView.ts`, `src/ui/metricThresholds.ts`, `src/ui/nodeSearch.ts`, `src/ui/plugin.ts`, `src/ui/renderer.ts`, `src/ui/rendererCards.ts`, `src/ui/settingsPanel.ts`, `src/ui/styles/topology.scss` (`[DELETE]` old UI `nodeAlerts.ts`)
- **Existing tests:** `tests/db-migration-v4.test.ts`, `tests/db-migration-v7.test.ts`, `tests/server-live-bugfixes.test.ts`, `tests/auth.test.ts`, `tests/port-anchors.test.ts`, `tests/thresholds-and-settings.test.ts`, `tests/node-trust-model.test.ts`, `tests/ip-conflicts.test.ts`, `tests/ui-detail-labels.test.ts`, `tests/ui-printer.test.ts`, `tests/ui-topology.test.ts` (including `signalKey: 'temp:cpu'` at L1639-1646 and `signalKey: 'offline'` at L1869-1878), `tests/ui-login-prefs.test.ts`, `tests/ui-plugin-interactions.test.ts`, `tests/validate_no_emoji.test.ts`, `e2e/auth-and-history.spec.ts` (L54: `#sb-tab-settings` visible for authenticated `viewer` opening `Telegram` with `General y umbrales` hidden, hidden for anonymous `public_viewer`), `e2e/fixtureServer.ts`
- **Auditor & docs (English):** `scripts/auditors/validate_no_emoji.ts`, `scripts/auditors/AGENTS.md`, `src/shared/AGENTS.md`, `src/server/AGENTS.md`, `src/ui/AGENTS.md`, `src/ui/styles/AGENTS.md`, `tests/AGENTS.md`, `e2e/AGENTS.md`, `.env.example`, `README.md`

### New TDD Test Suites (RED Before Implementation per Phase)

1. `shared-alert-registry.test.ts` (planned under `tests/`) — dynamic registry derivation, `wifi_rssi` warn/crit, `resolveConnectivityState`, `appliesToNode` on offline and NVR/camera nodes.
2. `server-telegram-db.test.ts` (planned under `tests/`) — `v7 -> v8` migration (`global` + `by_kind` + `-120` edge), per-user CRUD, atomic bulk delta & cap, `linkNodeIdentityWithMerge` PK safety, `deleteTelegramNodeData` (incl. `camera:nvr:<id>`), safe `pruneTelegramDeliveryState`.
3. `server-telegram-evaluator.test.ts` (planned under `tests/`) — silent baseline (incl. `printerEnabled` with `res.changed = true/false`), post-crash reconciliation, hold-down `60s`, per-`signalKey` hysteresis (`reallocated_sectors` does not block `disk:space`), `ip_conflict` dedup, cooldown (never blocking recovery), `connect` + `disconnect` dedup, transitive anti-cascade excluding `wan` + collector stale + `failingPrinterNodeIds`, disappeared unretained nodes, `alert_mode = 'ignored'` (incl. `camera:nvr:<camId>`), revoked/demoted `.env` users, stateful `global:new_intruder`, instantaneous `global:topology_move`.
4. `server-telegram-client.test.ts` (planned under `tests/`) — HTML escaping + emojis, atomic chunking `<= 4096`, `redactTelegramSecrets` (incl. `err.cause`), rate limits (`-`/`@` `20/min`, private `1/s`, global `25/s`), `429 retry_after`, `400`/`401`/`403`/`5xx` + breakers, per-user queue isolation + `admin` priority, `getMe()` TTL, `cancelUserNodeAlertTypes`, `stop()` bounded flush.
5. `server-telegram-http.test.ts` (planned under `tests/`) — full RBAC (`admin`, authenticated `viewer`, anonymous `AUTH_PUBLIC_VIEWER` -> `403`), CSRF gates, `/test` rate limit & `{ ok: true }`, `400`/`403`/`404`/`429`/`502`/`503`, heterogeneous `POST /bulk` with `offlineNodes`.
6. `ui-telegram.test.ts` (planned under `tests/`, jsdom) — collapsible detail section (`dirty` + `.sync()`, `alert_mode = 'ignored'`, `hub` hidden), `admin`/`viewer` sub-tabs, logout/user-switch/403 cleanup, filters + tri-state + bulk delta Save.
7. `telegram.spec.ts` (planned under `e2e/`, Playwright) — full `admin` and `viewer` flows, mocked test-send, node section save, bulk editor save, and `#id` locators.

### Verification Commands

```powershell
npm run test:coverage
npm run build
npm run test:e2e
npm run auditor:md
```

**Exit Criteria:** 100% tests passing, V8 coverage `>= 85%`, `npm run build` Exit 0 (`auditor:full` 0 errors / 0 new warnings, `Ratchet: OK`, `auditor:post-build` 1/1), `npm run test:e2e` 100% passing, and `npm run auditor:md` clean.
