---
name: snmp-bridge-dev-env
description: >-
  Local initialization and Docker development workflow for snmp-bridge on Linux and Windows. Use when cloning the repo, configuring .env, verifying the auditor setup, or running the local test server against Homelab hardware.
---

# snmp-bridge Development Environment

Runbook for initializing and running `snmp-bridge` reliably on Linux and Windows without missing system binaries or breaking auditor checks.

## 1. Git & Auditor Setup

Set repository-local line endings before running `@francogp/auditor`:

```bash
git config --local core.autocrlf input
git config --local core.eol lf
```

- Install dependencies with `npm ci` (requires Node.js `>=26.15.1` and npm `>=12.2.3`).
- Install Chromium once with `./node_modules/.bin/playwright install chromium` because `npm test` runs both Vitest and Playwright E2E (`npm run test:e2e`).
- Never commit or duplicate skills shipped by `@francogp/auditor` (they live in `node_modules/@francogp/auditor/.agents/skills` and are ignored by `.agents/skills/.gitignore`).
- Verify setup and rules with `npm run auditor:lint` (fast) or `npm run auditor:full` (complete).

## 2. Environment File (`.env`)

`.env` is gitignored and never stored in git. Copy `.env.example` to `.env` and review:

- **Defaults already set in `.env.example` (keep for Docker):**
  - `DB_PATH=/app/data/metrics.db`
  - `OFFLINE_RETENTION_HOURS=336`
  - `DB_CLEANUP_HOUR=0`
- **Values to configure for local Docker testing:**
  - `BRIDGE_BIND_HOST=0.0.0.0` (overrides `192.168.1.10` so Docker port publishing and healthchecks work cleanly)
  - `BRIDGE_API_KEY=<32-byte random hex token>`
  - Real device credentials (`ROUTER_*`, `SWITCH_*`, `TPLINK_*`, `NVR_*`). When available, read Homelab notes from the Obsidian Vault via `obsidian-cli` without echoing secrets in chat or logs.

## 3. Running the Server in Docker

`snmpClient.ts` depends on `net-snmp-tools` (`snmpwalk`, `snmpget`, `snmpbulkwalk`), which is bundled in `Dockerfile` and **not** installed on bare Windows hosts. Always run live integration testing inside Docker.

### Development (Windows & Linux — Live Bind Mounts)

`compose.dev.yaml` is development-only (`compose.yaml` and `Dockerfile` remain untouched for production). It bind-mounts `./src:/app/src:ro` and `./dist/ui:/app/dist/ui:ro` over the Alpine runtime image (keeping container `/app/node_modules` and the named `snmp-bridge-data` volume intact), publishes loopback `127.0.0.1:8010:8010`, and runs Node 26 directly with `--watch` on `src/server/main.ts`. `npm run dev:docker` automatically runs `npm run build:ui` on the host if `dist/ui/index.html` is missing (avoiding a `503` on `/topology` or a `root:root` folder on Linux).

```bash
# Start or restart dev container (reuses cached image, zero rebuild; builds dist/ui if missing):
npm run dev:docker

# Watch UI bundle changes in another terminal (refresh browser after rebuild):
npm run dev:ui

# Optional: run Compose Watch to auto-rebuild image on package.json / package-lock.json / Dockerfile changes:
# (node --watch reloads ./src/server and ./src/shared on Linux; on Windows Docker Desktop NTFS bind mounts, run `docker restart snmp-bridge` after backend edits; re-run npm run dev:docker after editing .env)
docker compose -f compose.dev.yaml watch

# Force image rebuild ONLY after Dockerfile or production dependency changes:
npm run dev:docker -- --rebuild
```

- `npm run dev` (alias of `npm run dev:docker`) starts both `snmp-bridge` and `snmp-bridge-sensor` automatically whenever `SENSOR_TOKENS` is set in `.env` (using the `sensor` Compose profile in `compose.dev.yaml`).
- On Windows Docker Desktop, `snmp-bridge-sensor` is attached to the Docker bridge network (`172.18.0.0/16`) and can only validate the capture/upload/UI pipeline locally; real LAN Layer 2 capture (`192.168.88.0/24`) requires a Linux host with `network_mode: host` (e.g. `minisforum`).
- Pass `--rebuild` directly to `node scripts/dev.ts --rebuild` when rebuilding images after `Dockerfile` / `Dockerfile.sensor` changes.

### Linux Production (`compose.yaml`)

Uses `network_mode: host` for direct LAN SNMP/ARP discovery without NAT and runs the compiled `dist/` artifacts without bind mounts:

```bash
docker compose -f compose.yaml up -d --pull always
```

## 4. Post-Start Verification

- `GET http://127.0.0.1:8010/health` → expect `status: "ok"`, `db_ok: true`, `devices > 0`, `nvr_ok` (`true` when enabled), and `wifi_stale: false`.
- `GET http://127.0.0.1:8010/topology/data` → verify `collectors.router.online: true`, `collectors.switch.online: true`, and expected Wi-Fi/host nodes.
- `GET http://127.0.0.1:8010/api/wifi` (with `X-API-Key` header) → verify EasyMesh APs and wireless clients when `TPLINK_ENABLED=true`.
- Open `http://127.0.0.1:8010/topology` in the browser.
