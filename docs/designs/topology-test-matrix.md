# Design: Graph, Topology, and Lifecycle Test Matrix for `snmp-bridge`

- **Author:** Franco Gastón Pellegrini
- **Date:** 2026-12-22
- **Status:** Final (resolved after EGM Goldfish Review: B1-B6, M1-M8, N1-N5)

---

## 1. The Problem

In `snmp-bridge`, the network topology graph is built from heterogeneous sources (SNMP routers/switches, LLDP, FDB/ARP tables, NVR, EasyMesh Wi-Fi, `lastParents` cache, `node_overrides`, and 72-hour offline retention) and rendered onto an interactive SVG (`src/ui/layout.ts`, `src/ui/layoutAnchors.ts`, `src/ui/rendererLinks.ts`).

Point-by-point manual tests are no longer sufficient:

- **Combinatorial explosion:** enumerating all combinations of routers, switches, LLDP/FDB evidence, statuses (`up`/`arp`/`stale`/`down`), flags (`critical`/`ignore_alerts`), and duplicate MACs leaves gaps.
- **Temporal sequence bugs:** the costliest defects arise across multi-cycle sequences (e.g., child moving parent while the old parent goes down, switch turning `stale`, container restart, and 72-hour expiry).
- **Brittle or tautological tests:** reaching into private state or recomputing production logic inside assertions hides real regressions.
- **Unproven test effectiveness:** `v8` line coverage does not prove tests fail when a critical condition in `inferMultiDeviceTree()`, `BridgeState.rebuildTopology()` (which calls the private `syncOfflineTransitions()`), or `computeLayout()` is broken.

---

## 2. Overview

Build a **4-layer test matrix** inside Vitest (complemented by Playwright and `fallow mutation`) covering static graphs, dynamic sequences, and UI layout geometry, aligned with all 12 installed testing and QA skills:

| Layer / Skill                                           | Role in the Matrix                                                                                                                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Covering Arrays (2-way / 3-way)**                     | Deterministic tabular cases for critical topology interactions (routers x switches x LLDP/FDB evidence x `lastParents` cache x flags x MAC).                                                     |
| **Property-Based Testing (`fast-check`)**               | Tree, DAG, and cyclic graph generators with automatic shrinking to validate hard invariants on `inferMultiDeviceTree()` and `buildTopologyPayload()`.                                            |
| **Model-Based Testing (`fc.commands` + `fc.modelRun`)** | Random dynamic sequences (connect, disconnect, `stale`, `down`, move parent, mark critical, advance clock, daily cleanup, restart) checked against a simplified reference model.                 |
| **Metamorphic Testing + UI Layout**                     | Metamorphic relations (input permutation, MAC renaming, hypervisor multi-MAC noise, monotonic aging) and geometric invariants on `computeLayout()` / `rendererLinks.ts`.                         |
| **`tdd`**                                               | Test only at confirmed public seams with independent expected values (no tautologies or private coupling).                                                                                       |
| **`vitest`**                                            | Fast Vite-native execution (`vp test`), tags/filters for fast vs. extended runs, `v8` coverage, and isolated fixtures cleaned up in `afterEach`.                                                 |
| **`fallow-mutation`**                                   | Periodic verification starting with `fallow mutation --plan` and bounded runs on strictly pure modules (`layout.ts`, `layoutAnchors.ts`, `inferMultiDeviceTree`) without `--allow-side-effects`. |
| **`vue-testing-best-practices`**                        | UI/DOM interaction testing and clean mocking guidelines for `tests/ui-*.test.ts`.                                                                                                                |
| **`playwright-cli`**                                    | Targeted E2E browser verification (`e2e/`) of scrollbars, cards, panels, and real SVG layout.                                                                                                    |
| **`systematic-debugging`**                              | RED-GREEN triage protocol when `fast-check` finds a minimal counterexample (reproduce via `PBT_SEED` before editing production code).                                                            |
| **`auditor`**                                           | Mandatory static gate (`validate_test_coverage`, `validate_test_fragmentation`, `validate_oxlint`, `validate_type_coverage`).                                                                    |
| **`fallow` / `fallow-review`**                          | Duplication (`fallow.similarCode.includeTests: true`), cognitive complexity, dead code, and blast-radius checks on test helpers and generators.                                                  |
| **`ci-cd-and-automation`**                              | Separation of fast PR/commit checks vs. extended/nightly deep runs (`PBT_RUNS=500`, mutation, Playwright).                                                                                       |
| **`code-review` / `code-review-loop`**                  | Two-axis (`Standards` + `Spec`) iterative review after each vertical slice.                                                                                                                      |

