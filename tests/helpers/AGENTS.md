# Purpose

Shared `fast-check` arbitraries, typed fixture builders, and pure topology invariant validators for test suites in `tests/`.

## Ownership

Repository maintainers adding or evolving topology matrix, PBT, MBT, or metamorphic tests.

## Local Contracts

- Import test helpers strictly from `vite-plus/test` and `fast-check`.
- Keep all fixtures strictly typed with zero loose casts.

## Key Files

- [topologyArbitraries.ts](topologyArbitraries.ts) — Graph generators (`treeGraphArb`, `dagGraphArb`, `cyclicGraphArb`), typed fixture builders, and `PBT_RUNS` / `PBT_SEED` config resolver.
- [topologyInvariants.ts](topologyInvariants.ts) — Pure structural invariant assertions (acyclicity, root reachability, uniqueness, single switch parent).

## Work Guidance

- Keep generators bounded (`<= 12` nodes in fast tier) to maintain fast Vitest feedback.
- Deep-clone mutated inputs (`sw.macs`, `lastParents`) between repeated `buildTopologyPayload()` or `inferMultiDeviceTree()` calls.

## Verification

- `npm run test:coverage` — Run all Vitest suites including helpers.
- `npm run auditor:full` — Verify strict typing, duplication hygiene, and DOX integrity.

## Child DOX Index

This is a leaf directory; no nested child `AGENTS.md` files exist.
