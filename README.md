# snmp-bridge

Lightweight Node.js 26 / TypeScript bridge (migrated from the legacy FastAPI reference) that **zero-config auto-discovers N routers, N switches, and end-host telemetry** across one or more subnets (`LAN_CIDRS`), with zero hardcoded device lists or vendor tables:

- **Multi-router & multi-switch auto-discovery** (`SNMPv3 authPriv` SHA/AES + `SNMPv2c`): discovers devices via ARP + bounded sweep (`<= 1024` hosts), deduplicates by chassis MAC, infers parent-child links using **LLDP** (filtering flooded L2 ports) + **downlink-only FDB rooted BFS** from WAN-backed routers, and parses SwOS port layouts dynamically from `sysDescr`.
- **Dynamic multi-MAC port classifier** (`src/server/portClassifier.ts`): distinguishes **`virtual_host` (`Hipervisor / VMs`)**, **`multi_nic` (`Multi-interfaz`)**, **`hub` (`No admin`)**, and provisional **`pending` (`Escaneando…`)** during the initial sweep using a **SQLite-cached IEEE OUI database** (with offline fallback), IEEE 802 **LAA (`U/L`)** bit, `/40` prefix/sequence clustering, and LLDP `sysCapEnabled` bitmask. Includes a `node_overrides` SQLite table ready for future UI annotations.
- **Public / DMZ host zone**: hosts with globally routable IPs (`ip.is_global`) are automatically tagged `zone: "public"` and rendered **always visible** in a sky-blue dashed lateral band beside the primary router/WAN (never collapsed inside `+N hosts`).
- **Multi-homed Linux / QNAP SNMPv3 hosts**: probes LAN ARP entries across all routers + `SNMP_PORT_OVERRIDES` + local `/proc/net/arp`, matches telemetry on **any IP** belonging to the same MAC, filters invalid `temp_c <= 0`, and collects CPU, real RAM, uptime, OS, storage (`hrStorageTable` / `QNAP NAS-MIB`), and sensors (`LM-SENSORS-MIB`, `NET-SNMP-EXTEND-MIB` `hw_temp`/`hw_fan`, `QNAP NAS-MIB`).
- **Rich naming hierarchy (router-first)**: prioritizes `custom_name` → **router DHCP/ARP comment** → **router DHCP hostname** → `parent_tag` (parent port label) → `real_name` (device `sysName` / Linux hostname) → `ip` → `mac` across routers, switches, APs, Wi-Fi clients, and hosts. Tooltip and side panel expose all distinct names and `Otras IPs`.
- **Disabled ARP badge & aligned `IP · MAC` footer rows**: active local blocks (`disabled=true && invalid=false`) in RouterOS `/ip/arp` render a `fa-ban` badge (`ARP deshabilitado en router (sin internet)`); out-of-subnet entries (`invalid=true`) still contribute their comment without triggering a false `fa-ban`. Card footers show left-aligned IPs and right-aligned full MAC addresses while preserving the left Font Awesome device-icon stripe.
- **Alternative SNMP ports**: `SNMP_DEFAULT_PORT` and per-host `SNMP_PORT_OVERRIDES` (e.g. `192.168.1.253:1161` when `161/udp` is occupied by OpenCanary).
- **Windows hosts** (optional, auto-discovered): `windows_exporter v0.32.2` (`:9182`) with `dmi` (`windows_dmi_info`) and `performancecounter` (`Thermal Zone Information`).
- **Hikvision NVR** (optional, `ISAPI HTTP Digest`), **TP-Link EasyMesh** (optional, comma-separated `TPLINK_HOST` multi-controller URLs sharing `TPLINK_PASSWORD`, native modular TypeScript port of [`tplinkrouterc6u`](https://github.com/AlexandrErohin/TP-Link-Archer-C6U) / [PyPI](https://pypi.org/project/tplinkrouterc6u/) supporting `TplinkRouterSG`, `AX`, and `classic` dialects), and **multi-router RouterOS v7 REST API** (optional, comma-separated `ROUTER_REST_URL` with shared defaults + optional per-router `ROUTER_REST_CREDENTIALS` JSON overrides for DHCP leases, ARP comments, and per-router Simple Queue hierarchy).

Stores raw history for `min(RETENTION_DAYS, 7)` days and hourly rollups (plus full `RETENTION_DAYS` raw `printer_samples`) up to `RETENTION_DAYS` (`<= 365`) in local SQLite (`WAL`, `SCHEMA_VERSION = 10`), offloads history serialization/gzip/ETag and IEEE OUI parsing to `worker_threads`, protects the web UI with sliding 7-day `HttpOnly` session auth (immutable super-admin in `.env` + managed SQLite `admin`/`viewer` accounts in `Settings -> Users`, Option B split-screen NOC login), supports per-user opt-in **Telegram** alert notifications (`TELEGRAM_*` in `.env`, dynamic alert registry, per-user `viewer` Chat ID whitelist, default OFF), serves `X-API-Key`-protected JSON endpoints for **Homarr v2** Custom Widgets, and hosts a zero-CDN interactive dark-mode SVG topology + multi-range (`24h`/`7d`/`30d`/`90d`) charts UI (`/topology?embed=1`).

## Interactive Topology UI Controls (`/topology`)

- **Left click**: open/update node side panel or toggle `+N hosts` / `− hosts` (routers, switches, hubs, and public/DMZ hosts always stay visible).
- **Middle mouse drag** (desktop) / **touch drag** (mobile): pan canvas smoothly without accidental text selection or clicks.
- **Mouse wheel**: zoom centered on cursor (`Shift`+wheel or trackpad `deltaX` pans horizontally).
- **`Centrar todo`**: fit entire visible graph into the viewport.
- **`Refrescar`**: clears negative discovery cache, reloads `node_overrides`, re-probes `sysName`/`sysDescr` for all known devices, polls metrics/topology, and rebuilds the graph.
- **`Mostrar estados`** (browser-persisted checkbox next to `Expandir hosts` in `localStorage` via `src/ui/localPrefs.ts`, default ON — legacy `/topology/prefs` removed): toggles the integrated right-side **Rack Ear** trust/status strip (`Guardado`, `Crítico`, `Intruso`, `Ignorar alarmas`) while keeping alert badges visible.
- **Session authentication, multi-user SQLite & RBAC (`AUTH_*` in `.env` + `/topology/admin/users`)**: requires `AUTH_ADMIN_USER` / `AUTH_ADMIN_PASS` as the immutable root super-admin in `.env` (`AUTH_VIEWER_USER` / `AUTH_VIEWER_PASS` were removed and fail loudly at startup if set). Additional `admin` and `viewer` accounts are managed live from **Settings → `Usuarios`** (`auth_users` SQLite table, `scrypt` async hashing, immediate session + Telegram revocation on deactivate/delete). Set `AUTH_PUBLIC_VIEWER=true` to allow read-only LAN access without login (`/topology/admin/users` and `/topology/me/telegram*` still return `401` unconditionally when unauthenticated). Sliding 7-day `HttpOnly; SameSite=Lax` sessions (`12h` renewal throttle, `AUTH_COOKIE_SECURE=auto|true|false`) are stored hashed in SQLite `auth_sessions`.
- **Node trust & intruder model (`SCHEMA_VERSION = 10`)**: supports `Guardado` (never pruned), `Normal`, `Crítico` (red offline alert), and `Ignorar alarmas` (requires `Guardado`), plus per-router `Detectar intrusos` policy (nearest-ancestor BFS). `wan` nodes can be saved/marked critical; only `hub` is rejected (`HTTP 400`). Unused empty NVR camera slots are excluded from intruder detection. Intruders are never hidden in collapsed groups or `Caché ARP / Desconectados`, and offline/ARP intruders keep a dashed red border. **Migration note**: upgrading from `v2..v9` runs inside `BEGIN IMMEDIATE` (preserving `node_overrides`, history, and `auth_users`; `v9 -> v10` resets Telegram tables to the per-alert `mode` schema); older legacy schemas drop and recreate SQLite tables.
- **Per-user Telegram opt-in alerts (`TELEGRAM_*` in `.env`, `/topology/me/telegram*`)**: both `Admin` and `Viewer` can configure their own Telegram chat/thread destination, global events (`new_intruder`, `topology_move`, recovery), and per-node alert subscriptions (default OFF) from the collapsible section in the node detail drawer or bulk-edit them from **Settings → Telegram**. Alert types are derived dynamically from `src/shared/alertRegistry.ts` and `src/shared/nodeAlerts.ts`. See [TELEGRAM.md](TELEGRAM.md) for the step-by-step setup guide and [docs/designs/telegram-opt-in-alerts.md](docs/designs/telegram-opt-in-alerts.md) for the full design.
- **Grouped legend & AP contrast**: legend entries are grouped under `Equipos`, `Cableado y estado`, `Inalámbrico`, and `Alertas`; AP EasyMesh uses magenta (`#ec4899`) to contrast clearly against Wi-Fi 2.4 GHz (`#14b8a6`).

## Quick Start (GHCR + Docker Compose / Arcane)

### 1. `compose.yaml`

```yaml
services:
  snmp-bridge:
    image: ghcr.io/${GHCR_IMAGE:-francogp/snmp-bridge}:${GHCR_TAG:-latest}
    pull_policy: always
    container_name: snmp-bridge
    restart: unless-stopped
    user: '${PUID:-1000}:${PGID:-1000}'
    network_mode: host
    env_file:
      - .env
    volumes:
      - snmp-bridge-data:/app/data
    read_only: true
    tmpfs:
      - /tmp:size=${TMPFS_SIZE:-16m},mode=1777
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    mem_limit: ${MEM_LIMIT:-256m}
    logging:
      driver: json-file
      options:
        max-size: ${LOG_MAX_SIZE:-10m}
        max-file: '${LOG_MAX_FILE:-3}'
    healthcheck:
      test: ['CMD', 'node', 'dist/server/healthcheck.js']
      interval: ${HEALTHCHECK_INTERVAL:-30s}
      timeout: 5s
      retries: 3
      start_period: 20s

volumes:
  snmp-bridge-data:
    name: ${DATA_VOLUME_NAME:-snmp-bridge-data}
```

### 2. `.env`

Copy `.env.example` to `.env` and lock permissions (`chmod 600 .env`). Only credentials, subnets, and tuning belong in `.env` — all devices are discovered automatically (`ROUTER_HOST` and `SWITCH_HOST` are optional seeds):

```env
TZ=America/Argentina/Buenos_Aires
SITE_NAME=Homelab
BRIDGE_BIND_HOST=192.168.1.10
BRIDGE_PORT=8010
BRIDGE_API_KEY=change-me-to-a-32-byte-random-hex-token
LAN_CIDR=192.168.1.0/24
LAN_CIDRS=192.168.1.0/24,192.168.0.0/24
ALLOWED_CIDRS=192.168.1.0/24,127.0.0.1/32
FRAME_ANCESTORS=http://192.168.1.10:8080

# Auto-discovery & polling tuning
SNMP_METRICS_INTERVAL_SECONDS=30
SNMP_TOPO_INTERVAL_SECONDS=180
SNMP_DISCOVERY_ENABLED=true
SNMP_DISCOVERY_INTERVAL_SECONDS=300
SNMP_DISCOVERY_CONCURRENCY=24
SNMP_DISCOVERY_TIMEOUT_SECONDS=1
SNMP_POLL_CONCURRENCY=8

# Alternative SNMP ports & per-host credential overrides (optional)
SNMP_DEFAULT_PORT=161
SNMP_PORT_OVERRIDES=
SNMP_CREDENTIAL_OVERRIDES=

# IEEE OUI vendor cache persisted in SQLite
OUI_LOOKUP_ENABLED=true
OUI_CACHE_TTL_DAYS=30
OUI_SOURCE_URL=https://standards-oui.ieee.org/oui/oui.txt
OUI_FETCH_TIMEOUT_SECONDS=15

# Offline node retention & daily cleanup schedule
OFFLINE_RETENTION_HOURS=336
DB_CLEANUP_HOUR=0

# SNMPv3 authPriv credentials (routers + Linux/QNAP hosts)
ROUTER_ENABLED=true
ROUTER_HOST=
ROUTER_SNMP_USER=snmp_readonly
ROUTER_SNMP_AUTH_PROTO=SHA
ROUTER_SNMP_AUTH_PASS=your-auth-passphrase
ROUTER_SNMP_PRIV_PROTO=AES
ROUTER_SNMP_PRIV_PASS=your-priv-passphrase

# SNMPv2c credentials (switches)
SWITCH_ENABLED=true
SWITCH_HOST=
SWITCH_SNMP_COMMUNITY=your-private-community

# RouterOS v7 REST API (multi-router DHCP leases, ARP comments & Simple Queues)
ROUTER_REST_ENABLED=false
# Comma-separated URLs (uses shared credentials unless overridden in ROUTER_REST_CREDENTIALS)
ROUTER_REST_URL=https://192.168.0.1:8443,https://192.168.1.1:8443
ROUTER_REST_USER=readonly_api
ROUTER_REST_PASS=your-router-api-password
ROUTER_REST_VERIFY_TLS=false
ROUTER_REST_TIMEOUT_SECONDS=5
# Optional JSON map keyed by full URL or hostname for per-router credentials/TLS/timeout:
# ROUTER_REST_CREDENTIALS={"https://192.168.1.1:8443":{"user":"router2_api","pass":"secret","verifyTls":false,"timeoutSec":5}}
ROUTER_REST_CREDENTIALS=
```

See [.env.example](.env.example) for the complete list (TP-Link EasyMesh, Hikvision NVR, RouterOS REST API, `windows_exporter`).

#### `ALLOWED_CIDRS` vs `LAN_CIDRS` (and Intruder Discovery)

- **`ALLOWED_CIDRS`** controls **who can access** the web UI and topology endpoints (`/topology`, `/topology/data`, etc.). Requests from IPs outside these CIDRs receive `{"detail":"Forbidden"}`. When running `compose.dev.yaml` (bridge network), include the Docker bridge subnet (e.g. `172.16.0.0/12`).
- **`LAN_CIDRS`** controls **which subnets are scanned via SNMP** to auto-discover managed infrastructure (routers, switches, hypervisors, printers, etc.) and to classify internal vs. public/WAN addresses.
- **Do not add broad ranges (e.g. `/16` or `/8`) to `LAN_CIDRS` to look for intruders:**
  - Unmanaged or rogue devices will not answer your SNMPv3/v2c credentials anyway.
  - Intruders and newly plugged-in devices are discovered **passively from already-monitored infrastructure**: switch/bridge **FDB** tables (any MAC on a physical port, even without an IP), router **ARP / DHCP** tables, and **Wi-Fi** AP client lists.
  - To prevent scan storms, `src/server/pollerUtils.ts` enforces `MIN_CIDR_PREFIX = 23` and `src/server/poller.ts` caps active SNMP sweeping at `MAX_SWEEP_HOSTS = 1024`. List only your actual internal subnets in `LAN_CIDRS`.

### 3. Deploy & Tests

```bash
docker compose up -d
# Live bind-mounted local dev (no image rebuild required):
npm run dev:docker
# Watch UI bundle changes in another terminal:
npm run dev:ui
# TypeScript / Node.js 26 build and full verification (Vitest + Playwright E2E):
npm run build
npm test
npm run test:coverage
# Extended topology PBT, stateful MBT, metamorphic, and layout suites (PBT_RUNS=500):
npm run test:matrix:deep
# Playwright E2E parity standalone (requires Chromium via `playwright install chromium`):
npm run test:e2e
```

SQLite data lives in the named Docker volume `snmp-bridge-data` (no manual `mkdir`/`chown` needed). With `latest` + `pull_policy: always`, redeploying automatically pulls the newest CI-tested image.

## Windows Monitoring (`windows_exporter v0.32.2` + `performancecounter`)

Because `windows_exporter v0.32+` removed the legacy `thermalzone` collector, use the official **`performancecounter`** collector in `C:\Program Files\windows_exporter\config.yaml` (note `objects: |-` must be a YAML block string):

```yaml
collectors:
  enabled: 'cpu,memory,logical_disk,net,os,system,dmi,performancecounter'
collector:
  performancecounter:
    objects: |-
      - name: thermalzone
        object: "Thermal Zone Information"
        instances: ["*"]
        type: formatted
        counters:
          - name: "Temperature"
            type: "gauge"
            metric: windows_thermalzone_temperature_kelvin
          - name: "High Precision Temperature"
            type: "gauge"
            metric: windows_thermalzone_high_precision_temperature
```

## Endpoints

| Path                             | Auth            | Description                                                                       |
| :------------------------------- | :-------------- | :-------------------------------------------------------------------------------- |
| `GET /health`                    | Public          | Healthcheck + per-collector status/freshness (`online_count`/`total_count`)       |
| `GET /api/router`                | `X-API-Key`     | Primary router CPU, RAM, uptime, and interface rates                              |
| `GET /api/routers`               | `X-API-Key`     | All auto-discovered routers                                                       |
| `GET /api/switch`                | `X-API-Key`     | Primary switch ports, uplink flag, rates, and mapped devices                      |
| `GET /api/switches`              | `X-API-Key`     | All auto-discovered switches                                                      |
| `GET /api/wifi`                  | `X-API-Key`     | EasyMesh APs, backhaul, and wireless clients                                      |
| `GET /api/nvr`                   | `X-API-Key`     | Hikvision NVR status, HDD, and per-camera `online`/`dropped` state                |
| `GET /api/printers`              | `X-API-Key`     | Auto-discovered and configured network printers (`Printer-MIB` + Brother `2435`)  |
| `GET /api/topology`              | `X-API-Key`     | Full auto-discovered topology JSON                                                |
| `GET /api/history?hours=24`      | `X-API-Key`     | 5-minute bucketed CPU & WAN/switch history from SQLite                            |
| `GET /topology?embed=1`          | `ALLOWED_CIDRS` | Interactive SVG topology + 24h charts UI                                          |
| `GET /topology/data`             | `ALLOWED_CIDRS` | Topology snapshot with `ETag` / `304` support                                     |
| `POST /topology/refresh`         | `ALLOWED_CIDRS` | Single-flight forced refresh (clears caches, refreshes `sysName`, `10s` cooldown) |
| `GET /topology/history?hours=24` | `ALLOWED_CIDRS` | Multi-range (`24h`/`7d`/`30d`/`90d`) chart series from SQLite worker pool         |
| `/topology/me/telegram*`         | Session cookie  | Per-user Telegram opt-in settings, test send, and node/bulk alert subscriptions   |

## Security Notes

- Uses numeric OIDs (`MIBS=""`) and isolated `0600` temp `snmp.conf` files under `/tmp` — SNMP credentials are never passed via CLI arguments.
- Uses `network_mode: host` so `ALLOWED_CIDRS` evaluates real client IPs without Docker bridge NAT (and enables direct `/proc/net/arp` discovery for multi-homed LAN hosts).
- Escapes all hostnames and `SITE_NAME` in the UI (`textContent` / `html.escape`) and sets `Content-Security-Policy: frame-ancestors 'self' <FRAME_ANCESTORS>`.

## Homarr v2 Integration

- **iFrame widget:** `http://<BRIDGE_BIND_HOST>:<BRIDGE_PORT>/topology?embed=1`
- **Custom Widgets v2:** API Source pointing to `http://<BRIDGE_BIND_HOST>:<BRIDGE_PORT>` with encrypted header `X-API-Key`.

## Documentation

- [TELEGRAM.md](TELEGRAM.md) — Step-by-step Telegram bot setup, `Chat ID` / `Thread ID` discovery, `.env` configuration, UI opt-in guide, and troubleshooting.
- [docs/designs/telegram-opt-in-alerts.md](docs/designs/telegram-opt-in-alerts.md) — Architecture, SQLite `SCHEMA_VERSION = 10` schema, HTTP contracts, and anti-flapping state machine for Telegram alerts.
- [.env.example](.env.example) — Complete environment variable reference.

## License

MIT