---

## 3. Goals

1. **Systematic graph and sequence coverage:** exercise cycles, islands, duplicate MACs, `stale`/absent parents, parent moves, and 72-hour expiry automatically.
2. **Independent oracles (zero tautologies):** use structural invariants, geometric invariants, and a simplified stateful reference model that does not duplicate production code.
3. **Strict public seams (`tdd`):** avoid `as unknown as` private field access in new tests.
4. **Fast feedback loop:** keep default Vitest runs fast (`numRuns: 100` for PBT/MBT, graphs capped at `<= 12` nodes), scaling depth via `PBT_RUNS` and reproducing failures via `PBT_SEED`.
5. **Verifiable test quality (`fallow-mutation`):** audit surviving mutants on strictly pure modules without triggering real side effects.

---

## 4. Non-Goals

- Full Cartesian product enumeration in manual tests.
- Replacing existing SNMP/NVR/TP-Link/HTTP client unit tests.
- Running `fallow mutation` with `--allow-side-effects` or committing `.fallow/` reports/journals.
- Moving the full matrix into Playwright E2E tests.
- Weakening auditor rules or adding backward-compatible production code solely for testing.

---

## 5. Technical Plan

### 5.1 Four-Layer Architecture and Tiers

```mermaid
flowchart LR
  subgraph Fast["Fast Tier (local / PR)"]
    CA["Layer 1: Covering Arrays CA(2)/CA(3)"]
    PBT["Layer 2: Structural PBT (I1-I5, numRuns=100)"]
    MBT["Layer 3: Stateful MBT (fc.commands, numRuns=100)"]
    MR["Layer 4: Metamorphic (MR1-MR4) + Layout G1-G3"]
    AUD["auditor:full + test:coverage"]
  end
  subgraph Extended["Extended Tier (nightly / manual)"]
    DEEP["PBT_RUNS=500 (PBT + MBT + MR + Layout)"]
    MUT["fallow mutation (pure modules only, no --allow-side-effects)"]
    E2E["Playwright smoke/parity"]
  end
  CA --> AUD
  PBT --> AUD
  MBT --> AUD
  MR --> AUD
  AUD --> DEEP --> MUT --> E2E
```

### 5.2 Confirmed Public Seams (`tdd`)

| Public Seam                                                                                                           | Module                                         | Catches                                                                                                       | Misses                                                               |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `inferMultiDeviceTree(routers, switches, lldpById, lastParents)` (FDB evidence arrives inside `switches[i].topo.fdb`) | `src/server/topologyBuilder.ts:355-360`        | Cycles, unparented islands, multiple parents, reverse FDB, corrupt `lastParents`                              | Hosts/cameras/APs, offline retention, SVG layout                     |
| `buildTopologyPayload(input: TopologyBuildInput)`                                                                     | `src/server/topologyBuilder.ts:1144-1147`      | Duplicate MACs across live/retained nodes, `critical_retained` vs. `offline_retained`, input order effects    | SQLite persistence and daily timer                                   |
| `BridgeState.rebuildTopology(nowTsParam?)` + `MetricsDB`                                                              | `src/server/poller.ts:834`, `src/server/db.ts` | Absence transitions, `stale`/`down`, anti-cascade, real `last_online_ts`, critical skip, 72h cleanup, restart | Live SNMP network I/O                                                |
| `computeLayout(nodes, links, expandedParents, expandAllHosts): LayoutResult`                                          | `src/ui/layout.ts:214-219`                     | Overlapping card bounding boxes, `NaN`/`Infinity` coordinates                                                 | Orthogonal link segment routing (owned by `src/ui/rendererLinks.ts`) |
| E2E `/topology` flow                                                                                                  | `e2e/` (`playwright-cli`)                      | Dark scrollbars, side panels, real SVG rendering, visual parity                                               | Massive graph combinatorics                                          |

