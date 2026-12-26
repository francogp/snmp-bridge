# Purpose

Vitest unit and integration test suites verifying `src/shared`, `src/server`, and `src/ui`.

## Ownership

Repository maintainers ensuring behavioral parity and coverage threshold compliance.

## Local Contracts

- Import test helpers strictly from `vite-plus/test`.
- Keep legacy Python reference tests (`tests/test_*.py`) untouched until live parity verification is complete.
- Import `fast-check` using namespace syntax (`import * as fc from 'fast-check'`), not a default export.
- Always build `Settings` fixtures via `loadSettings({...})` (never hand-roll objects with `as Settings`: string `lanCidrs` instead of `ParsedCidr[]` silently drop every ARP row in `isIpInCidr`).
- Track opened `MetricsDB` instances in a module array and close them in `afterEach` so assertion failures never leak SQLite handles.
- Isolate `BridgeState` tests from ambient host `/proc/net/arp` using `state.setLocalArpReader(() => [])` and prefer public seams (`reloadPersistedState()`, `runDailyCleanup(nowSec)`, `rebuildTopology(nowTs, [])`) over private `as unknown as` casts.

## Key Files

- [auth.test.ts](auth.test.ts) — Unit/integration tests for auth config validation, SQLite `v5 → v6` migration, hourly rollups, chunked abortable cleanup, and `AuthService` sliding sessions/revocation.
- [db-migration-v4.test.ts](db-migration-v4.test.ts) — SQLite `v3 → v4 → v5 → v6 → v7` migration, `node_identities`, and snapshot compatibility tests.
- [db-migration-v7.test.ts](db-migration-v7.test.ts) — SQLite `v6 → v7` `printer_samples` migration, `ui_thresholds_v1` backfill, and retention tests.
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
- [server-poller-and-tplink.test.ts](server-poller-and-tplink.test.ts) — Integration tests for `BridgeState` polling lifecycle, cooldown, and TP-Link error paths.
- [server-snmp-client.test.ts](server-snmp-client.test.ts) — Mocked `execFile` tests for `SnmpClient` discovery, metrics, topology, LLDP, and QNAP probes.
- [server-topology-and-main.test.ts](server-topology-and-main.test.ts) — Integration tests for topology assembly and all HTTP API/topology routes.
- [server-tplink.test.ts](server-tplink.test.ts) — Unit tests for TP-Link protocol framing and client deduplication.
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
