# Purpose

Node.js 26 backend server, telemetry collectors, SQLite persistence, and HTTP API for `snmp-bridge`.

## Ownership

Backend engineers maintaining polling, storage, security, and device protocol adapters.

## Local Contracts

- Use native Node.js 26 APIs (`node:sqlite`, `node:http`, `node:crypto`, `node:child_process`) and `undici`.
- Keep all credentials and device secrets out of source code and logs.
- Enforce fail-loud validation on domain identifiers and CIDR access checks on HTTP endpoints.
- Replace `__REFRESH_SECONDS__` (not `__UI_REFRESH_SECONDS__`) when serving `dist/ui/index.html`, escape HTML attributes (`&`, `<`, `>`, `"`) for `__SITE_NAME__`, and verify static asset paths against `DIST_UI_DIR + path.sep` (not a bare prefix match).

## Key Files

- [config.ts](config.ts) — Environment settings loader, CIDR allowlist matching, and MAC normalization helpers.
- [db.ts](db.ts) — SQLite WAL metrics storage, retention pruning, history queries, and node override persistence.
- [dhcpClient.ts](dhcpClient.ts) — MikroTik RouterOS REST API DHCP lease collector and parser.
- [healthcheck.ts](healthcheck.ts) — Container HTTP healthcheck probe for `/health`.
- [httpClient.ts](httpClient.ts) — Bounded HTTP client with timeout, retry, and Digest authentication support.
- [main.ts](main.ts) — Native HTTP server entrypoint exposing all API endpoints and built UI assets.
- [nvrClient.ts](nvrClient.ts) — Hikvision NVR ISAPI collector for camera status and disk health.
- [poller.ts](poller.ts) — Polling orchestrator, rate calculation, ETag caching, and device state management.
- [portClassifier.ts](portClassifier.ts) — Switch port and multi-MAC topology classification logic.
- [snmpClient.ts](snmpClient.ts) — `net-snmp` CLI wrapper executing safe SNMPv2c/v3 walks and scalar gets.
- [snmpOids.ts](snmpOids.ts) — Numeric SNMP OID constants used by collectors and parsers.
- [snmpParsers.ts](snmpParsers.ts) — Pure parsers for SNMP tables, LLDP, and ports.
- [snmpStorageParsers.ts](snmpStorageParsers.ts) — Pure parsers for HOST-RESOURCES-MIB `hrStorageTable` memory and disk metrics.
- [snmpTypes.ts](snmpTypes.ts) — Shared TypeScript interfaces for SNMP table rows, metrics, and probed devices.
- [sqlite-env.d.ts](sqlite-env.d.ts) — Ambient TypeScript module augmentation exposing Node 26 `Database` and `Statement` aliases.
- [temporal-env.d.ts](temporal-env.d.ts) — Ambient declaration for Node.js 26 native `Temporal.Now` API.
- [topologyBuilder.ts](topologyBuilder.ts) — Multi-device tree inference and topology graph payload builder.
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
