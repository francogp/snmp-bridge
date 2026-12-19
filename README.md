# snmp-bridge

Lightweight FastAPI bridge that auto-discovers network topology and live metrics from:

- **MikroTik RouterOS** (`SNMPv3 authPriv` SHA/AES): CPU, RAM, uptime, WAN/LAN traffic (`IF-MIB` 64-bit), ARP, and default routes.
- **MikroTik SwOS** (`SNMPv2c`): per-port status, speed, RX/TX Mbps, `BRIDGE-MIB` FDB (with automatic uplink detection and `PortX (Label)` formatting).
- **Linux SNMPv3 hosts** (auto-discovered via `snmpd`): CPU, real RAM (`Physical - Available memory`), uptime, OS description.
- **TP-Link EasyMesh** (optional, via `tplinkrouterc6u`): controller/satellite nodes, backhaul (`2.4G`/`5G` Mbps + dBm), and clients per AP with band & RSSI.

Stores 7-day history in local SQLite (`WAL`), serves `X-API-Key`-protected JSON endpoints for **Homarr v2** Custom Widgets, and hosts a zero-CDN interactive SVG topology + 24h charts UI (`/topology?embed=1`) ready for a Homarr `iFrame` widget.

## Quick Start (GHCR + Docker Compose / Arcane)

1. Copy `.env.example` to `.env` and fill in your values (`chmod 600 .env`).
2. Create `./data` owned by `1000:1000` (`mkdir -p data && chown 1000:1000 data`).
3. Start with `compose.yaml` (pulls the prebuilt GHCR image):

```bash
docker compose up -d
```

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
| `GET /api/topology` | `X-API-Key` | Full auto-discovered topology JSON |
| `GET /api/history?hours=24` | `X-API-Key` | 5-minute bucketed CPU & WAN history from SQLite |
| `GET /topology?embed=1` | `ALLOWED_CIDRS` | Interactive SVG topology + 24h charts UI |
| `GET /topology/data` | `ALLOWED_CIDRS` | Topology snapshot with `ETag` / `304` support |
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