> **Deterministic seams required before Layer 3 (`B4`):**
>
> - `BridgeState.rebuildTopology()` currently reads `/proc/net/arp` unconditionally via `readLocalArpTable()` (`src/server/poller.ts:854`). Layer 3 MUST mock/inject `localArpRows` so host ARP entries never leak into MBT runs.
> - `BridgeState` has no public `runDailyCleanup(nowSec)` or `reloadPersistedState()` method without starting timers (`start()`) or hitting the 10s cooldown (`forceRefresh()`). Either introduce a minimal public diagnostic/maintenance seam on `BridgeState` or scope Layer 3 DB-cleanup/restart checks explicitly to `buildTopologyPayload()` + `MetricsDB.pruneExpiredOfflineNodes(retentionHours, clock)`.
> - `buildTopologyPayload()` writes wall-clock `Temporal.Now.instant()` to `payload.generated_at` (`src/server/topologyBuilder.ts:1274`) even when `input.nowTs` is provided, which changes `etag`. Assertions comparing payloads across repeated calls MUST normalize away `generated_at` and `etag` (or fix line 1274 to honor `input.nowTs`).
> - `buildTopologyPayload()` mutates `sw.macs` (`:1181`) and `input.lastParents` (`:1195`) in place. PBT/MR runners MUST deep-clone fixtures before each call.

### 5.3 Layer 1 — Covering Arrays (2-way / 3-way)

Two separate parameterized `it.each(...)` tables in `tests/topology-matrix.test.ts` (documented row count matches math — no unrealistic `40-80` cap):

- **Inference core (3-way, ~100–120 rows):** `routers (0|1|2)` x `switches (0|1|2 star|2 chain|4 core+access)` x `uplink evidence (LLDP bi | LLDP uni | FDB | reverse FDB | empty)` x `lastParents (empty | matching | stale | cyclic)`. (`5 x 5 x 4 = 100` rows lower bound for full 3-way coverage of the largest three factors.)
- **Node attributes (2-way, ~25–30 rows):** `parent status (up|stale|absent)` x `flags (none|critical|ignore_alerts|custom_name|icon_kind)` x `MAC (unique|duplicate|multi-MAC|missing)` x `leaf type (SNMP host|ARP|camera|WiFi|WAN)`.

### 5.4 Layer 2 — `fast-check` Generators and Structural Invariants

`tests/topology-pbt.test.ts` using shared generators from `tests/helpers/topologyArbitraries.ts` (and validators in `tests/helpers/topologyInvariants.ts` to keep modules small and avoid `fallow` duplication):

- **`treeArb`**: rooted tree bounded explicitly to `<= 12` total nodes in the fast tier (1 root router + child switches/hosts).
- **`dagArb`**: `<= 12` nodes indexed `0..N-1` with edges allowed only `i < j` (redundant multi-uplinks guaranteed acyclic).
- **`cyclicGraphArb`**: `<= 12` nodes with arbitrary adjacency list (self-loops, mutual FDB cycles, cyclic `lastParents`).

Environment controls:

- `PBT_RUNS` (default `100`, extended `500`).
- `PBT_SEED` (optional integer seed to replay any failing counterexample deterministically).

Scoped invariants (**B1, B2, B6**):

- **I1 (Acyclicity — `inferMultiDeviceTree` & `buildTopologyPayload`):** DFS over non-WAN parent->child links detects zero back-edges.
- **I2 (Reachability — scoped):**
  - On `inferMultiDeviceTree()`: switches with valid uplink evidence (LLDP/FDB/`lastParents` connected to a root) reach a root; switches with zero evidence are intentionally allowed to stay unparented.
  - On `buildTopologyPayload()`: exclude `wan -> router` uplink direction and fallbacks without any root/switch; every remaining switch/host/camera/AP with an active parent links cleanly to a root.
