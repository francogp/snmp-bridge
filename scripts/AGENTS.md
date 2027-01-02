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

- [dev.ts](dev.ts) — Cross-platform Docker dev launcher (`npm run dev:docker`): ensures host `dist/ui/index.html` exists (building it if missing), tears down the running stack while preserving named volumes, starts the live bind-mounted container (rebuilding only when `--rebuild` is passed), and polls loopback `/health`.
- [devUtils.ts](devUtils.ts) — Pure `.env`, Compose argument, npm binary resolution (`resolveNpmCommand`), and loopback health URL helpers for `dev.ts`.
- [importEnvCredentials.ts](importEnvCredentials.ts) — One-shot Citty CLI importer migrating legacy `.env` credentials into the encrypted SQLite credential vault (`--env-file`, `--dry-run`).

## Work Guidance

- Keep pure helpers separated from Citty CLI entrypoints so unit tests can import them without side effects.
- Validate loopback health URLs before polling with `fetch()`.

## Verification

- `npm run auditor:lint` — Fast static lint and DOX integrity checks.
- `npm run dev:docker` — Ensure host UI bundle exists, tear down, start the live bind-mounted Docker dev container (pass `-- --rebuild` to rebuild the image), and health-check loopback `/health`.

## Child DOX Index

- [auditors/AGENTS.md](auditors/AGENTS.md) — Custom host auditor extension plugins.
