# snmp-bridge

Lightweight FastAPI bridge that auto-discovers network topology and live metrics from:

- **MikroTik RouterOS** (`SNMPv3 authPriv` SHA/AES): CPU, RAM, uptime, temperature (`MIKROTIK-MIB`), **storage (`system disk` via `hrStorageTable`)**, WAN/LAN traffic (`IF-MIB` 64-bit), ARP, and default routes.
- **MikroTik SwOS** (`SNMPv2c`): per-port status, speed, RX/TX Mbps, `BRIDGE-MIB` FDB (with automatic uplink detection and `PortX (Label)` formatting).
- **Linux / QNAP SNMPv3 hosts** (auto-discovered via `snmpd`): CPU, real RAM (`Physical - Available memory`), uptime, OS description, **storage (`hrStorageTable` / `QNAP NAS-MIB 24681.1.3.17`)**, and generic sensors (`LM-SENSORS-MIB`, `NET-SNMP-EXTEND-MIB` `hw_temp`/`hw_fan`, and **`QNAP NAS-MIB 1.3.6.1.4.1.24681.1.3`** CPU/system temp, fan RPM, HDD temps & S.M.A.R.T.).
- **Windows hosts** (optional, auto-discovered): **`windows_exporter v0.32.2` (`:9182`)** with the official **`performancecounter`** collector (`Thermal Zone Information`, `objects: |-`) for zero-disk-write CPU, RAM, uptime, OS, **logical disks (`C:`, `D:`)**, and ACPI temperature (`K → °C`), plus optional fallback support for `:9888` (`HardwareExporterWindows`).
- **Hikvision NVR** (optional, `ISAPI HTTP Digest`): device info, uptime, RAM, HDD + **S.M.A.R.T.** temperature/hours/reallocated sectors, and per-camera `online`/`dropped` state.
- **TP-Link EasyMesh** (optional, via `tplinkrouterc6u`): controller + auto-discovered **satellites**, **per-AP CPU, RAM, cached firmware, physical Ethernet ports & MLO status**, backhaul (`2.4G`/`5G` Mbps + dBm), and clients per AP with band & RSSI.
- **RouterOS v7 REST API** (optional): DHCP lease `comment` / `host-name` enrichment.

Stores 7-day history in local SQLite (`WAL`), serves `X-API-Key`-protected JSON endpoints for **Homarr v2** Custom Widgets, and hosts a zero-CDN interactive SVG topology + 24h charts UI (`/topology?embed=1`) ready for a Homarr `iFrame` widget.

## Quick Start (GHCR + Docker Compose / Arcane)

### 1. `compose.yaml`

```yaml
services:
  snmp-bridge:
    image: ghcr.io/${GHCR_IMAGE:-francogp/snmp-bridge:latest}
    pull_policy: always
    container_name: snmp-bridge
    restart: unless-stopped
    user: "${PUID:-1000}:${PGID:-1000}"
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
        max-file: "${LOG_MAX_FILE:-3}"
    healthcheck:
      test: ["CMD", "python", "-m", "app.healthcheck"]
      interval: ${HEALTHCHECK_INTERVAL:-30s}
      timeout: 5s
      retries: 3
      start_period: 20s

volumes:
  snmp-bridge-data:
    name: ${DATA_VOLUME_NAME:-snmp-bridge-data}
```

### 2. `.env`