- **I3 (Uniqueness — exposes 2 real bugs to fix in Slice 2):** no duplicate `id` or normalized non-empty MAC across live and retained nodes.
  - _Known production bugs found during review:_ `appendRetainedCriticalNodes()` (`src/server/topologyBuilder.ts:1055-1079`) does not add `retainedMac` back into `seenMacs`, and `appendWifiNodes()` (`:956-974`) does not check/update `placedMacs`. Both will be fixed with **RED -> GREEN** in Slice 2.
  - Missing/empty MACs are excluded from the uniqueness check; multi-MAC ports share the same hub/switch port rather than duplicating node IDs.
- **I4 (Single switch parent — `inferMultiDeviceTree`):** each switch is the `target` of at most 1 tree link.
- **I5 (Termination & valid-input safety):** zero stack overflows or infinite recursion on cyclic/empty inputs. Generators construct valid critical snapshots so intentional fail-loud throws (`src/server/topologyBuilder.ts:999-1005`) are tested separately as explicit negative contract tests.

### 5.5 Layer 3 — Stateful Model-Based Testing (`fc.commands` + `fc.modelRun`)

`tests/topology-stateful.test.ts` (timestamps in **Unix seconds**, starting at `t0 = 1_700_000_000`, zero `Date.now()`):

- **Reference model (explicitly tracks all real poller concepts — M4):**
  - `presentIds`: non-retained nodes currently in `payload.nodes` (including `stale`/`down`).
  - `liveConnectedIds`: subset of `presentIds` where `status !== 'down' && status !== 'stale'`.
  - `lastKnown`: `Map<id, { parentId, lastOnlineTs }>` (in-memory only; lost on restart).
  - `persistedOverrides`: `Map<id, { critical, ignoreAlerts, lastName, lastType, lastParentId }>` (survives restart in SQLite).
  - `offline`: `Map<id, { lastOnlineTs, offlineSinceTs }>` (`INSERT OR IGNORE` idempotent semantics; strict expiry `< cutoff` where `cutoff = clock - retentionHours * 3600`).
  - `clock`: `number` (Unix seconds).
- **Commands (`fc.Command<Model, Real>`):** `ConnectNode`, `DisconnectNode`, `SetStatus`, `MoveParent`, `SetCritical`, `SetIgnoreAlerts`, `AdvanceTime`, `RunDailyCleanup`, `SimulateRestart`.
- **Postconditions per step:** `liveConnectedIds` vs. `presentIds` alignment, anti-cascade (`parent` absent or `stale`), bounded orphan eviction (`isParentTracked()`), real `last_online_ts` preservation within a session, critical node skip from `offline_nodes`, strict `< cutoff` expiry, `INSERT OR IGNORE` idempotency, and clean fail-loud invariant if `lastOnlineTs` is missing.

### 5.6 Layer 4 — Metamorphic Relations, UI Layout Geometry, and Playwright

- **Metamorphic (`tests/topology-metamorphic.test.ts`):**
  - **MR1 (Permutation):** shuffling `devices`, `arp`, `fdb`, and `lldpNeighbors` produces the same normalized `nodes`/`links` (ignoring `generated_at`/`etag`). _Note (`B3`):_ Slice 4a either introduces canonical sorted tie-breakers (by `id`/normalized key) in `topologyBuilder.ts`, `layout.ts`, and `layoutAnchors.ts` via **RED -> GREEN**, or scopes MR1 to tie-free inputs with unique MACs.
  - **MR2 (MAC/IP renaming):** bijective MAC/IP renaming yields an isomorphic graph (compared by node role + edge structure, ignoring renamed literal strings).
  - **MR3 (Hypervisor/hub multi-MAC noise):** adding `N` (`1..20`) virtual MACs on one switch port creates **no spurious `type: 'switch'` nodes** and disconnects no other branches (allows expected `HUB_MIN_MACS = 2` synthetic `hub` grouping).
  - **MR4 (Monotonic aging):** removing a leaf FDB entry leaves unrelated branches unchanged (explicitly allowing the removed leaf itself to disappear, a 2-MAC `hub` to collapse back to a direct host, and Pass 1b core election to update only when managed MAC counts change).
