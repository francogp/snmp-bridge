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

### Linux (Production & Dev)

Uses `network_mode: host` for direct LAN SNMP/ARP discovery without NAT:

```bash
docker compose -f compose.dev.yaml up -d --build
```

### Windows (Docker Desktop)

Docker Desktop's `network_mode: host` does not publish port `8010` to `127.0.0.1` on Windows by default. Build with Compose, then run the hardened image with `-p 127.0.0.1:8010:8010` and include the Docker bridge subnets in `ALLOWED_CIDRS` (assumes default `GHCR_IMAGE`/`GHCR_TAG` in `.env`):

```powershell
docker compose -f compose.dev.yaml build
docker run -d --name snmp-bridge --init --user 1000:1000 --read-only `
  --tmpfs /tmp:size=16m,mode=1777 --cap-drop ALL --security-opt no-new-privileges:true `
  --memory 256m --pids-limit 64 --cpus 1.0 --env-file .env `
  -e ALLOWED_CIDRS=192.168.88.0/24,192.168.100.0/24,192.168.65.0/24,172.16.0.0/12,127.0.0.1/32 `
  -v snmp-bridge-data:/app/data -p 127.0.0.1:8010:8010 ghcr.io/francogp/snmp-bridge:latest
```

## 4. Post-Start Verification

- `GET http://127.0.0.1:8010/health` → expect `status: "ok"`, `db_ok: true`, `devices > 0`, `nvr_ok` (`true` when enabled), and `wifi_stale: false`.
- `GET http://127.0.0.1:8010/topology/data` → verify `collectors.router.online: true`, `collectors.switch.online: true`, and expected Wi-Fi/host nodes.
- `GET http://127.0.0.1:8010/api/wifi` (with `X-API-Key` header) → verify EasyMesh APs and wireless clients when `TPLINK_ENABLED=true`.
- Open `http://127.0.0.1:8010/topology` in the browser.
