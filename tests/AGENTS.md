# Purpose

Vitest unit and integration test suites verifying `src/shared`, `src/server`, and `src/ui`.

## Ownership

Repository maintainers ensuring behavioral parity and coverage threshold compliance.

## Local Contracts

- Import test helpers strictly from `vite-plus/test`.
- Import `fast-check` using namespace syntax (`import * as fc from 'fast-check'`), not a default export.
- Always build `Settings` fixtures via `loadSettings({...})` (never hand-roll objects with `as Settings`: string `lanCidrs` instead of `ParsedCidr[]` silently drop every ARP row in `isIpInCidr`).
- Track opened `MetricsDB` instances in a module array and close them in `afterEach` so assertion failures never leak SQLite handles.
- Isolate `BridgeState` tests from ambient host `/proc/net/arp` using `state.setLocalArpReader(() => [])` and prefer public seams (`reloadPersistedState()`, `runDailyCleanup(nowSec)`, `rebuildTopology(nowTs, [])`) over private `as unknown as` casts.

## Key Files

- [activity-intervals.test.ts](activity-intervals.test.ts) — Unit and SQLite tests for RLE online/offline activity clipping, summary computation, day slicing, atomic transitions, and pruning.
- [auth.test.ts](auth.test.ts) — Unit/integration tests for auth config validation, SQLite `v5 → v6` migration, hourly rollups, chunked abortable cleanup, and `AuthService` sliding sessions/revocation.
- [db-migration-v4.test.ts](db-migration-v4.test.ts) — SQLite `v3 → v4 → v5 → v6 → v7` migration, `node_identities`, and snapshot compatibility tests.
- [db-migration-v7.test.ts](db-migration-v7.test.ts) — SQLite `v6 → v7` `printer_samples` migration, `ui_thresholds_v1` backfill, and retention tests.
- [db-migration-v9.test.ts](db-migration-v9.test.ts) — SQLite `v8 → v9` `auth_users` migration, legacy viewer session purge, `findChatIdOwnerInDb()`, and cascade delete tests.
- [db-migration-v10.test.ts](db-migration-v10.test.ts) — SQLite `v9 → v10` unified per-alert `mode` migration and constraint tests.
- [db-migration-v11.test.ts](db-migration-v11.test.ts) — SQLite `v10 → v11` non-destructive migration, `notify_ip_conflict`, alert splits, default-ON printer overrides, and `v9 → v11` idempotency tests.
- [db-migration-v12.test.ts](db-migration-v12.test.ts) — SQLite `v11 → v12` additive `error_logs` migration, `700`/`300` quota pruning, LIKE escaping, redaction, and Markdown formatter tests.
- [db-migration-v14.test.ts](db-migration-v14.test.ts) — SQLite `v13 → v14` additive `security_anomaly_logs` + `notify_security_anomaly` migration, row pruning, and `pruneTelegramDeliveryState` tests.
- [db-migration-v15.test.ts](db-migration-v15.test.ts) — SQLite `v14 → v15` additive optical/error columns + `meta.ui_thresholds_v1` backfill and history query tests.
- [db-migration-v16.test.ts](db-migration-v16.test.ts) — SQLite `v15 → v16` additive `node_activity_intervals` and `telegram_send_logs` migration, constraint, and reopen tests.
- [synthetic-limits-perf.test.ts](synthetic-limits-perf.test.ts) — Synthetic 1000+ element scale, query latency, UI rendering, and limit/retention cleanup tests for activity intervals and Telegram send logs.
- [telegram-send-logs.test.ts](telegram-send-logs.test.ts) — SQLite and `TelegramEvaluator.onDeliveryConfirmed()` tests for general Telegram send history logging and pruning.
- [ui-activity-timeline.test.ts](ui-activity-timeline.test.ts) — JSDOM tests for `mountActivityTimeline()` Option C KPIs, HTML tooltip bars, retention range gating, and error states.
- [link-quality.test.ts](link-quality.test.ts) — Unit tests for `evaluatePortQuality`, `mergeLinkQuality`, uplink `100M` scoping, and `getNodeAlerts` `link_quality` emission.
- [server-users-http.test.ts](server-users-http.test.ts) — HTTP integration tests for `/topology/admin/users` RBAC, uniqueness, self-lockout protection, reset, ban revocation, and cascade delete.
- [server-errors-http.test.ts](server-errors-http.test.ts) — HTTP integration tests for `/topology/errors` and `/topology/admin/errors` explicit `resolvedUser` auth guard, body cap, and rate limiting.
- [security-anomaly-detector.test.ts](security-anomaly-detector.test.ts) — Pure unit tests for `sysname_drift`, `managed_identity_mismatch`, `mac_spoof_simultaneous`, and `mac_spoof_flapping` detection.
- [security-anomaly-http.test.ts](security-anomaly-http.test.ts) — HTTP integration tests for `/topology/admin/security-anomalies` RBAC, CSRF, filtering, and `BridgeState` forensic baseline preservation.
- [sensor-interfaces.test.ts](sensor-interfaces.test.ts) — Unit tests for `tcpdump -D` parsing, `any` rejection, kernel BPF builder, stderr filter, and daemon config validation.
- [sensor-pcap-and-decoders.test.ts](sensor-pcap-and-decoders.test.ts) — Unit and `fast-check` fuzz tests for classic pcap LE/BE reading, 802.1Q ARP/GARP, DHCP Opt 55/60/12 & rogue offers, and `stripRoutedGatewayMac`.
- [sensor-routes-and-store.test.ts](sensor-routes-and-store.test.ts) — Unit tests for shared sensor validation, `sensorConfig`, `SensorStore` LRU/TTL, `ALLOWED_DHCP_SERVERS`, and `sensor_arp_spoof` detection.
- [ui-users.test.ts](ui-users.test.ts) — JSDOM tests for `Opciones → Usuarios`, WCAG 2.2 `tablist`/`tabpanel` keyboard nav, inline password reset, and 2-step delete.
- [ui-toast.test.ts](ui-toast.test.ts) — JSDOM tests for the global toast host (`popover="manual"`, persistent `aria-live`, FIFO cap, dedupe, and pause-on-hover/focus).
- [ui-errors-tab.test.ts](ui-errors-tab.test.ts) — JSDOM tests for `Opciones → Errores` filtering, row selection, Markdown/JSON copy fallback, and inline clear confirmation.
- [ui-loading-state.test.ts](ui-loading-state.test.ts) — JSDOM tests for `loadingState.ts` (`<progress>`, `inert` focus rescue, VoiceOver `\u00A0` toggle, retry card) and `createAsyncPanel` (`queryKey`, `fetchSeq`, `setData`, 401, `reset`).
- [printer-config-and-poller.test.ts](printer-config-and-poller.test.ts) — Periodic `collectDhcpOnce()`, printer collector backoff/eviction, topology enrichment, and `GET /api/printers` tests.
- [printer-snmp-parsers.test.ts](printer-snmp-parsers.test.ts) — Pure unit tests for OID denylist, `printerConfig.ts`, RFC 2790/3805/IANA-PRINTER-MIB, and Brother 2435 parsers.
- [ui-printer.test.ts](ui-printer.test.ts) — UI tests for printer icon resolution, alert dedup, Spanish formatters, geometry, and reset-safe page delta.
- [history-worker.test.ts](history-worker.test.ts) — Worker URL resolution, OUI worker parsing, and real WAL `WorkerHistoryExecutor` single-flight/LRU/invalidation tests.
- [http-auth.test.ts](http-auth.test.ts) — End-to-end HTTP authentication, RBAC (`401`/`403`), CSRF, `X-Forwarded-Proto: https` cookie, and rate-limit tests.
- [device-identity.test.ts](device-identity.test.ts) — Canonical `dev:<MAC>` identity, serial sanitization, and multi-IP pair consolidation tests.
- [ip-conflicts.test.ts](ip-conflicts.test.ts) — Active ARP clash, flip-flop, and scoped DHCP conflict detection tests.
- [linked-mac-intruder.test.ts](linked-mac-intruder.test.ts) — Regression tests for linked secondary MAC eviction, offline suppression, stale DB pruning, and snapshot filtering.
- [node-trust-model.test.ts](node-trust-model.test.ts) — Unit/integration tests for schema v2 reset, CHECK constraints, shared intruder BFS, HTTP 400/404 contracts, offline pruning/countdown reset, anti-cascade bypass, `deletedDuringPoll`, UI alerts/badges, and router un-save dialog.
- [port-anchors.test.ts](port-anchors.test.ts) — SQLite `v4 → v5` `port_anchors` migration, pruning, auto-anchoring, AP exclusion, `wifiData.stale` freeze, and hypervisor retention tests.
- [server-clients.test.ts](server-clients.test.ts) — Unit tests for DHCP, NVR, and Windows exporter client parsers.
- [server-collectors-mock.test.ts](server-collectors-mock.test.ts) — Mock HTTP integration tests for DHCP, NVR Digest, TP-Link RSA/AES, and main HTTP routes.
- [server-core.test.ts](server-core.test.ts) — Unit tests for server config loading, CIDR checks, and SQLite DB operations.
- [server-http-and-health.test.ts](server-http-and-health.test.ts) — Unit tests for HTTP client, Digest auth, and container healthcheck.
- [server-http-security.test.ts](server-http-security.test.ts) — Integration tests for HTTP endpoints and CIDR/auth security rules.
- [server-live-bugfixes.test.ts](server-live-bugfixes.test.ts) — Regression tests for `winHostData` merging, IP-less LAA `wifi_client` collapsing, and SwOS `mtxrGaugeTable` temperature parsing.
- [device-identity-dedup.test.ts](device-identity-dedup.test.ts) — Unit and integration tests for physical device identity normalization, deduplication, snapshot round-trip, and derived child (`wan:`/`hub:`) orphan eviction.
- [topology-multi-router.test.ts](topology-multi-router.test.ts) — Unit tests for dynamic multi-router hierarchy inference, cycle removal, `wan_arp` fallback, and `lastParents` non-persistence.
- [ui-wan-lateral-layout.test.ts](ui-wan-lateral-layout.test.ts) — Unit tests for generic left-side WAN card placement, horizontal/orthogonal link routing, and pill label coordinates.
- [ui-layout-compaction.test.ts](ui-layout-compaction.test.ts) — Unit tests for generic sibling compaction, corridor alignment, lateral WAN clearance, host/ARP separation, and recursive compaction invariants.
- [server-poller-and-tplink.test.ts](server-poller-and-tplink.test.ts) — Integration tests for `BridgeState` polling lifecycle, cooldown, and TP-Link error paths.
- [poller-link-quality.test.ts](poller-link-quality.test.ts) — Unit and `BridgeState` integration tests for `computeErrorRatePerMin`, counter-wrap/reboot guards, and optical DDM evaluation.
- [snmp-optical-parsers.test.ts](snmp-optical-parsers.test.ts) — Pure parser tests for `MIKROTIK-MIB` optical DDM rows and RFC 3635 `dot3StatsDuplexStatus`.
- [swos-optical-client.test.ts](swos-optical-client.test.ts) — Unit tests for SwOS/SwOS Lite `/sfp.b` parsing, `0.1 uW -> dBm` conversion, and `SWOS_HTTP_*` config validation.
- [ui-link-quality.test.ts](ui-link-quality.test.ts) — JSDOM tests for SVG link quality strokes, pill micro-badges, `Salud` table column, and negative-dBm history charts.
- [server-telegram-client.test.ts](server-telegram-client.test.ts) — Unit tests for `TelegramClient` batching, rate limiting, circuit breaker, cancellation, and formatting.
- [server-telegram-db.test.ts](server-telegram-db.test.ts) — SQLite v7→v8 migration, per-user settings, subscription caps, and delivery-state persistence tests.
- [server-telegram-evaluator.test.ts](server-telegram-evaluator.test.ts) — Unit tests for `TelegramEvaluator` silent baseline, hold-down, anti-cascade suppression, collector-health freezing, and topology moves.
- [server-telegram-http.test.ts](server-telegram-http.test.ts) — HTTP integration tests for `/topology/me/telegram*` RBAC, validation, CSRF, and bulk delta endpoints.
- [shared-alert-registry.test.ts](shared-alert-registry.test.ts) — Unit tests for the dynamic alert registry, applicability rules, and shared `nodeAlerts` derivation.
- [ui-telegram.test.ts](ui-telegram.test.ts) — JSDOM tests for `detailTelegramEditor`, `telegramSettingsTab`, bulk tri-state deltas, and role gating.
- [server-snmp-client.test.ts](server-snmp-client.test.ts) — Mocked `execFile` tests for `SnmpClient` discovery, metrics, topology, LLDP, and QNAP probes.
- [snmp-aruba-1960-ports.test.ts](snmp-aruba-1960-ports.test.ts) — Aruba 1960 physical port filtering (`1/N` + `ifType=6`) vs non-Aruba pass-through tests.
- [server-topology-and-main.test.ts](server-topology-and-main.test.ts) — Integration tests for topology assembly and all HTTP API/topology routes.
- [server-tplink.test.ts](server-tplink.test.ts) — Unit tests for TP-Link protocol framing and client deduplication.
- [tplink-multi-host.test.ts](tplink-multi-host.test.ts) — Multi-host `TPLINK_HOST` normalization, concurrent polling/partial-failure cache, `controller_ip` WAN MAC resolution, and NAT isolation tests.
- [shared-format.test.ts](shared-format.test.ts) — Unit tests for shared formatting and MAC normalization utilities.
- [thresholds-and-settings.test.ts](thresholds-and-settings.test.ts) — Unit/integration tests for unique alert icons, per-`DeviceKind` thresholds, strict 1:1 alert mapping, fail-loud validation, `cleanupOld()` override, and `GET`/`PUT /topology/settings`.
- [topology-matrix.test.ts](topology-matrix.test.ts) — Layer 1 deterministic 3-way and 2-way covering arrays for tree inference and payload assembly.
- [topology-metamorphic.test.ts](topology-metamorphic.test.ts) — Layer 4a metamorphic tests (MR1-MR4: permutation, MAC renaming, multi-MAC noise, leaf aging).
- [topology-pbt.test.ts](topology-pbt.test.ts) — Layer 2 `fast-check` property-based tests validating structural invariants (I1-I5).
- [topology-stateful.test.ts](topology-stateful.test.ts) — Layer 3 `fast-check` stateful model-based tests (`fc.commands` / `fc.modelRun`) for offline retention, anti-cascade, cleanup, and restart.
- [ui-history-and-render.test.ts](ui-history-and-render.test.ts) — JSDOM tests for history charts, status bar, tooltip, pills, and detail tables.
- [ui-detail-labels.test.ts](ui-detail-labels.test.ts) — Unit tests covering all Spanish label formatters, composite `node.source` tokens, firmware fallbacks, and technical hints.
- [ui-layout-pbt.test.ts](ui-layout-pbt.test.ts) — Layer 4b `fast-check` geometric invariants (G1-G3) on `computeLayout()` and `buildLinkPath()`.
- [ui-login-prefs.test.ts](ui-login-prefs.test.ts) — JSDOM tests for `localPrefs`, Option B `loginView`, fail-closed auth bootstrap, `401`/`403` handling, `detailPanel`/`rendererCards` viewer gating, X-axis charts, and per-range `If-None-Match` history caching.
- [ui-plugin-interactions.test.ts](ui-plugin-interactions.test.ts) — JSDOM tests for widget pan/zoom, tab switching, refresh cooldown, and `index.ts` bootstrap.
- [ui-topology.test.ts](ui-topology.test.ts) — JSDOM tests for topology layout, gauges, detail panel, and renderer.
- [wol-modal.test.ts](wol-modal.test.ts) — JSDOM tests for Option F `.sb-anchor-tab`, detail panel WoL slot ordering, and native `<dialog>` confirmation modal.
- [wol.test.ts](wol.test.ts) — Unit and HTTP integration tests for `shared/wol`, `wolClient`, CSRF gates, rate limits, and `POST/PUT /topology/node-wol`.
- [helpers/topologyArbitraries.ts](helpers/topologyArbitraries.ts) — Shared `fast-check` graph generators (`treeGraphArb`, `dagGraphArb`, `cyclicGraphArb`) and `PBT_RUNS` / `PBT_SEED` config resolver.
- [helpers/topologyInvariants.ts](helpers/topologyInvariants.ts) — Shared pure invariant validators for topology graphs and payload uniqueness.

## Work Guidance

- Target at least 85% V8 statement coverage across `src/`.
- Mock external network calls and `net-snmp` executions deterministically.
- Control property-based test depth and replay via `PBT_RUNS` (default `100`) and `PBT_SEED`.

## Verification

- `npm test` — Run all Vitest test suites.
- `npm run test:coverage` — Run tests with V8 coverage reporting.
- `npm run test:matrix:deep` — Run extended (`PBT_RUNS=500`) topology PBT, MBT, metamorphic, and layout suites.

## Child DOX Index

- [helpers/AGENTS.md](helpers/AGENTS.md) — Shared `fast-check` graph arbitraries, fixture builders, and pure invariant validators.
