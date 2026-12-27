# Orthogonal Node State Model (`saved` × `alert_mode` + per-router `detect_intruders`)

- **Author:** Franco Gastón Pellegrini
- **Status:** Approved (5-Round EGM Review Complete)
- **App Target Version:** `v3.0.0` (major SemVer bump due to destructive SQLite schema reset)
- **SQLite Schema Version:** `SCHEMA_VERSION = 2` (stored in `meta.key = 'schema_version'`)
- **Date:** 2026-12-24

> **UI Language Note:** Repository code, comments, HTTP keys, and this design document are in English (`documentation.language: 'en'`). User-facing UI labels rendered inside `snmp-bridge` are in Spanish (quoted inline below verbatim).

---

## Glossary of Repo Terms

- **`OFFLINE_RETENTION_HOURS`**: `.env` integer setting (default `336`, i.e., 14 days) controlling how long unsaved non-critical offline nodes remain in `offline_nodes` before daily pruning.
- **`delete_at_ts`**: optional Unix epoch timestamp (seconds) emitted on offline nodes eligible for auto-deletion (`offline_since_ts + OFFLINE_RETENTION_HOURS * 3600`). Omitted from JSON when a node is online or retained indefinitely (`saved || alert_mode === 'critical'`).
- **`collapseLaaFdbDuplicates()`**: post-assembly pass in `src/server/topologyBuilder.ts` that merges IP-less Wi-Fi 7 MLO / LAA `/40` secondary MAC FDB entries into their primary device node.
- **`enrichHypervisorAndUplinkPorts()`**: post-assembly pass in `src/server/topologyBuilder.ts` that deduplicates secondary SNMP hypervisor NICs and joins distinct uplink ports/names.
- **`meta.runtime_snapshot_v1`**: SQLite `meta` JSON cache of non-secret live topology state restored on startup for warm restarts.
- **Threshold alerts**: hardware/radio health alerts (`temp`, `cpu`, `mem`, `disk`, `fan`, `wifi`, `camera`), distinct from offline-critical alerts (`offline`) and intruder alerts (`intruder`).
- **`snmp-bridge-data`**: named Docker volume mounted at `/app/data` holding `metrics.db` in production/dev containers.
- **`isRetainedState(saved, alertMode)`**: shared helper returning `saved || alertMode === 'critical'`.

---

## Overview

This design replaces the implicit boolean override flags (`critical` and `ignore_alerts` in `node_overrides`) in `snmp-bridge` with an explicit two-axis model plus a per-router intruder detection policy:

- **Trust and retention axis (`saved: boolean`, default `false`):** separates saved devices (never auto-deleted) from newly discovered or ephemeral devices (subject to `OFFLINE_RETENTION_HOURS` and flagged as `Intruso` whenever their nearest ancestor router has `detect_intruders = true`).
- **Monitoring axis (`alert_mode: 'normal' | 'critical' | 'ignored'`, mutually exclusive):** unifies `critical` and `ignore_alerts`, forbidding `saved = false && alert_mode = 'ignored'`.
- **Per-router policy (`detect_intruders: boolean`, default `false`):** each router independently controls whether unsaved nodes under its subtree are flagged as `Intruso`, with no site-specific hardcoding. Requires `saved = true` so a router cannot flag itself.
- **Single offline retention path:** every offline node (ephemeral, `saved`, or `critical`) lives in `offline_nodes`. `isRetainedState(saved, alert_mode)` exempts retained rows from both daily pruning and the `appendRetainedOfflineNodes()` cutoff filter, eliminating the previous dual-table (`node_overrides.last_*` vs `offline_nodes`) drift.
- **Visual representation:** unified split pill in the top-right corner (**Option C**) with an exaggerated halo pulse and breathing card aura (**Animation 1C**), implemented with compositor-only CSS/Sass `@keyframes` (`transform` + `opacity`, `0 KB` extra JS) and a static high-contrast fallback under `prefers-reduced-motion: reduce`.
- **Destructive SQLite reset:** when an older schema (`storedVersion < 2`) is detected, `MetricsDB.open()` drops and recreates all 8 tables in a single transaction. If `storedVersion > 2`, startup fails loudly (`throw new Error(...)`).

---

## The Problem

1. **Hidden coupling in `node_overrides`:** `critical` and `ignore_alerts` are currently stored as two booleans where toggling one wipes the other and clears `last_*` snapshot columns.
2. **No quiet `saved` state:** today the only way to prevent a known device from expiring after `OFFLINE_RETENTION_HOURS` is to mark it `critical`, which emits red alerts whenever the device turns off.
3. **No per-router intruder control:** operators cannot enable strict unknown-device alerting on one router while leaving dynamic-IP routers quiet.
4. **Risk of silently hiding intruders:** `getNodeAlerts()` currently returns `[]` whenever `ignore_alerts` is `true`. Without requiring `saved = true` before allowing `ignored`, an unsaved rogue device could be muted accidentally.
5. **Dual offline-persistence drift:** maintaining offline snapshots in both `node_overrides.last_*` (for `critical`) and `offline_nodes` (for normal offline nodes) duplicates synthesis and pruning rules across two tables.

---

## Goals

