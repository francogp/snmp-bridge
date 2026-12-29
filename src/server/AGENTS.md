# Purpose

Node.js 26 backend server, telemetry collectors, SQLite persistence, and HTTP API for `snmp-bridge`.

## Ownership

Backend engineers maintaining polling, storage, security, and device protocol adapters.

## Local Contracts

- Use native Node.js 26 APIs (`node:sqlite`, `node:http`, `node:crypto`, `node:child_process`) and `undici`.
- Keep all credentials and device secrets out of source code and logs.
- Enforce fail-loud validation on domain identifiers and CIDR access checks on HTTP endpoints.
- Replace `__REFRESH_SECONDS__` (not `__UI_REFRESH_SECONDS__`) when serving `dist/ui/index.html`, escape HTML attributes (`&`, `<`, `>`, `"`) for `__SITE_NAME__`, and verify static asset paths against `DIST_UI_DIR + path.sep` (not a bare prefix match).
- **Offline transition & anti-cascade semantics**: `offline_nodes` tracks absence from `payload.nodes` (not nodes still present as `'down'` or `'stale'`). Only nodes passing `isNodeLiveConnected()` (non-retained, `status !== 'down' && status !== 'stale'`) advance `lastOnlineTs` and clear `offline_nodes`. Suppress child offline transitions when `prevLink?.source` is not live-connected and evict orphans once `isParentTracked()` is false — **except** for retained nodes (`isRetainedState(saved, alert_mode)`), which bypass anti-cascade skip/evict and pruning so they always enter `offline_nodes`.
- **Tree inference frontier expansion**: in `topologyTree.ts`, Pass 2 must expand strictly from root-anchored switches (`rootRouterIds.has(pid) || parentMap.has(pid)`) before fallback Pass 3/4 so unparented access switches can never hijack unanchored core switches.
- **Cross-layer MAC deduplication & router own MACs**: `collectRouterTopo()` uses `collectRouterOwnMacs()` (accepting all eligible router interface MACs including `bridge`/`vlan` `ifType = 209`, keeping `filterPhysicalMacs()` strictly for hosts), `topologyBuilder.ts` enriches both `routers` and `switches` from `lanArpByIp`, `appendRetainedOfflineNodes()` populates `seenMacs` from `nodes` (including `linked_macs`), `placedMacs`, and all managed `devices`' `macs` sets in Pass 1 before resolving parent links in Pass 2, and `appendWifiNodes()` checks/updates `placedMacs` so no normalized MAC is emitted twice or resurrected as an intruder. `linkNodeIdentity()` evicts the merged secondary node from `lastKnown*` maps, `syncOfflineTransitions()` and `appendRetainedOfflineNodes()` skip any MAC owned by another canonical node via `isMacLinkedToOtherNode()`, and `reloadPersistedState()` prunes stale secondary `offline_nodes` rows.
- **Device history persistence for `windows_exporter` & EasyMesh APs**: `poller.ts` persists `db.writeDeviceSample(...)` for `windows_exporter` hosts via `collectAllWinHosts`'s `onSample` callback (keyed by IP) and for non-stale EasyMesh APs in `collectWifiOnce()` (keyed by `ap:<MAC>` or AP IP whenever CPU or RAM is present) so tooltips, detail drawers, and `Histórico` render live sparklines/charts.
- **Deterministic seams & `Temporal`**: honor `input.nowTs` for `generated_at`/`etag` in `buildTopologyPayload()`, expose `reloadPersistedState()`, `runDailyCleanup(nowSec?)`, and `setLocalArpReader()` on `BridgeState` for deterministic tests, and use Node.js 26 `Temporal` API instead of `Date` / `Date.now()`.
- **Modular TP-Link multi-dialect hierarchy**: Keep `tplinkHttpHelpers.ts` as a strict leaf module (`BaseTplinkClient`, `trimTplinkBaseUrl` allowing only `http:`/`https:`, bounded `undiciFetch` with `redirect: 'manual'`). Inherit shared LuCI AES/stok session logic from `BaseTplinkLuciClient` (`tplinkLuciBase.ts`), keep the module graph strictly acyclic, and fail loudly on unknown dialects in `tplinkProvider.ts`.
- **Router FDB physical port resolution**: Resolve router child links via `resolveDevicePortLink()` skipping `down` and `/^bridge/i` interfaces, and track `:arp` and `:fdb` empty streaks independently in `collectSingleDeviceTopo()`.
- **HTTP caching, compression & polling coalescing**: Precompress `topologyGzip` (`GZIP_LEVEL = 6`) on rebuild, bump `historyVersion` on cleanup/alias/refresh mutations, coalesce multi-step rebuilds with `opts?: { skipRebuild?: boolean }`, normalize `If-None-Match` (`W/"..."`, lists, `*`), and set `Cache-Control: public, max-age=31536000, immutable` strictly on content-hashed assets (`no-cache` on `index.html`/unhashed assets).
- **Sticky router role & configurable discovery retries**: `probeDevice()` uses `SNMP_DISCOVERY_TIMEOUT_SECONDS`/`SNMP_DISCOVERY_RETRIES` for the initial probe (and `probeHostSnmpv3()` does too) and `SNMP_TIMEOUT_SECONDS`/`SNMP_RETRIES` for the `OID_CIDR_ROUTE_IFINDEX` walk, exposing required `default_route_known: boolean` to distinguish failed walks from missing default routes. `discoverDevicesOnce()` defers bridged L3 forwarders when `!default_route_known` (without registering or negative-caching them), and `refreshDeviceIdentities()` must never downgrade an existing `router` to `switch` (reclassification requires explicit deletion and re-discovery).
- **SQLite temp directory & ephemeral hubs**: Honor `SQLITE_TMPDIR` (set to `/app/data/.tmp` in `Dockerfile`) inside `MetricsDB.open()` so index/sort spills land on the persistent volume disk instead of `tmpfs` (`16m`). Never persist ephemeral positional `type === 'hub'` nodes into `offline_nodes` (`pollerOffline.ts`), and skip any legacy retained `hub` rows in `appendRetainedOfflineNodes()`.
- **Simple Queue order & REST hierarchy**: `parseSimpleQueues()` must preserve SNMP walk order (no alphabetical sort). When `ROUTER_REST_ENABLED=true`, `collectSimpleQueuesRest()` (`GET /rest/queue/simple`) and `mergeQueueHierarchy()` attach `parent`, `depth`, `order`, `disabled`, `invalid`, and `max_limit` with cycle-safe DFS ordering.
- **Router REST scoping & multi-router ARP names**: `routerRestTargets` parses comma-separated `ROUTER_REST_URL` entries with optional per-router overrides in `ROUTER_REST_CREDENTIALS`. `collectDhcpOnce()` polls every target independently for `/rest/ip/dhcp-server/lease`, `/rest/ip/arp`, and `/rest/queue/simple`, caching per hostname. `parseArpComments()` reads comments from all four `(disabled, invalid)` combinations, marks `disabled: true` (`fa-ban`) only when `disabled && !invalid`, and `mergeMultiRouterNameEntries()` always prefers valid (`!invalid`) entries from the owning router over `invalid` entries from another router. `getRestQueuesForDevice(dev)` scopes `routerQueuesByHost` strictly to routers whose `dev.ip` matches a configured target hostname.
- **SNMP hypervisor promotion, router FDB access ports & anti-flap discovery**: `iterActiveAccessPorts()` scans `switches` first and then `routers` with `topo.fdb`, skipping `default_wan_if_indices`, `WAN_NAME_RE`, `down`, and `/^bridge/i` interfaces. `isSnmpHypervisorStats()` matches `sys_descr`, `/^\/?vmfs/i` storage volumes, or warm-seeded `is_hypervisor: true`; `enrichHypervisorAndUplinkPorts()` deduplicates secondary `arp:` hypervisor NICs sharing a `host:` hypervisor IP while dynamically joining distinct non-IP `name`/`alias` values with `' · '`, and `topologyBuilder.ts` filters out links missing either endpoint. `discoverHostSnmpv3()` gathers candidates from router SNMP ARP, `dhcpLeases`, `readStickyLocalArp()` (`LOCAL_ARP_STICKY_TTL_SEC = 600`), and cached `hostSnmpStats` (evicting only after `MAX_HOST_SNMP_MISSES`); `loadSnapshotFromDb()` calls `seedWarmHostStateFromSnapshot()` so promoted hypervisors do not flap during startup scans.
- **Runtime settings API & hot-reload (`GET`/`PUT /topology/settings`)**: Persist threshold overrides (`ui_thresholds_v1`) and Phase 1 safe `.env` runtime overrides (`runtime_settings_v1`) inside SQLite `meta` without bumping `SCHEMA_VERSION`. Hot-reload `site_name`, `topology_ui_refresh_seconds`, `offline_retention_hours`, `retention_days`, and `db_cleanup_hour` immediately after transactional `setMetaBatch()` commits; keep credentials, API keys, ports, `SNMP_PORT_OVERRIDES`, exporters, and polling intervals strictly in `.env`.
- **SQLite `v2 → v3 → v4 → v5 → v6 → v7 → v8 → v9 → v10 → v11 → v12` migration, rollups & auth sessions**: Current `SCHEMA_VERSION` is `12` (`error_logs`, `auth_users`, `idx_auth_sessions_username_lower`, `user_telegram_settings` with `notify_ip_conflict`, `user_node_telegram_alerts` with per-alert `mode` allowing explicit `'off'` on default-ON printer keys, `telegram_delivery_state`, `printer_samples` with full `retention_days` retention via `hourlyCutoffHour`, plus `auth_sessions`, `router_samples_hourly`, `device_samples_hourly`, `interface_samples_hourly`, `offline_nodes.last_band`, `node_identities`, `port_anchors`, `node_overrides.wol_enabled`). Upgrade `storedVersion === 2..11` inside `BEGIN IMMEDIATE ... COMMIT` (`migrateV6ToV7` backfills `global.printer_supply`, `migrateV7ToV8` migrates `wifi_weak_rssi` → descending `wifi_rssi` into `meta.ui_thresholds_v1`, `migrateV8ToV9` creates `auth_users` and purges legacy `.env` viewer sessions, `migrateV9ToV10` resets Telegram tables for the unified per-alert `mode` contract, `migrateV10ToV11` adds `notify_ip_conflict`, splits `printer`/`disk`/`temp` alerts, drops legacy `ip_conflict` node subscriptions, and recreates `idx_user_node_tg_node`, and `migrateV11ToV12` additively creates `error_logs` without re-running `migrateV10ToV11`). Retain raw non-printer samples for `min(retentionDays, 7)` days and hourly rollups/`printer_samples` up to `RETENTION_DAYS <= 365`, pruning asynchronously via `cleanupOldChunked()` with `shouldAbort`.
- **Authentication, RBAC & worker offloading**: `AuthService` (`auth.ts`) validates the immutable `.env` super-admin (`AUTH_ADMIN_USER`/`AUTH_ADMIN_PASS`; legacy `AUTH_VIEWER_USER`/`AUTH_VIEWER_PASS` fail loudly on startup) and SQLite `auth_users` accounts with async `scrypt` + `timingSafeEqual`, enforces per-IP login rate limiting (`10/900s`), stores SHA-256 session tokens in SQLite `auth_sessions` with bounded LRU caching (`MAX_CACHED_SESSIONS = 1_024`), sliding 7-day TTL (`12h` renewal throttle), HMAC credential/active fingerprinting, `revokeUserSessions()`, and `HttpOnly; SameSite=Lax` cookies (`AUTH_COOKIE_SECURE=auto|true|false`). `/topology/history` runs on a read-only WAL `worker_threads` pool (`historyExecutor.ts` + `historyWorker.ts`) with single-flight coalescing, LRU 16, Gzip, and ETag; OUI parsing offloads to `ouiWorker.ts`; and `topologyGzip`/HTML/static compression uses async `zlib.gzip`. `/topology/prefs` has been removed.
- **Explicit host metrics attribution & SwOS temperature**: `pickHostIpAndStats()` returns `statsSource: 'snmpv3' | 'win_exporter' | null` (only when `Object.keys(hit).length > 0`), propagating `win_exporter` labels to both `placeAccessHost` (`fdb+arp+win_exporter`) and `appendArpFallbackHosts` (`arp+win_exporter` / `win_exporter`). Probe SwOS `CSS610-8G-2S+` temperature from `mtxrGaugeTable` (`.1.3.6.1.4.1.14988.1.1.3.100.1.3.52.0`) in whole degrees Celsius.
- **LAA/MLO `wifi_client` ghost deduplication**: `collapseLaaFdbDuplicates()` collapses IP-less unsaved non-critical LAA duplicate `wifi_client` nodes against their primary `wifi_client` (not only `host`).
- **HTTP security headers & Trusted Types**: `dispatchRequest()` sets `Cross-Origin-Opener-Policy: same-origin` and `Permissions-Policy: camera=(), geolocation=(), microphone=()` globally, and includes `require-trusted-types-for 'script'` inside the `/topology` `Content-Security-Policy` header (safe because `src/ui/` uses zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` sinks). Do not emit HSTS on plain HTTP LAN/local deployments.
- **Zero-RTT HTML delivery & inline stylesheet (`serveTopologyHtml`)**: `serveTopologyHtml()` inlines the linked `/assets/*.css` stylesheet into `<style>` (escaping `</style` and invalidating cache on `cssMtimeMs`), injects the caller's non-secret `AuthSessionPayload` into `data-auth-session`, and responds with `Cache-Control: private, no-cache` and `Vary: Accept-Encoding, Cookie` (eliminating both the render-blocking CSS request and the serial `/topology/auth/session` round-trip).
- **Brother 2435 & Printer-MIB parsing invariants**: Decode Brother `5.5.8.0`/`5.5.10.0` with `['-Ox']` using 7-byte TLV (`[tag, subtype=0x01, len, ...beValue]`) without skipping `tag === 0x00` when `bytes[offset + 1] === 0x01`; map numeric IDs in col 2 for `5.5.52.*`/`5.5.54.*`; include `ifType = 7` (`IF_TYPE_ISO_CSMACD`) in both `sumPrinterNetOctets()` and `filterPhysicalMacs()`; prioritize `LANG_FAMILY_MAP` (col 2) over numeric strings in `PRT_INTERPRETER_TABLE` col 5; decode quoted Latin-1 hex error strings (`UTF-8 fatal -> ISO-8859-1`). Never permanently suppress tables that return 0 rows on a poll (`alerts[]`, `recent_errors[]`). In `applyPrinterEnrichment()`, never promote `arp_fallback` or `anchored+arp` nodes to status `'up'` (or attach stale telemetry / overwrite `last_seen_ts`) when `best.miss_count > 0`; keep anti-flap telemetry retention strictly for live FDB/Wi-Fi nodes.
- **Telegram `global:topology_move` anti-storm & port normalization invariants**: In `telegramEvaluator.ts`, track typed `AttachmentEntry` (`{ key, parentId }`) and `AttachmentTrack.confirmedParentId` instead of splitting colon-delimited `nodeId` strings; normalize port keys with `normalizeTopologyPortKey()` (strip `(...)` aliases, reuse `shortPortLabel()`, lowercase, remove internal spaces) while keeping `isRouterFallbackLinkLabel()` on the raw label; skip seeding (including on `isBaseline`) and reset candidates whenever source or target parent is in `health.failingManagedDeviceIds`; enforce post-baseline grace `nowTs - topologyBaselineTs < 2 * holdDownSec` only inside the confirmation branch; and batch storms (`>= 4` eligible moves) into a single `global:topology_move:batch` alert using `last_sent_ts !== null ? last_sent_ts : first_seen_ts` for cooldown gating.
- **Uplink port hardening, ancestor barrier & anti-ghost-hub invariants**: Keep `rootUplinkIfs` in `topologyTree.ts` strictly driven by `routerMacs` (never add label-only ports to `rootUplinkIfs`, or labeled downlinks break). Use `shouldReplaceDirectRouterCand()` symmetrically in both `collectRootUplinkPorts()` and `processSwitchFdbPort()` so downstream routers never replace root routers and ports labeled toward another managed device yield to unlabeled/target-matching ports. Demote indirect children on labeled ports to `rank = 3` instead of dropping them, and enforce the double ancestor barrier (`isUplinkCandidateToAncestor()` via `fdbDevIdsBySwitchPort` + `parentIfIndex` and `resolvePortLabelManagedDeviceId()`) in `assignFromCands()`. Compute `managedNameToId` once via `buildUniqueNameToId()` in `topologyBuilder.ts` and pass it as a **required** parameter (no silent fallback) through `PortLinkCtx`, `appendSwitchNodes()`, `appendSwitchAccessHosts()`, `iterActiveAccessPorts()`, `appendRouterAccessPorts()`, `buildRouterAccessPortMeta()`, and `isUplinkPort()` so labeled uplink ports never emit synthetic ghost hubs or match access devices when router MACs age out.
- **NAT/ARP IP ownership telemetry isolation**: Track full MAC sets per IP in `lanArpMacsByIp` (preserving dual-NIC ESXi hosts), check `isIpOwnedByOtherCanonicalNode()` before attaching IP-keyed `hostSnmpStats`/`winHostData`/`printerData`, isolate NATed AP clients via `collectNatIsolatedApIds()` (cycle-safe `parent_mac` propagation), and filter `!entry.mac && natIsolatedNodeIds?.has(node.id)` in `applyPrinterEnrichment()` so Wi-Fi clients behind NAT routers never inherit telemetry from LAN hosts sharing the same private IP. Also rebuild port anchors from DB (`rebuildPortAnchorsFromDb()`) inside `linkNodeIdentity()`.

## Key Files

- [auth.ts](auth.ts) — `AuthService` handling scrypt auth, rate limiting, sliding `HttpOnly` sessions, LRU cache, and role payloads.
- [config.ts](config.ts) — Environment settings loader (`AUTH_*`, `RETENTION_DAYS <= 365`), `stripIpv4Mapped`, CIDR allowlist matching, and MAC normalization helpers.
- [db.ts](db.ts) — SQLite WAL metrics storage (`SCHEMA_VERSION = 13`, `topology_move_logs`, `error_logs`, `auth_users`, `printer_samples`, Telegram tables), `auth_sessions`, hourly rollup tables, `cleanupOldChunked()`, `getConnection()`, `node_identities`, `port_anchors`, `v2..v12 → v13` migration, and node override persistence.
- [deviceEngineId.ts](deviceEngineId.ts) — Leaf SNMP engine ID normalization and derived node ownership helpers (`extractDerivedOwnerId`, `isDerivedFromDeviceId`).
- [deviceIdentity.ts](deviceIdentity.ts) — Physical router/switch identity matching, LAN-preferred IP promotion, and fixed-point deduplication.
- [errorLogDb.ts](errorLogDb.ts) — SQLite persistence for `error_logs` with independent `700`/`300` server/client quotas and atomic scalar-cutoff pruning.
- [errorLogRoutes.ts](errorLogRoutes.ts) — Authenticated HTTP handlers for `/topology/errors` (`POST`, rate-limited) and admin-only `/topology/admin/errors` (`GET`/`DELETE`).
- [logDbHelpers.ts](logDbHelpers.ts) — Shared SQLite log-store helpers (`escapeLikePattern`, `clampLogLimit`) reused by `errorLogDb.ts` and `topologyMoveLogDb.ts`.
- [historyExecutor.ts](historyExecutor.ts) — Single-flight worker executor with LRU 16 cache, timeout, and bounded respawn for `/topology/history`.
- [historyQueries.ts](historyQueries.ts) — Shared read-only SQL queries and formatters merging raw and hourly rollup history tables.
- [historyWorker.ts](historyWorker.ts) — Read-only WAL worker thread computing history JSON, Gzip, and ETag off the event loop.
- [ouiWorker.ts](ouiWorker.ts) — Worker thread parsing IEEE OUI registries off the event loop.
- [workerUrl.ts](workerUrl.ts) — Cross-platform `.ts`/`.js` worker module URL resolver.
- [dhcpClient.ts](dhcpClient.ts) — MikroTik RouterOS REST API DHCP lease collector and parser.
- [dhcpConflictParser.ts](dhcpConflictParser.ts) — RouterOS DHCP `conflict`/`busy` row extraction helper.
- [healthcheck.ts](healthcheck.ts) — Container HTTP healthcheck probe for `/health`.
- [httpClient.ts](httpClient.ts) — Bounded HTTP client with timeout, retry, and Digest authentication support.
- [httpJson.ts](httpJson.ts) — Shared JSON request/CSRF gate and optional Telegram `chat_id` parsing helpers for HTTP route modules.
- [ipUtils.ts](ipUtils.ts) — Pure IPv4/IPv6 public/private address classification helpers.
- [lruMap.ts](lruMap.ts) — Bounded insertion-order LRU helper for server-side in-memory caches and rate limiters.
- [main.ts](main.ts) — Native HTTP server entrypoint exposing all API endpoints (`GET`/`PUT /topology/settings`, `/topology/admin/users`, `/topology/me/telegram*`) and built UI assets.
- [userRoutes.ts](userRoutes.ts) — Admin-only HTTP route handlers for managed SQLite users and per-user `viewer` Telegram Chat ID whitelist (`/topology/admin/users`).
- [usersDb.ts](usersDb.ts) — SQLite `auth_users` schema (`SCHEMA_VERSION = 12`), generic `runInImmediateTx<T>`, case-insensitive `findChatIdOwnerInDb()`, and cascade delete helpers.
- [mloCorrelation.ts](mloCorrelation.ts) — Vendor-agnostic Wi-Fi 7 MLO and IP-less LAA /40 secondary-MAC correlation (`mld-link-addresses`, EasyMesh `linked_macs`, FDB deduplication).
- [nodeIdentityGuard.ts](nodeIdentityGuard.ts) — Leaf guard checking whether a node or MAC is already linked to another canonical node.
- [nvrClient.ts](nvrClient.ts) — Hikvision NVR ISAPI collector for camera status and disk health.
- [poller.ts](poller.ts) — Polling orchestrator, rate calculation, ETag caching, and device state management.
- [pollerDhcpCollector.ts](pollerDhcpCollector.ts) — RouterOS REST DHCP, ARP comments, Simple Queues, and Wi-Fi batch collector with change fingerprinting.
- [pollerOffline.ts](pollerOffline.ts) — Offline-node retention and anti-cascade transition helpers.
- [pollerSnapshotRestore.ts](pollerSnapshotRestore.ts) — Pure runtime-snapshot restoration helpers (warm host seeding and orphan/linked-MAC topology filtering).
- [pollerSettings.ts](pollerSettings.ts) — Runtime settings and threshold resolution/patch helpers extracted from `BridgeState`.
- [pollerTelegram.ts](pollerTelegram.ts) — Telegram opt-in alert wiring and collector-health snapshot builder extracted from `BridgeState`.
- [wolClient.ts](wolClient.ts) — Native `node:dgram` UDP :9 Wake-on-LAN broadcast sender and CIDR broadcast resolver.
- [pollerUtils.ts](pollerUtils.ts) — Shared polling types, CIDR host expansion, concurrency limiter, and rate helpers.
- [pollerWinCollector.ts](pollerWinCollector.ts) — Windows Exporter host polling coordinator with per-host backoff and optional `onSample` history hook.
- [portClassifier.ts](portClassifier.ts) — Switch port and multi-MAC topology classification logic.
- [printerConfig.ts](printerConfig.ts) — Printer SNMP credential/target parser, IP canonicalizer (`isIP()`, RFC 5952 IPv6), and fail-loud validator.
- [printerSnmpParsers.ts](printerSnmpParsers.ts) — Pure RFC 2790 / RFC 3805 / IANA-PRINTER-MIB / IF-MIB / Brother 2435 parsers.
- [pollerPrinterCollector.ts](pollerPrinterCollector.ts) — Optional LAN SNMP printer polling coordinator with backoff and `MAX_PRINTER_MISSES`.
- [pollerPrinterHelpers.ts](pollerPrinterHelpers.ts) — Printer LAN candidate discovery, collector status, and `/api/printers` payload builders.
- [routerArpComments.ts](routerArpComments.ts) — MikroTik RouterOS REST API static ARP comment collector and lease merger.
- [routerQueues.ts](routerQueues.ts) — MikroTik RouterOS REST API Simple Queue hierarchy collector and merger.
- [routerRestConfig.ts](routerRestConfig.ts) — Multi-router RouterOS v7 REST target and credential override parser.
- [routerRestHttp.ts](routerRestHttp.ts) — Shared MikroTik RouterOS REST API HTTP and primitive parsing helpers.
- [routerWifi.ts](routerWifi.ts) — MikroTik RouterOS REST API Wi-Fi registration table collector for direct-radio signal/band telemetry.
- [routerWifiParsers.ts](routerWifiParsers.ts) — Pure field parsers for RouterOS Wi-Fi registration rows (`mld-link-addresses`, band, RSSI).
- [snmpClient.ts](snmpClient.ts) — `net-snmp` CLI wrapper executing safe SNMPv2c/v3 walks and scalar gets.
- [snmpOids.ts](snmpOids.ts) — Numeric SNMP OID constants used by collectors and parsers.
- [snmpNeighborParsers.ts](snmpNeighborParsers.ts) — Pure parsers for LLDP remote neighbors and MikroTik Simple Queue SNMP tables.
- [snmpPortFormat.ts](snmpPortFormat.ts) — Switch port label formatting and SNMP device capability classification helpers.
- [snmpScalarParsers.ts](snmpScalarParsers.ts) — Pure scalar parsers for SNMP strings, integers, timeticks, and sizes.
- [snmpTableParsers.ts](snmpTableParsers.ts) — Pure key-value and interface row helpers for SNMP table outputs.
- [snmpStorageParsers.ts](snmpStorageParsers.ts) — Pure parsers for HOST-RESOURCES-MIB `hrStorageTable` memory and disk metrics.
- [snmpTypes.ts](snmpTypes.ts) — Shared TypeScript interfaces for SNMP table rows, metrics, and probed devices.
- [telegramClient.ts](telegramClient.ts) — Outgoing Telegram Bot API client with secret redaction, 15s batching, queue caps, rate limits, circuit breakers, and bounded shutdown.
- [telegramDb.ts](telegramDb.ts) — SQLite persistence helpers for per-user Telegram settings, per-alert mode subscriptions, and delivery state (`SCHEMA_VERSION = 12`).
- [telegramEvaluator.ts](telegramEvaluator.ts) — Stateful Telegram alert evaluator with RAM cache, silent startup baseline, hold-down, hysteresis, anti-cascade suppression, and topology-move tracking.
- [telegramFormat.ts](telegramFormat.ts) — Telegram HTML message formatting and `<= 4096` chunking (sole file exempted in `validate_no_emoji.ts`).
- [telegramRoutes.ts](telegramRoutes.ts) — Authenticated HTTP handlers for `/topology/me/telegram*` mounted before the admin-only gate.
- [sqlite-env.d.ts](sqlite-env.d.ts) — Ambient TypeScript module augmentation exposing Node 26 `Database` and `Statement` aliases.
- [temporal-env.d.ts](temporal-env.d.ts) — Ambient declaration for Node.js 26 native `Temporal.Now` API.
- [topologyAssembly.ts](topologyAssembly.ts) — Pure ARP indexing and override-enriched node pusher helpers.
- [topologyBuilder.ts](topologyBuilder.ts) — Topology graph payload builder and ETag hashing.
- [topologyMoveLogDb.ts](topologyMoveLogDb.ts) — SQLite persistence for `topology_move_logs` (schema v13) with configurable max row cap and atomic scalar-cutoff pruning.
- [topologyMoveLogRoutes.ts](topologyMoveLogRoutes.ts) — Admin-only HTTP handlers for `/topology/admin/topology-moves` (`GET`/`DELETE` with CSRF).
- [topologyNodes.ts](topologyNodes.ts) — Node builders for routers, switches, hosts, NVR cameras, and Wi-Fi devices.
- [topologyPrinter.ts](topologyPrinter.ts) — Printer telemetry enrichment and `arp_fallback` promotion helpers.
- [topologyRetained.ts](topologyRetained.ts) — Retained critical and offline node synthesis helpers.
- [topologySnapshot.ts](topologySnapshot.ts) — Non-secret runtime topology snapshot serializer and parser for instant warm restarts.
- [topologySnapshotDeviceParsers.ts](topologySnapshotDeviceParsers.ts) — Leaf device metrics and topology table parsing helpers extracted from `topologySnapshot.ts`.
- [topologySnapshotTopologyParsers.ts](topologySnapshotTopologyParsers.ts) — Leaf topology graph and collector status parsing helpers extracted from `topologySnapshot.ts`.
- [topologyTree.ts](topologyTree.ts) — Pure multi-device tree inference (LLDP/FDB/cache parent selection and depth computation).
- [tplinkAxProtocol.ts](tplinkAxProtocol.ts) — AX (non-SG) TP-Link HTTP protocol adapter using RSA PKCS#1 v1.5 and AES-128-CBC.
- [tplinkClassicProtocol.ts](tplinkClassicProtocol.ts) — Classic (`TplinkRouter` / `TplinkRouterC6U`) TP-Link HTTP protocol adapter using MD5/RSA login.
- [tplinkClient.ts](tplinkClient.ts) — High-level TP-Link EasyMesh/multi-dialect polling client.
- [tplinkHttpHelpers.ts](tplinkHttpHelpers.ts) — Shared leaf HTTP helpers and `TplinkHttpClient` interface for modular TP-Link adapters.
- [tplinkLuciBase.ts](tplinkLuciBase.ts) — Shared LuCI AES/stok session base class inherited by classic and AX TP-Link adapters.
- [tplinkParsers.ts](tplinkParsers.ts) — Pure TP-Link EasyMesh parsers and ghost duplicate filtering helpers.
- [tplinkProtocol.ts](tplinkProtocol.ts) — Native `node:crypto` TP-Link `TplinkRouterSG` protocol framing and encryption (ported from [`tplinkrouterc6u`](https://github.com/AlexandrErohin/TP-Link-Archer-C6U), [PyPI](https://pypi.org/project/tplinkrouterc6u/)).
- [tplinkProvider.ts](tplinkProvider.ts) — Multi-dialect TP-Link HTTP client factory mirroring `TplinkRouterProvider.get_client()`.
- [winExporterClient.ts](winExporterClient.ts) — Prometheus `windows_exporter` metric parser (`performancecounter` thermal zones and `dmi` serials).

## Work Guidance

- Extract cohesive helpers to keep cognitive complexity under Fallow limits.
- Prefer typed `Map` collections and explicit return types over loose object dictionaries.

## Verification

- `npm run build:server` — Compile server TypeScript to `dist/server/`.
- `npm test` — Execute Vitest test suites.

## Child DOX Index

This is a leaf directory containing all backend modules directly; no nested child `AGENTS.md` files exist.
