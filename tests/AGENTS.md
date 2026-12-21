# Purpose

Vitest unit and integration test suites verifying `src/shared`, `src/server`, and `src/ui`.

## Ownership

Repository maintainers ensuring behavioral parity and coverage threshold compliance.

## Local Contracts

- Import test helpers strictly from `vite-plus/test`.
- Keep legacy Python reference tests (`tests/test_*.py`) untouched until live parity verification is complete.

## Key Files

- [server-clients.test.ts](server-clients.test.ts) — Unit tests for DHCP, NVR, and Windows exporter client parsers.
- [server-collectors-mock.test.ts](server-collectors-mock.test.ts) — Mock HTTP integration tests for DHCP, NVR Digest, TP-Link RSA/AES, and main HTTP routes.
- [server-core.test.ts](server-core.test.ts) — Unit tests for server config loading, CIDR checks, and SQLite DB operations.
- [server-http-and-health.test.ts](server-http-and-health.test.ts) — Unit tests for HTTP client, Digest auth, and container healthcheck.
- [server-http-security.test.ts](server-http-security.test.ts) — Integration tests for HTTP endpoints and CIDR/auth security rules.
- [server-poller-and-tplink.test.ts](server-poller-and-tplink.test.ts) — Integration tests for `BridgeState` polling lifecycle, cooldown, and TP-Link error paths.
- [server-snmp-client.test.ts](server-snmp-client.test.ts) — Mocked `execFile` tests for `SnmpClient` discovery, metrics, topology, LLDP, and QNAP probes.
- [server-topology-and-main.test.ts](server-topology-and-main.test.ts) — Integration tests for topology assembly and all HTTP API/topology routes.
- [server-tplink.test.ts](server-tplink.test.ts) — Unit tests for TP-Link protocol framing and client deduplication.
- [shared-format.test.ts](shared-format.test.ts) — Unit tests for shared formatting and MAC normalization utilities.
- [ui-history-and-render.test.ts](ui-history-and-render.test.ts) — JSDOM tests for history charts, status bar, tooltip, pills, and detail tables.
- [ui-plugin-interactions.test.ts](ui-plugin-interactions.test.ts) — JSDOM tests for widget pan/zoom, tab switching, refresh cooldown, prefs toggle, and `index.ts` bootstrap.
- [ui-topology.test.ts](ui-topology.test.ts) — JSDOM tests for topology layout, gauges, detail panel, and renderer.

## Work Guidance

- Target at least 85% V8 statement coverage across `src/`.
- Mock external network calls and `net-snmp` executions deterministically.

## Verification

- `npm test` — Run all Vitest test suites.
- `npm run test:coverage` — Run tests with V8 coverage reporting.

## Child DOX Index

This is a leaf directory containing test suites directly; no nested child `AGENTS.md` files exist.