- **G1 — Explicit 5-state domain model:** enforce `saved: boolean` × `alert_mode: 'normal' | 'critical' | 'ignored'`, rejecting (`HTTP 400`) and disabling in UI the invalid state `saved = false && alert_mode = 'ignored'`.
- **G2 — Indefinite retention for `saved || alert_mode === 'critical'`:** any node satisfying `isRetainedState(saved, alert_mode)` is never deleted by `pruneExpiredOfflineNodes()`, never filtered out by `cutoff` or `retentionHours <= 0` in `appendRetainedOfflineNodes()`, and omits `delete_at_ts`. When `saved = true && alert_mode !== 'critical'`, it stays in `Caché ARP / Desconectados` with quiet offline styling and no red alert.
- **G3 — Per-router intruder enforcement:** add `detect_intruders: boolean` (default `false`) on `router` nodes (requiring `saved = true`), resolving the nearest ancestor router on the final correlated link graph (`enrichedNodes` + `cleanLinks`) using deterministic BFS with cycle protection.
- **G4 — Critical visibility for `Intruso`:** any real device (`host`, `wifi_client`, `router`, `switch`, `ap`, `nvr`, `camera`, excluding only synthetic `hub` and `wan` containers) with `saved = false` under a router with `detect_intruders = true` emits `level: 'crit'` under category `'intruder'` (label `'Intruso'`) in `alertsPanel.ts` and renders **Option C + Animation 1C**.
- **G5 — Safe destructive SQLite reset:** reset all 8 tables in a single transaction strictly when `storedVersion < SCHEMA_VERSION` (`2`); fail loudly if `storedVersion > SCHEMA_VERSION`.
- **G6 — Race-safe hard delete across all layers:** `DELETE /topology/node` purges the node from `node_overrides`, `offline_nodes`, in-memory maps, and `meta.runtime_snapshot_v1`, guarded by `deletedDuringPoll: Set<string>` so in-flight polls cannot resurrect deleted nodes without dropping unrelated live telemetry.

---

## Non-Goals

- Automatic MAC allowlisting, active network blocking (NAC), or DHCP authorization.
- Backward-compatibility shims or dual-reading legacy `critical` / `ignore_alerts` fields.
- Evaluating synthetic `hub` (ephemeral multi-MAC port bucket) or `wan` (external router uplink) nodes as `Intruso`.
- Changing `OFFLINE_RETENTION_HOURS` behavior for `saved = false && alert_mode === 'normal'` nodes.
- Alert rate-limiting or MAC-spoofing defense (documented below as known limitations).

---

## Valid State Matrix (5 Allowed States)

| `saved` | `alert_mode` | `isRetainedState` |      Auto-deleted offline?      | Red offline alert? | Threshold alerts? | Top-right `.sb-trust-pill` (when `is_intruder = false`) | Top-right `.sb-trust-pill` (when `is_intruder = true`) |
| :------ | :----------- | :---------------: | :-----------------------------: | :----------------: | :---------------: | :------------------------------------------------------ | :----------------------------------------------------- |
| `false` | `normal`     |      `false`      | Yes (`OFFLINE_RETENTION_HOURS`) |         No         |        Yes        | _(hidden)_                                              | `⚠ Intruso`                                            |
| `false` | `critical`   |      `true`       |             **No**              |      **Yes**       |        Yes        | `📌`                                                    | `📌 \| ⚠ Intruso`                                      |
| `true`  | `normal`     |      `true`       |             **No**              |         No         |        Yes        | `🛡`                                                     | _(impossible)_                                         |
| `true`  | `critical`   |      `true`       |             **No**              |      **Yes**       |        Yes        | `📌 \| 🛡`                                               | _(impossible)_                                         |
| `true`  | `ignored`    |      `true`       |             **No**              |         No         |      **No**       | `🛡`                                                     | _(impossible)_                                         |

_Note: `detect_intruders = true` is allowed only on `type === 'router'` nodes with `saved = true`._

---

## Critical User Journeys (CUJs)

### CUJ 1: Clean Startup After Schema Reset

- **Given**: the server starts against a SQLite database with `schema_version < 2` (or no `schema_version` key in `meta`).
- **When**: `MetricsDB.open()` executes.
- **Then**: it logs an explicit `console.warn`, drops and recreates all 8 tables in a single transaction with `schema_version = '2'`, and discovers current devices as `saved = false`, `alert_mode = 'normal'`, and `detect_intruders = false` on every router (zero intruder flood before the user saves devices and enables detection).

### CUJ 2: Enabling Intruder Detection on a Router

- **Given**: the user has saved known devices (`saved = true`) under a router.
- **When**: the user enables `Detectar intrusos` on that router (which requires `saved = true`; the UI disables the checkbox when `!saved`, and the API rejects `HTTP 400`) and an unknown real device (`saved = false`, including an unauthorized switch/AP/router/camera) connects.
- **Then**: the new node renders with `.sb-trust-pill` (**Option C**) and **Animation 1C**, appears as a red critical alert (`level: 'crit'`, label `'Intruso'`) filterable under `Intruso` in `alertsPanel.ts`, and clears when saved—or until the next poll rediscovers it if deleted while physically still connected.

### CUJ 3: Saved Device Turning Off Regularly

- **Given**: a device has `saved = true` and `alert_mode = 'normal'`.
- **When**: it disconnects and exceeds `OFFLINE_RETENTION_HOURS`.
- **Then**: it remains in `offline_nodes` and renders in `Caché ARP / Desconectados` with quiet offline styling, `delete_at_ts` omitted, no red alert, and no daily cleanup deletion.