- **UI layout geometry (`tests/ui-layout-pbt.test.ts`):**
  - **G1:** no pair of card bounding boxes overlaps with minimum padding `>= 4px`.
  - **G2:** scoped to orthogonal routing helpers in `src/ui/rendererLinks.ts` (`buildLinkPath` at lines 42-112 is currently private and should be exported or exercised via `renderTopologyLink` with DOM stubs in Slice 4 — NOT `computeLayout()` alone, which returns only `positions`, `bounds`, `hiddenHostCounts`, and `collapsibleHostCounts`).
  - **G3:** zero `NaN` or `±Infinity` coordinates.
- **Playwright (`e2e/`):** visual smoke check of `/topology` across desktop and mobile viewports.

### 5.7 `fallow-mutation`, `auditor`, and CI Tiers (`ci-cd-and-automation`)

- **Mutation testing:** `fallow.mutation.enabled` is currently `false` in `.auditor/audit.config.ts:227`. Always inspect `fallow mutation --plan --base main --format json --quiet` first (runs no code). Run actual mutation checks only on strictly pure modules (`src/ui/layout.ts`, `src/ui/layoutAnchors.ts`, and pure helpers extracted from `inferMultiDeviceTree()`), never on `buildTopologyPayload()`'s crypto/clock/mutation paths and never with `--allow-side-effects`. Keep reports outside the tracked tree (`.fallow/` or temp directory).
- **Current CI delta (`M7`):** `.github/workflows/ci-ts.yml` runs `npm test` and `npm run auditor:full` (currently with `continue-on-error: true`), and does not yet run `npm run test:coverage`, `npm run test:e2e`, or an extended `PBT_RUNS=500` tier.
- **Target tiers:**
  - **Fast tier (local/PR):** `npm run test:coverage` (`numRuns: 100`) + `npm run auditor:full`.
  - **Extended tier (nightly/manual):** `PBT_RUNS=500` (including `topology-metamorphic.test.ts`) + bounded `fallow mutation` + `npm run test:e2e`.

---

## 6. Alternatives Considered

1. **Manual Cartesian enumeration in `it.each`:** rejected because the parameter and sequence space exceeds millions of combinations and consistently misses higher-order interactions (`moveParent + parentStale + restart + expire`).
2. **Ad-hoc `Math.random()` fuzzing without `fast-check`:** rejected because it lacks deterministic seed replay (`PBT_SEED`) and automatic shrinking to the minimal counterexample.
3. **Covering full combinatorics through Playwright E2E:** rejected due to high latency and flakiness for pure inference/state-machine logic; Playwright stays focused on visual smoke/parity checks.
4. **Relying only on `v8` line coverage (no `fallow-mutation`):** rejected because line coverage only proves execution, not that assertions catch inverted or deleted conditions.
5. **Testing private `BridgeState` internals via `as unknown as` casts:** rejected because it violates `tdd` (implementation-coupled tests) and breaks on legitimate refactors.

---

## 7. Detailed Implementation

Each vertical slice follows **RED -> GREEN** (`tdd`), passes `auditor:lint` and `test:coverage` before advancing, and closes with `code-review-loop`. **No implementation code is included in this document.**

### 7.1 Unified File List (7 new files + 3 modified + CI evaluation)

