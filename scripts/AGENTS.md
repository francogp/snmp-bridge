# Purpose

Operational CLI scripts and host auditor extensions for `snmp-bridge`.

## Ownership

| Agent       | Role              | Description                         |
| ----------- | ----------------- | ----------------------------------- |
| `developer` | General Developer | Operational scripts and extensions. |

## Local Contracts

- All CLI scripts MUST use `citty` (`defineCommand` + `runMain`) — never direct `process.argv` access.
- Scripts must remain cross-platform across Linux, macOS, and Windows using native Node.js 26+ stdlib modules.
- Docker dev launcher scripts MUST preserve persistent named volumes (never pass `-v` / `--volumes` to `compose down`).

## Key Files

- [dev.ts](dev.ts) — Cross-platform Docker dev launcher (`npm run dev:docker`): tears down the running stack while preserving named volumes, rebuilds, starts, and polls loopback `/health`.
- [devUtils.ts](devUtils.ts) — Pure `.env`, Compose argument, and loopback health URL helpers for `dev.ts`.

## Work Guidance

- Keep pure helpers separated from Citty CLI entrypoints so unit tests can import them without side effects.
- Validate loopback health URLs before polling with `fetch()`.

## Verification

- `npm run auditor:lint` — Fast static lint and DOX integrity checks.
- `npm run dev:docker` — Tear down, rebuild, start, and health-check the local Docker dev container.

## Child DOX Index

- [auditors/AGENTS.md](auditors/AGENTS.md) — Custom host auditor extension plugins.