### CUJ 4: Attempting to Ignore Alerts on an Unsaved Node (or Un-saving an Ignored Node)

- **Given**: a node has `saved = false`.
- **When**: the user opens the detail drawer or sends `alert_mode: 'ignored'` to `PUT /topology/node-state`.
- **Then**: the UI disables `Ignorar alarmas` with tooltip `"Guardar primero para ignorar alertas"`, and the server fails loudly with `HTTP 400`.
- **When**: a node currently has `saved = true && alert_mode = 'ignored'` and the user unchecks `Guardado` in the UI.
- **Then**: the UI automatically resets `alert_mode` to `'normal'` before submitting `{ id, saved: false, alert_mode: 'normal' }` (and if a router has `detect_intruders = true`, the UI also resets `detect_intruders` to `false` after confirmation). Direct API calls passing `{ saved: false, alert_mode: 'ignored' }` or `{ saved: false }` on a router with `detect_intruders = true` return `HTTP 400`.

### CUJ 5: Critical Unsaved Node Under an Intruder-Detecting Router

- **Given**: a node has `saved = false` and `alert_mode = 'critical'` under a router with `detect_intruders = true`.
- **When**: the node is online or offline.
- **Then**: it is never auto-deleted (due to `isRetainedState === true`), retains its `parent_id` in `offline_nodes` so `is_intruder: true` stays accurate while offline, renders `📌 | ⚠ Intruso` with **Animation 1C** and zero overlap, and emits a red `Offline (Crítico)` alert if offline.

---

## Technical Plan (Architecture)

```mermaid
flowchart LR
  DB["SQLite (SCHEMA_VERSION = 2)\nnode_overrides (saved, alert_mode,\ndetect_intruders, hypervisor_name)\noffline_nodes (single offline store)"]
  PO["pollerOffline.ts\n(all offline nodes stored;\nisRetainedState skips expiry)"]
  TB["topologyBuilder.ts\n1. append nodes/links\n2. collapseLaaFdbDuplicates\n3. enrichHypervisorAndUplinkPorts\n4. resolveNearestRouterIntruders (BFS)"]
  API["HTTP API (main.ts)\nPUT /topology/node-state\nPUT /topology/router-intruder-policy\nDELETE /topology/node"]
  UI["UI (nodeAlerts, alertsPanel,\nrendererCards Option C + 1C,\ndetailPanel)"]

  DB --> PO --> TB --> UI
  API --> DB
  API --> PO
```

### 1. Shared Domain Types & Helpers (`src/shared/types.ts`)

- Export `export type AlertMode = 'normal' | 'critical' | 'ignored';`
- Export `export function isRetainedState(saved: boolean, alertMode: AlertMode): boolean { return saved || alertMode === 'critical'; }`
- On `BaseTopologyNode`, replace `critical` and `ignore_alerts` with:
  - `readonly saved: boolean;`
  - `readonly alert_mode: AlertMode;`
  - `readonly is_intruder?: boolean;`
- On `RouterNode`, add:
  - `readonly detect_intruders: boolean;` (always populated, defaults to `false`).
- On `TopologyLink`, add optional `readonly synthetic?: true;` (set exclusively on fallback re-parenting edges emitted by `appendRetainedOfflineNodes()` when `off.parent_id` is missing from `seen`).
- Invariants enforced in SQLite `CHECK`, HTTP API, and UI:
  - `NOT (alert_mode = 'ignored' AND saved = 0)`
  - `NOT (detect_intruders = 1 AND saved = 0)`

### 2. SQLite Schema & Safe Destructive Reset (`src/server/db.ts`)

- Constant `SCHEMA_VERSION = 2` stored in `meta.key = 'schema_version'`.
- Exact 8 tables in `SCHEMA_SQL`: `router_samples`, `interface_samples`, `nvr_camera_state`, `device_samples`, `node_overrides`, `oui_cache`, `meta`, `offline_nodes`.
- Include `temp_c REAL` directly in `router_samples` and `device_samples`, and `hypervisor_name TEXT` directly in `node_overrides`. Remove legacy `ensureColumn()` calls and the 7 legacy `last_*` snapshot columns from `node_overrides`.
- On `MetricsDB.open()`:
  - Check if `meta` table exists and read `schema_version` (`Number(val)`).
  - If `storedVersion > SCHEMA_VERSION`, **fail loudly** (`throw new Error(...)`) without touching any table.
  - If `meta` is missing, `schema_version` is missing, or `storedVersion < SCHEMA_VERSION` (when existing tables are present): log `console.warn`, execute `DROP TABLE IF EXISTS` for all 8 tables inside a single SQLite transaction, recreate `SCHEMA_SQL`, and insert `('schema_version', '2')` into `meta`.
- New `node_overrides` columns & constraints:
  - `saved INTEGER NOT NULL DEFAULT 0`
  - `alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored'))`
  - `detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1))`
  - `CHECK (NOT (alert_mode = 'ignored' AND saved = 0))`
  - `CHECK (NOT (detect_intruders = 1 AND saved = 0))`