Copy `.env.example` to `.env` (or paste into Arcane's `.env` editor) and set your values (`chmod 600 .env`):

```env
TZ=America/Argentina/Buenos_Aires
BRIDGE_BIND_HOST=192.168.1.10
BRIDGE_PORT=8010
BRIDGE_API_KEY=change-me-to-a-32-byte-random-hex-token
LAN_CIDR=192.168.1.0/24
ALLOWED_CIDRS=192.168.1.0/24,127.0.0.1/32
FRAME_ANCESTORS=http://192.168.1.10:8080

# Polling intervals (seconds)
SNMP_METRICS_INTERVAL_SECONDS=30
SNMP_TOPO_INTERVAL_SECONDS=180
TPLINK_POLL_INTERVAL_SECONDS=60
TOPOLOGY_UI_REFRESH_SECONDS=30

# Router (MikroTik RouterOS v7 - SNMPv3 authPriv)
ROUTER_ENABLED=true
ROUTER_NAME=Router
ROUTER_HOST=192.168.1.1
ROUTER_SNMP_USER=snmp_readonly
ROUTER_SNMP_AUTH_PROTO=SHA
ROUTER_SNMP_AUTH_PASS=your-auth-passphrase
ROUTER_SNMP_PRIV_PROTO=AES
ROUTER_SNMP_PRIV_PASS=your-priv-passphrase

# Switch (MikroTik SwOS / CSS610 - SNMPv2c)
SWITCH_ENABLED=true
SWITCH_NAME=Switch
SWITCH_HOST=192.168.1.2
SWITCH_SNMP_COMMUNITY=your-private-community

# Optional: Windows hosts auto-discovery (windows_exporter :9182 + optional :9888)
WIN_EXPORTER_ENABLED=true
WIN_EXPORTER_PORT=9182
HW_EXPORTER_PORT=9888

# Optional: TP-Link EasyMesh Controller (tplinkrouterc6u)
TPLINK_ENABLED=false
TPLINK_HOST=http://192.168.1.3
TPLINK_PASSWORD=your-tplink-admin-password
```

## Windows Monitoring (`windows_exporter v0.32.2` + `performancecounter`)

Because `windows_exporter v0.32+` removed the legacy `thermalzone` collector, use the official **`performancecounter`** collector in `C:\Program Files\windows_exporter\config.yaml` (note `objects: |-` must be a YAML block string):

```yaml
collectors:
  enabled: "cpu,memory,logical_disk,net,os,system,performancecounter"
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

### 3. Deploy

```bash
docker compose up -d
```

SQLite data lives in the named Docker volume `snmp-bridge-data` (no manual `mkdir`/`chown` needed). With `latest` + `pull_policy: always`, redeploying automatically pulls the newest CI-tested image.

To build locally instead of pulling from GHCR:

```bash
docker compose -f compose.dev.yaml up -d --build
```

## Endpoints

| Path | Auth | Description |
| :--- | :--- | :--- |
| `GET /health` | Public | Healthcheck + per-collector status/freshness |
| `GET /api/router` | `X-API-Key` | Router CPU, RAM, uptime, and interface rates |
| `GET /api/switch` | `X-API-Key` | Switch ports, uplink flag, rates, and mapped devices |
| `GET /api/wifi` | `X-API-Key` | EasyMesh APs, backhaul, and wireless clients |
| `GET /api/nvr` | `X-API-Key` | Hikvision NVR status, HDD, and per-camera `online`/`dropped` state |
| `GET /api/topology` | `X-API-Key` | Full auto-discovered topology JSON |
| `GET /api/history?hours=24` | `X-API-Key` | 5-minute bucketed CPU & WAN history from SQLite |
| `GET /topology?embed=1` | `ALLOWED_CIDRS` | Interactive SVG topology + 24h charts UI |
| `GET /topology/data` | `ALLOWED_CIDRS` | Topology snapshot with `ETag` / `304` support |
| `POST /topology/refresh` | `ALLOWED_CIDRS` | Single-flight forced refresh (`10s` cooldown, `25s` timeout) |
| `GET /topology/history?hours=24` | `ALLOWED_CIDRS` | 24h chart series |

## Security Notes

- Uses numeric OIDs (`MIBS=""`) and isolated `0600` temp `snmp.conf` files under `/tmp` — SNMP credentials are never passed via CLI arguments.
- Uses `network_mode: host` so `ALLOWED_CIDRS` evaluates real client IPs without Docker bridge NAT.
- Escapes all hostnames in the UI via `textContent` and sets `Content-Security-Policy: frame-ancestors 'self' <FRAME_ANCESTORS>`.

## Homarr v2 Integration

- **iFrame widget:** `http://<BRIDGE_BIND_HOST>:<BRIDGE_PORT>/topology?embed=1`
- **Custom Widgets v2:** API Source pointing to `http://<BRIDGE_BIND_HOST>:<BRIDGE_PORT>` with encrypted header `X-API-Key`.

## License

MIT
