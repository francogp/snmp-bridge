# Purpose

Node.js 26 backend server, telemetry collectors, SQLite persistence, and HTTP API for `snmp-bridge`.

## Ownership

Backend engineers maintaining polling, storage, security, and device protocol adapters.

## Local Contracts

- Use native Node.js 26 APIs (`node:sqlite`, `node:http`, `node:crypto`, `node:child_process`) and `undici`.
- Keep all credentials and device secrets out of source code and logs.
- Enforce fail-loud validation on domain identifiers and CIDR access checks on HTTP endpoints.
- Replace `__REFRESH_SECONDS__` (not `__UI_REFRESH_SECONDS__`) when serving `dist/ui/index.html`, escape HTML attributes (`&`, `<`, `>`, `"`) for `__SITE_NAME__`, and verify static asset paths against `DIST_UI_DIR + path.sep` (not a bare prefix match).
- **Offline transition & anti-cascade semantics**: `offline_nodes` tracks absence from `payload.nodes` (not nodes still present as `'down'` or `'stale'`). Only nodes passing `isNodeLiveConnected()` (non-retained, `status !== 'down' && status !== 'stale'`) advance `lastOnlineTs` and clear `offline_nodes`. Suppress child offline transitions when `prevLink?.source` is not live-connected, evict orphans once `isParentTracked()` is false, and skip `offline_nodes` for `critical` nodes (already covered by `critical_retained`).
- **Tree inference frontier expansion**: in `topologyTree.ts`, Pass 2 must expand strictly from root-anchored switches (`rootRouterIds.has(pid) || parentMap.has(pid)`) before fallback Pass 3/4 so unparented access switches can never hijack unanchored core switches.
- **Cross-layer MAC deduplication**: `appendRetainedCriticalNodes()` must add `retainedMac` back into `seenMacs`, and `appendWifiNodes()` must check/update `placedMacs` so no normalized MAC is emitted twice across FDB/ARP/Wi-Fi/retained layers.
- **Deterministic seams & `Temporal`**: honor `input.nowTs` for `generated_at`/`etag` in `buildTopologyPayload()`, expose `reloadPersistedState()`, `runDailyCleanup(nowSec?)`, and `setLocalArpReader()` on `BridgeState` for deterministic tests, and use Node.js 26 `Temporal` API instead of `Date` / `Date.now()`.

## Key Files

- [config.ts](config.ts) — Environment settings loader, CIDR allowlist matching, and MAC normalization helpers.
- [criticalNodes.ts](criticalNodes.ts) — Critical-node snapshot builders and change-detection helpers.
- [db.ts](db.ts) — SQLite WAL metrics storage, retention pruning, history queries, and node override persistence.
- [dhcpClient.ts](dhcpClient.ts) — MikroTik RouterOS REST API DHCP lease collector and parser.
- [healthcheck.ts](healthcheck.ts) — Container HTTP healthcheck probe for `/health`.
- [httpClient.ts](httpClient.ts) — Bounded HTTP client with timeout, retry, and Digest authentication support.
- [ipUtils.ts](ipUtils.ts) — Pure IPv4/IPv6 public/private address classification helpers.
- [main.ts](main.ts) — Native HTTP server entrypoint exposing all API endpoints and built UI assets.
- [nvrClient.ts](nvrClient.ts) — Hikvision NVR ISAPI collector for camera status and disk health.
- [poller.ts](poller.ts) — Polling orchestrator, rate calculation, ETag caching, and device state management.
- [pollerUtils.ts](pollerUtils.ts) — Shared polling types, CIDR host expansion, concurrency limiter, and rate helpers.
- [pollerWinCollector.ts](pollerWinCollector.ts) — Windows Exporter and Hardware Exporter host polling coordinator with backoff.
- [portClassifier.ts](portClassifier.ts) — Switch port and multi-MAC topology classification logic.
- [snmpClient.ts](snmpClient.ts) — `net-snmp` CLI wrapper executing safe SNMPv2c/v3 walks and scalar gets.
- [snmpOids.ts](snmpOids.ts) — Numeric SNMP OID constants used by collectors and parsers.
- [snmpParsers.ts](snmpParsers.ts) — Pure parsers for SNMP tables, LLDP, and ports.
- [snmpStorageParsers.ts](snmpStorageParsers.ts) — Pure parsers for HOST-RESOURCES-MIB `hrStorageTable` memory and disk metrics.
- [snmpTypes.ts](snmpTypes.ts) — Shared TypeScript interfaces for SNMP table rows, metrics, and probed devices.
- [sqlite-env.d.ts](sqlite-env.d.ts) — Ambient TypeScript module augmentation exposing Node 26 `Database` and `Statement` aliases.
- [temporal-env.d.ts](temporal-env.d.ts) — Ambient declaration for Node.js 26 native `Temporal.Now` API.
- [topologyAssembly.ts](topologyAssembly.ts) — Pure ARP indexing and override-enriched node pusher helpers.
- [topologyBuilder.ts](topologyBuilder.ts) — Topology graph payload builder and ETag hashing.
- [topologyNodes.ts](topologyNodes.ts) — Node builders for routers, switches, hosts, NVR cameras, and Wi-Fi devices.
- [topologyRetained.ts](topologyRetained.ts) — Retained critical and offline node synthesis helpers.
- [topologyTree.ts](topologyTree.ts) — Pure multi-device tree inference (LLDP/FDB/cache parent selection and depth computation).
- [tplinkClient.ts](tplinkClient.ts) — High-level TP-Link EasyMesh/SG polling client.
- [tplinkParsers.ts](tplinkParsers.ts) — Pure TP-Link EasyMesh parsers and ghost duplicate filtering helpers.
- [tplinkProtocol.ts](tplinkProtocol.ts) — Native `node:crypto` TP-Link protocol framing and encryption helpers.
- [winExporterClient.ts](winExporterClient.ts) — Prometheus `windows_exporter` and hardware exporter metric parser.

## Work Guidance

- Extract cohesive helpers to keep cognitive complexity under Fallow limits.
- Prefer typed `Map` collections and explicit return types over loose object dictionaries.

## Verification

- `npm run build:server` — Compile server TypeScript to `dist/server/`.
- `npm test` — Execute Vitest test suites.

## Child DOX Index

This is a leaf directory containing all backend modules directly; no nested child `AGENTS.md` files exist.