- `pruneExpiredOfflineNodes(retentionHours: number, nowSec?: number)`: execute inside a single SQLite transaction; migrate **both** the `if (retentionHours <= 0)` `DELETE` branch and the cutoff `DELETE` branch from `critical = 1` to `AND NOT EXISTS (SELECT 1 FROM node_overrides o WHERE o.node_id = offline_nodes.node_id AND (o.saved = 1 OR o.alert_mode = 'critical'))`.
- Add `resetOfflineSinceTs(nodeId: string, nowTs: number): void` executing `UPDATE offline_nodes SET offline_since_ts = ? WHERE node_id = ?` (since `recordOfflineNode()` uses `INSERT OR IGNORE` and would silently ignore repeat writes for an existing `node_id`).

### 3. Single Offline Retention Path (`src/server/pollerOffline.ts`, `src/server/topologyRetained.ts`)

- **All** disconnected non-`hub` nodes meeting `(state.offlineRetentionHours > 0 || isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal')) && !state.offlineNodes.has(id)` are recorded in `offline_nodes` via `syncOfflineTransitions()`, preserving `parent_id` and `parent_label`. Remove the existing `if (state.nodeOverrides.get(id)?.critical) continue;` skip on line 89 **and bypass the anti-cascade `continue`/evict block immediately below it** when `isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal')` is `true` — otherwise a `saved` or `critical` node whose parent is down or deleted would be skipped/evicted without ever entering `offline_nodes`.
- In `appendRetainedOfflineNodes()`, use a **two-pass loop** (Pass 1 filters eligible entries, synthesizes nodes, updates `seen` / `seenMacs`, and pushes to `nodes`; Pass 2 resolves `parentId` against the complete `seen` set and emits `links`, stamping **`synthetic: true`** only when `off.parent_id` is genuinely absent from `seen` — avoiding insertion-order false fallbacks when child `A` precedes offline parent `B`). Exempt any row satisfying `isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal')` from both `retentionHours <= 0` and `off.offline_since_ts < cutoff`.
- Emit `source: 'critical_retained'` when `alert_mode === 'critical'` and `source: 'offline_retained'` otherwise; always populate `saved` and `alert_mode` on the synthesized node.
- Remove the duplicate `node_overrides.last_*` path (the removed `criticalNodes` helper, `CriticalNodeSnapshot`, `appendRetainedCriticalNodes()`, `buildRetainedOfflineNode()`, `resolveRetainedParent()`, `buildUnpinnedOfflineEntry()`, `commitUnpinnedOfflineTransition()`) — one table (`offline_nodes`), one synthesis path.
- Transition semantics while already offline:
  - `!isRetainedState(prev) -> isRetainedState(next)`: row stays in `offline_nodes` and immediately becomes exempt from pruning (`delete_at_ts` omitted).
  - `isRetainedState(prev) -> !isRetainedState(next)` (either `saved: true -> false` with `alert_mode: 'normal'`, or `alert_mode: 'critical' -> 'normal'` with `saved: false`): call `db.resetOfflineSinceTs(id, nowTs)` (and mirror into `state.offlineNodes`) so the node receives a fresh `OFFLINE_RETENTION_HOURS` countdown instead of expiring instantly.

### 4. Nearest-Ancestor Router Resolution (`src/shared/intruder.ts` + `src/server/topologyBuilder.ts`)

- Place the shared pure BFS helper in **`src/shared/intruder.ts`** (consumed by both `src/server/topologyBuilder.ts` and `src/ui/plugin.ts`):
  - `resolveNearestRouterIntruders(nodes, links)`: returns updated node list with `is_intruder?: true`.
  - `countUnsavedDescendantsForRouter(nodes, links, routerId)`: returns how many unsaved real devices would immediately become `Intruso` if `detect_intruders` is enabled on `routerId`.