1. **`package.json` [MODIFY]** — Add `fast-check` as a `devDependency` (re-check `validate_dependency_minimums`) and add `test:matrix:deep` (`PBT_RUNS=500 vp test run tests/topology-pbt.test.ts tests/topology-stateful.test.ts tests/topology-metamorphic.test.ts tests/ui-layout-pbt.test.ts`).
2. **`tests/helpers/topologyArbitraries.ts` [CREATE]** — Centralize strictly typed `fast-check` arbitraries (`treeArb`, `dagArb`, `cyclicGraphArb`, `macArb`, `nodeFlagsArb`) capped to `<= 12` nodes in the fast tier, plus `resolvePbtConfig()` reading `PBT_RUNS` and `PBT_SEED`.
3. **`tests/helpers/topologyInvariants.ts` [CREATE]** — Pure reusable validators (`assertAcyclic`, `assertReachableFromRoots`, `assertUniqueIdsAndMacs`, `assertSingleSwitchParent`) kept separate from generators to stay lean under `fallow.similarCode.includeTests: true`.
4. **`tests/topology-matrix.test.ts` [CREATE — Layer 1]** — Two parameterized `it.each` tables: 3-way inference core (~100–120 rows) and 2-way node attributes (~25–30 rows).
5. **`tests/topology-pbt.test.ts` [CREATE — Layer 2]** — `fast-check` properties checking scoped invariants **I1–I5** across `treeArb`, `dagArb`, and `cyclicGraphArb` with deep-cloned fixtures.
6. **`tests/topology-stateful.test.ts` [CREATE — Layer 3]** — Reference model + 9 `fc.Command` classes run via `fc.modelRun` with injected/mocked `localArpRows`, Unix-second clock, and isolated temp `MetricsDB` closed in `afterEach`.
7. **`tests/topology-metamorphic.test.ts` [CREATE — Layer 4a]** — Metamorphic relations **MR1–MR4** (comparing normalized `nodes`/`links`, excluding `generated_at`/`etag`).
8. **`tests/ui-layout-pbt.test.ts` [CREATE — Layer 4b]** — `fast-check` geometric invariants **G1** (`>= 4px` padding) and **G3** on `computeLayout(nodes, links, expandedParents, expandAllHosts)`, plus **G2** on pure routing helpers from `src/ui/rendererLinks.ts`.
9. **`tests/server-poller-and-tplink.test.ts` [MODIFY]** — Remove loose casts (`as unknown as` at lines 105 and 488, `as SnmpClient` at line 227) once covered by `tests/topology-stateful.test.ts` and minimal public seams.
10. **`tests/AGENTS.md` [MODIFY]** — Document the 7 new test/helper files and `PBT_RUNS` / `PBT_SEED` conventions in English (`documentation.language: 'en'`; current size 2,637 bytes vs. 18,000 safeBytes).
11. **`.github/workflows/ci-ts.yml` [EVALUATE / MODIFY — `ci-cd-and-automation`]** — Document or wire fast tier (`test:coverage`, `auditor:full`) and extended tier (`test:matrix:deep`, `test:e2e`, `fallow mutation --plan`).

### 7.2 Vertical Slice Order

1. `npm install -D fast-check` + `tests/helpers/topologyArbitraries.ts` + `tests/helpers/topologyInvariants.ts`
2. Slice 1: `tests/topology-matrix.test.ts` -> `vitest` + `auditor:lint`
3. Slice 2: `tests/topology-pbt.test.ts` -> fix real **I3** duplicate-MAC bugs in `appendRetainedCriticalNodes()` and `appendWifiNodes()` via **RED -> GREEN** -> `vitest` + `auditor:lint`
4. Slice 3: add minimal deterministic test seam (`localArpRows` / cleanup reload) -> `tests/topology-stateful.test.ts` -> `vitest` + `auditor:lint`
5. Slice 4: `tests/topology-metamorphic.test.ts` (including canonical tie-breaker decision for MR1) + `tests/ui-layout-pbt.test.ts`
6. Slice 5: clean up test casts in `tests/server-poller-and-tplink.test.ts` + update `tests/AGENTS.md`
7. Final gates: `npm run test:coverage`, `npm run auditor:full`, `fallow mutation --plan --base main --format json --quiet`, `npm run test:e2e`, and `/code-review-loop`.

### 7.3 Risks and Mitigations

- **Flakiness in PBT/MBT:** support `PBT_SEED` replay, deep-clone mutated inputs (`sw.macs`, `lastParents`), normalize `generated_at`/`etag`, stub `/proc/net/arp`, and use deterministic Unix-second timestamps (`t0 = 1_700_000_000`, zero `Date.now()` / `new Date()`).
- **Slow test runs:** cap fast-tier graphs to `<= 12` total nodes and `<= 30` commands (`numRuns: 100`).
- **Mutation side effects:** never pass `--allow-side-effects`; restrict mutation runs to strictly pure modules.
- **DOX/language compliance:** keep `docs/designs/topology-test-matrix.md` and `tests/AGENTS.md` strictly in English (`documentation.language: 'en'`).