- Execute in `topologyBuilder.ts` **after** `collapseLaaFdbDuplicates()`, `enrichHypervisorAndUplinkPorts()`, and `cleanLinks` computation — strictly on `enrichedNodes` + `cleanLinks`.
- Build `parentsByTarget: Map<string, string[]>` from `links`, **ignoring any link with `synthetic === true`**, and sorting each target's parent list deterministically (`localeCompare`). Both server evaluation and UI preview count automatically exclude synthetic `fallbackParentId` links with zero extra plumbing, preventing a secondary router outage from re-parenting its offline devices onto a detecting primary router and triggering false `Intruso` alerts or overcounts.
- For each node with `type !== 'hub' && type !== 'wan'` and `saved === false` (including `offline_retained` / `critical_retained` nodes whose `parent_id` is still present in `cleanLinks`):
  - Run BFS upward over `parentsByTarget` (starting from the node's own parents — **a router always checks its parent router, never itself**), using a `visited` `Set<string>` cycle guard.
  - Stop at the **nearest** depth containing one or more ancestors with `type === 'router'`. If **any** router at that nearest depth has `detect_intruders === true`, set `is_intruder: true`.
  - If a cycle exhausts the walk or no router ancestor exists (e.g. temporary router outage), leave `is_intruder` unset (**fail-open** trade-off to avoid false-positive storms during outages).
- In `topologyBuilder.ts`, compute `delete_at_ts` strictly when `offline && retentionHrs > 0 && !isRetainedState(saved, alertMode)`; otherwise **omit** `delete_at_ts` (matching existing serialization).

### 5. HTTP API & Concurrency Safety (`src/server/main.ts`, `src/server/poller.ts`)

- Protected by the existing `ALLOWED_CIDRS` / API-key guards. Use repo-standard `{ id: string, ... }` payloads matching `readValidatedNodeBody()`.
- Replace `PUT /topology/node-critical` and `PUT /topology/node-ignore-alerts` with:
  - **`PUT /topology/node-state`**: `{ id: string, saved: boolean, alert_mode: AlertMode }`
    - `404` if `id` is unknown across live nodes, `node_overrides`, and `offline_nodes`.
    - `400` if `saved` is not boolean, `alert_mode` is invalid, target is `hub`, `alert_mode === 'ignored' && !saved`, or `saved === false` on a router whose `node_overrides` row has `detect_intruders = 1` (checked against `node_overrides`, not only live nodes, so offline routers return `400` instead of a SQLite `CHECK` error). `wan` nodes are allowed to be saved/marked `critical` or `ignored` (while remaining excluded from intruder detection).
    - Upserts `node_overrides`, rebuilds topology reading live `this.nodeOverrides` / `this.offlineNodes`, and returns `200 { topology, etag }` with `ETag` header.
  - **`PUT /topology/router-intruder-policy`**: `{ id: string, detect_intruders: boolean }`
    - `404` if `id` is unknown across live nodes and `offline_nodes`.
    - `400` if target `type !== 'router'` (checked strictly against live nodes or `offline_nodes.node_type`, since `node_overrides` has no `type` column), or if `detect_intruders === true && !saved`.
    - Upserts `node_overrides`, rebuilds topology reading live `this.nodeOverrides` / `this.offlineNodes`, and returns `200 { topology, etag }` with `ETag` header.
- **`DELETE /topology/node`** (`{ id: string }`): existing purge of `offline_nodes`, `node_overrides`, in-memory maps (`lastKnownNodes`, `lastKnownLinks`, `lastOnlineTs`), and synchronous `flushSnapshot()`. Add `deletedDuringPoll: Set<string>` in `poller.ts`: `deleteNode()` adds `id` to `deletedDuringPoll` while a poll is in flight; when the poll commits it skips re-adding/persisting IDs in `deletedDuringPoll` (keeping all unrelated live telemetry intact), and clears the set once committed. `rebuildTopology()` always reads live `this.nodeOverrides` and `this.offlineNodes` so concurrent `PUT` updates are never overwritten.

### 6. UI, Alerts & Visual Spec (`src/ui/`)

- **`src/ui/deviceIcons.ts`:** add `shield` (Font Awesome Free Solid v6 `fa-shield-halved`) and `intruder` (`fa-triangle-exclamation`) to `ALERT_ICON_KEYS` / `FA_ALERT_ICONS`.
- **`src/shared/nodeAlerts.ts`:**
  - Add `'intruder'` to `AlertCategory` and `ALERT_CATEGORY_META` (`label: 'Intruso'`, `icon: 'intruder'`).
  - When `node.is_intruder === true`, emit `{ icon: 'intruder', category: 'intruder', level: 'crit', label: 'Intruso' }` **before** the `node.type === 'camera'` and `node.source === 'offline_retained'` early `return alerts;` branches.
  - Keep `level: 'crit'` (using the existing `NodeAlert.level: AlertLevel` field, not `severity`).
  - Return `[]` only when `node.alert_mode === 'ignored'` (defense-in-depth: log warning if `is_intruder === true && alert_mode === 'ignored'` ever arrives).
- **`src/ui/alertsPanel.ts`:** no structural edit required because `alertsPanel.ts` dynamically generates filter chips from `ALERT_CATEGORY_META`.
- **`src/ui/rendererCards.ts` & `src/ui/styles/topology.scss`:**
  - Replace `!n.critical` checks at lines 704, 1043 (`isOfflineRetainedQuiet`) with `n.alert_mode !== 'critical'`.
  - Replace `.sb-crown-badge` with **Option C** unified top-right split pill (`.sb-trust-pill`): `height: 16px`, `rx: 4`, dark surface `#18181b`, `1px` border `#3f3f46`, segments separated by `1px` divider:
    - `📌` (`#f59e0b`) when `alert_mode === 'critical'`
    - `⚠ Intruso` (bg `#ef4444`, text `#ffffff`) when `is_intruder === true`
    - `🛡` (`#22c55e`) when `saved === true`
  - **Animation 1C** (compositor-only, `0 KB` extra JS, **no** `box-shadow`/`filter`/`stroke-width` animation):
    - Pre-rendered `<rect class="sb-intruder-halo">` behind the `Intruso` pill segment and `<rect class="sb-intruder-card-aura">` behind the card (`stroke: #ef4444`, `fill: none`, `rx: CARD_RX + 4`).
    - `@keyframes sb-intruder-pulse`: `1.15s cubic-bezier(0.2, 0.8, 0.2, 1) infinite`, animating only `transform: scale(1) -> scale(1.06)` and `opacity: 0.9 -> 0` with `transform-box: fill-box; transform-origin: center; will-change: transform, opacity;` **strictly** on active intruder halos.
    - Under `@media (prefers-reduced-motion: reduce)`, disable animation and show a static high-contrast `#ef4444` border/ring (`opacity: 0.85`).
    - **Coexistence with existing auras:** `.sb-hv-ring` (`#06b6d4`, pad `3px`) and `.sb-selection-aura` (`#60a5fa`, `AURA_PAD = 5px`) stay untouched; `.sb-intruder-card-aura` uses pad `4px` (nested cleanly between hypervisor and selection rings).
- **`src/ui/detailPanel.ts` & `src/ui/plugin.ts`:**
  - Replace local `AlertMode = 'normal' | 'critical' | 'ignore'` with imported `AlertMode` from `../shared/types.ts`.
  - Replace `ToggleCriticalHandler` / `ToggleIgnoreAlertsHandler` with `SaveNodeStateHandler` and `SaveRouterIntruderPolicyHandler` (`toggleNodeCritical` / `toggleNodeIgnoreAlerts` → `saveNodeState` / `saveRouterIntruderPolicy` at both `renderDetailPanel()` call sites).
  - Pass `unsavedDescendantCount: number` (computed in `plugin.ts` via `countUnsavedDescendantsForRouter(lastData.nodes, lastData.links, node.id)` from `src/shared/intruder.ts`) into `renderDetailPanel()`.
  - Add checkbox `Guardado (no se borra nunca)`. Unchecking `Guardado` while `alert_mode === 'ignored'` automatically resets `alert_mode` to `'normal'` on submit. Unchecking `Guardado` on a router with `detect_intruders === true` opens an inline `role="alertdialog"` confirmation (`"Al quitar Guardado también se desactivará Detectar intrusos en este router."`) and executes **sequentially** (never in parallel): first `await saveRouterIntruderPolicy({ id, detect_intruders: false })`, and only after `200 OK` executes `await saveNodeState({ id, saved: false, alert_mode })` (surfacing an explicit error if the second call fails so the user sees the partial state).
  - Disable `Ignorar alarmas` radio option with tooltip `"Guardar primero para ignorar alertas"` when `!saved`.
  - On `router` nodes, show checkbox `Detectar intrusos` (disabled with tooltip `"Guardar primero para activar detección de intrusos"` when `!saved`), displaying `"(${unsavedDescendantCount} equipo(s) sin guardar pasarán a Intruso)"` next to the control when enabling.

---

## Known Limitations

- **MAC spoofing:** trust is keyed by `node_id` (derived from IP/MAC). A device cloning a saved device's MAC is treated as saved. Active NAC is a Non-Goal.
- **Fail-open on broken link graphs:** if a router outage disconnects descendants from any router ancestor, `is_intruder` stays unset to prevent false-positive storms.
- **Randomized MAC alert volume:** enabling `detect_intruders` on a router serving randomized-MAC Wi-Fi clients generates one `Intruso` alert per unique randomized MAC until saved or deleted; the UI displays the affected device count before enabling.

---

## Alternatives Considered

### Alternative A: Keep `critical` + `ignore_alerts` and add a third boolean `saved`

- **Reason for Rejection**: Rejected by author: leaves invalid 8-state combinations requiring defensive scrubbing on every write.

### Alternative B: Single 4-value enum (`normal | saved | critical | ignored`)

- **Reason for Rejection**: Rejected by author: loses orthogonality between retention and monitoring.

### Alternative C: Global `DETECT_INTRUDERS` environment variable

- **Reason for Rejection**: Rejected by author: policy must be user-controlled per router without site hardcoding.

### Alternative D: Allow `alert_mode = 'ignored'` when `saved = false`

- **Reason for Rejection**: Rejected by author: a node must be saved first before alerts can be ignored.

### Alternative E: Restrict `Intruso` to `host` and `wifi_client` only

- **Reason for Rejection**: Rejected by author: any real device (including an unauthorized switch, AP, router, or camera) can be an intruder if unsaved; only synthetic `hub` and `wan` containers are excluded.

### Alternative F: Incremental data migration from `v1` to `v2`

- **Reason for Rejection**: Rejected by author: this version performs a clean destructive reset on older schemas.

### Alternative G: Separate `saved_nodes` table or keeping duplicate `node_overrides.last_*` columns

- **Reason for Rejection**: Rejected to keep a single source of truth (`node_overrides` for policy, `offline_nodes` for offline state).

### Alternative H: Install GSAP (`gsap-core`) for Animation 1C

- **Reason for Rejection**: Rejected by author after performance comparison: adds `~23–28 KB` gzipped JS (`+55–68%` over the `41.46 KB` UI bundle) for a simple infinite pulse; compositor-only CSS/Sass `@keyframes` (`transform` + `opacity`) achieve 60/120 FPS with `0 KB` extra JS.

---

## Non-Functional Requirements

- **Security & Privacy:** invariants enforced across UI, `HTTP 400` API guards, and SQLite `CHECK` constraints; mutating routes reuse existing `ALLOWED_CIDRS` / API-key enforcement. No secrets are logged during schema reset.
- **Performance & Latency:** BFS ancestor resolution is $O(N + E)$ with deterministic parent sorting; Animation 1C animates only `transform` and `opacity` on pre-rendered `<rect>` halo layers.
- **Rollout & Rollback:** destructive SQLite reset requires **app SemVer `v3.0.0`** (`SCHEMA_VERSION = 2`). Rolling back to `v2.0.x` requires restoring a prior `snmp-bridge-data` Docker volume backup.

---

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `src/shared/types.ts` (Modify) & `src/shared/intruder.ts` (Create)

- `src/shared/types.ts`: export `AlertMode = 'normal' | 'critical' | 'ignored'` and `isRetainedState(saved, alertMode)`. Replace `critical` / `ignore_alerts` on `BaseTopologyNode` with `saved: boolean`, `alert_mode: AlertMode`, and `is_intruder?: boolean`. Add `detect_intruders: boolean` on `RouterNode` and optional `synthetic?: true` on `TopologyLink`.
- `src/shared/intruder.ts`: export pure deterministic BFS helpers `resolveNearestRouterIntruders(nodes, links)` and `countUnsavedDescendantsForRouter(nodes, links, routerId)` (both ignoring links where `synthetic === true`), reused by `topologyBuilder.ts` and `plugin.ts`.

#### 2. `src/server/db.ts` (Modify)

- Set `SCHEMA_VERSION = 2` (`meta.key = 'schema_version'`). Include `temp_c` and `hypervisor_name` directly in `SCHEMA_SQL`, drop legacy `last_*` columns and `ensureColumn()` calls. Reset all 8 tables in a single transaction strictly when `storedVersion < 2`; throw loudly when `storedVersion > 2`. Add `saved`, `alert_mode`, `detect_intruders` with SQLite `CHECK` constraints. Update `DbNodeOverride`, `NODE_OVERRIDE_SELECT`, `mapNodeOverrideRow()`. Replace `setNodeCritical()` / `setNodeIgnoreAlerts()` with `setNodeState()` and `setRouterDetectIntruders()`. Add `resetOfflineSinceTs(nodeId, nowTs)` (`UPDATE offline_nodes SET offline_since_ts = ? WHERE node_id = ?`). Update both branches (`retentionHours <= 0` and cutoff) of `pruneExpiredOfflineNodes(retentionHours, nowSec?)` with live `NOT EXISTS` subquery in a single transaction.

#### 3. `src/server/pollerOffline.ts` & `src/server/topologyRetained.ts` (Modify)

- Record disconnected non-`hub` nodes in `offline_nodes` whenever `(state.offlineRetentionHours > 0 || isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal')) && !state.offlineNodes.has(id)`. Remove the `critical` skip at line 89 **and bypass the anti-cascade `continue`/evict block** for `isRetainedState(saved, alert_mode)` nodes. Use a **two-pass loop** in `appendRetainedOfflineNodes()` (Pass 1 populates `seen` / `nodes`; Pass 2 resolves `parentId` and stamps `synthetic: true` only when `off.parent_id` is genuinely absent from `seen`). Remove duplicate `buildUnpinnedOfflineEntry()`, `commitUnpinnedOfflineTransition()`, `appendRetainedCriticalNodes()`, `buildRetainedOfflineNode()`, and `resolveRetainedParent()`. Update `appendRetainedOfflineNodes()` to exempt `isRetainedState(saved, alert_mode)` from both `cutoff` and `retentionHours <= 0`, emitting `source: 'critical_retained'` when `alert_mode === 'critical'` and propagating `saved` / `alert_mode`.

#### 4. `src/server/topologyAssembly.ts` & `src/server/topologyNodes.ts` (Modify)

- Update `createNodePusher()` (`topologyAssembly.ts`) to emit `saved` and `alert_mode` on live nodes (replacing `critical` / `ignore_alerts`). Populate `detect_intruders` on router nodes in `appendRouterNodes()` (`topologyNodes.ts`).

#### 5. `src/server/topologyBuilder.ts` & `src/server/topologySnapshot.ts` (Modify)

- Remove the legacy `input.nodeOverrides?.get(node.id)?.last_seen_ts ??` fallback at line 175. Omit `delete_at_ts` when `isRetainedState(saved, alert_mode)` or online. Call `resolveNearestRouterIntruders(enrichedNodes, cleanLinks)` from `src/shared/intruder.ts` after `collapseLaaFdbDuplicates()` and `enrichHypervisorAndUplinkPorts()` (automatically ignoring `synthetic: true` fallback links; routers check their parent router; exclude only `hub` and `wan`). In `topologySnapshot.ts`, update `parseRuntimeSnapshot()` / `loadSnapshotFromDb()` for `saved`, `alert_mode`, and `detect_intruders` and strip stale `is_intruder` flags on warm restore.

#### 6. Delete legacy criticalNodes module & modify `src/server/poller.ts`

- **Delete the legacy criticalNodes module** (it only reads/writes the removed 7 legacy `last_*` columns) and remove `CriticalNodeSnapshot` from `src/server/db.ts` plus `buildCriticalSnapshot` / `hasCriticalSnapshotChanged` call sites in `src/server/poller.ts:1130–1135`. In `poller.ts`, add `setNodeState()` (calling `db.resetOfflineSinceTs(id, nowTs)` and updating `state.offlineNodes` on any offline transition where `isRetainedState(prev) && !isRetainedState(next)`) and `setRouterDetectIntruders()`. Add `deletedDuringPoll: Set<string>` guard so in-flight polls skip resurrecting IDs deleted by `DELETE /topology/node` without dropping unrelated live telemetry, and always read live `this.nodeOverrides` / `this.offlineNodes` in `rebuildTopology()`.

#### 7. `src/server/main.ts` (Modify)

- Replace `PUT /topology/node-critical` and `PUT /topology/node-ignore-alerts` with `PUT /topology/node-state` (`{ id, saved, alert_mode }`) and `PUT /topology/router-intruder-policy` (`{ id, detect_intruders }`). Enforce `404` on unknown `id`, `400` on invalid invariants / non-router / `hub`/`wan`, return `200 { topology, etag }` with `ETag` header. Confirm `DELETE /topology/node` keeps `{ id }`.

#### 8. `src/ui/deviceIcons.ts`, `src/shared/nodeAlerts.ts`, `src/ui/layout.ts`, `src/ui/layoutSort.ts`, `src/ui/nodeColors.ts` (Modify)

- `deviceIcons.ts`: add `shield` and `intruder` to `ALERT_ICON_KEYS` / `FA_ALERT_ICONS`.
- `nodeAlerts.ts`: add `'intruder'` to `AlertCategory` / `ALERT_CATEGORY_META` (`label: 'Intruso'`, `icon: 'intruder'`), migrate all 3 `node.critical` checks (lines 197, 212, 218) to `node.alert_mode === 'critical'`, emit `{ icon: 'intruder', category: 'intruder', level: 'crit', label: 'Intruso' }` **before** the `camera` and `offline_retained` early returns when `is_intruder === true`, and return `[]` only for `alert_mode === 'ignored'`. (`alertsPanel.ts` picks up the new chip automatically from `ALERT_CATEGORY_META`.)
- `layout.ts:119`, `layoutSort.ts:130`, `nodeColors.ts:28`: replace legacy `critical` checks strictly with `alert_mode === 'critical'` so offline `saved` (non-critical) hosts stay in the quiet `Caché ARP / Desconectados` section without red critical styling.

#### 9. `src/ui/rendererCards.ts` & `src/ui/styles/topology.scss` (Modify)

- Update `isOfflineRetainedQuiet` checks (lines 704, 1043) to `n.alert_mode !== 'critical'`.
- Replace `.sb-crown-badge` with **Option C** `.sb-trust-pill` in top-right corner.
- Render pre-rendered `<rect class="sb-intruder-halo">` and `<rect class="sb-intruder-card-aura">` (pad `4px`, nested between `.sb-hv-ring` pad `3px` and `.sb-selection-aura` `AURA_PAD = 5px`).
- Implement **Animation 1C** via compositor-only `@keyframes sb-intruder-pulse` (`transform: scale()` + `opacity`, `1.15s`, `will-change: transform, opacity` strictly on active intruders, static `#ef4444` border under `@media (prefers-reduced-motion: reduce)`).

#### 10. `src/ui/detailPanel.ts` & `src/ui/plugin.ts` (Modify)

- Import shared `AlertMode` (remove local `'ignore'` union). Replace `ToggleCriticalHandler` / `ToggleIgnoreAlertsHandler` with `SaveNodeStateHandler` / `SaveRouterIntruderPolicyHandler` and update both `renderDetailPanel()` call sites in `plugin.ts`. Add `Guardado (no se borra nunca)` checkbox (auto-resetting `alert_mode` to `'normal'` if unchecked while `'ignored'`), disabled `Ignorar alarmas` when `!saved`, and `Detectar intrusos` checkbox on `router` nodes (disabled when `!saved`, showing affected unsaved count when enabling).

#### 11. Tests, Fixture Server & DOX (Create / Modify)

- **Modify 5 existing Vitest suites** affected by removing `critical` / `ignore_alerts` and adding `'intruder'`: `tests/server-core.test.ts`, `tests/server-topology-and-main.test.ts`, `tests/server-poller-and-tplink.test.ts`, `tests/topology-stateful.test.ts`, and `tests/ui-topology.test.ts` (update category count `8 → 9`).
- **Create `tests/node-trust-model.test.ts`:** verify `storedVersion < 2` destructive reset, `storedVersion > 2` loud throw, `HTTP 400` / `404` contracts, `pruneExpiredOfflineNodes()` live `NOT EXISTS` exemption, `isRetainedState(prev) && !isRetainedState(next)` `resetOfflineSinceTs()` countdown reset, anti-cascade bypass for retained nodes whose parent is down/untracked, deterministic BFS ancestor resolution (cycles, multi-parent, child router, `switch`/`ap`/`camera` included, `hub`/`wan` excluded, `synthetic: true` links ignored by both server and UI count), and `deletedDuringPoll` race guard against `DELETE /topology/node`.
- **Modify `e2e/fixtureServer.ts`** to support `PUT /topology/node-state` and `PUT /topology/router-intruder-policy`.
- **Create `e2e/intruder.spec.ts`:** Playwright E2E verifying `Guardado`, disabled `Ignorar alarmas` when `!saved`, router `Detectar intrusos`, red `Intruso` alert + `.sb-trust-pill` (**Option C + 1C**), and `Intruso` filter chip.
- **Modify DOX indices:** `src/server/AGENTS.md`, `src/ui/AGENTS.md`, `e2e/AGENTS.md`, `tests/AGENTS.md`.

### Verification Plan

- **Compilation/Build**: `npm run build` (`auditor:full` + `build:ui` + `build:plugin` + `build:server` + `auditor:post-build`).
- **Unit Tests & Coverage**: `npm run test:coverage` (100% pass, >= 85% lines on all modified server/UI modules).
- **Static Analysis & Linting**: `npm run auditor:full` (`0` errors, `0` warnings, `Ratchet: OK`).
- **E2E/Integration**: `npm run test:e2e` (including `e2e/intruder.spec.ts`).
- **Performance Check**: verify `0 KB` extra JS bundle dependency (no GSAP) and confirm zero layout reflows / paint thrashing during **Animation 1C** in Chrome DevTools Performance trace.

---

Drafted with EGM.
