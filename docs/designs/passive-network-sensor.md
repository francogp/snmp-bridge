# Passive Multi-Network Sensor Sidecar (`snmp-bridge-sensor`)

- **Author:** Franco Gastón Pellegrini
- **Status:** Draft
- **Date:** 2027-01-01

---

## Overview

`snmp-bridge` collects topology, metrics, and anomaly signals through active polling (SNMPv2c/v3, RouterOS REST, SwOS HTTP Digest, TP-Link EasyMesh, Hikvision ISAPI, and `windows_exporter`). That model leaves Layer 2 and broadcast blind spots: silent static-IP hosts, rogue DHCP servers, DHCP Option 55/60 OS fingerprints, broadcast/multicast discovery names (`mDNS`, `LLMNR`, `NetBIOS`, `SSDP`), and sub-poll ARP spoofing or gratuitous ARP (GARP) bursts.

This design introduces an optional, decoupled sidecar daemon (`snmp-bridge-sensor`) that captures only low-volume control and discovery traffic using a strict kernel BPF filter, normalizes it into four compact events, deduplicates it in memory, and posts signed batches to `POST /api/sensor/events` on the central `snmp-bridge` server. The main `snmp-bridge` container keeps its existing hardened runtime (`USER 1000:1000`, `cap_drop: [ALL]`, `read_only: true`, `no-new-privileges:true`) and holds no raw socket capabilities.

## The Problem

1. **Blind spots in polling-only monitoring:**
   - RouterOS REST `/ip/dhcp-server/lease` exposes only the router's own DHCP leases (`mac`, `ip`, `host-name`, `comment`, `status`). It cannot detect unauthorized DHCP servers (`rogue_dhcp`) or read DHCP Option 55 (Parameter Request List) / Option 60 (Vendor Class) for randomized-MAC (LAA) device profiling.
   - Hosts configured with static IPs that only exchange Layer 2 traffic on a switch or subnet never appear in the router's ARP table or DHCP leases.
   - Devices that announce names over `mDNS`, `LLMNR`, `NetBIOS`, or `SSDP` remain unnamed when they lack SNMP and DHCP hostnames.
   - ARP spoofing and GARP floods occurring between polling cycles go undetected until the next poll tick.
2. **Multi-network constraint:** Broadcast and link-local multicast traffic (`ARP`, `DHCP`, `mDNS`, `LLMNR`, `NetBIOS`, `SSDP`) does not cross routers. In environments such as CEVT (`192.168.0.0/24`, `192.168.1.0/24`, `192.168.100.0/24`, `192.168.88.0/24`), a single sniffer bound only to the main server's interface cannot observe other subnets.
3. **Hardening and router CPU constraints:**
   - Streaming full packets from MikroTik via `/tool/sniffer` TZSP disables FastTrack/Fast Path globally, drops hardware-offloaded bridge traffic, and increases router CPU load.
   - Embedding `tcpdump` directly inside the main `snmp-bridge` container would grant `CAP_NET_RAW` to the process that holds SNMPv3 keys, RouterOS REST credentials, Telegram bot tokens, user sessions, and SQLite write access.
4. **Reuse opportunity from `ipdiff3`:** `ipdiff3` already implements interface enumeration (`snifferInterfaceUtils.ts`), routed-MAC stripping and private/CIDR filtering (`snifferPacketParser.ts`), and V8-safe `tcpdump` batching/watchdog lifecycle (`snifferManager.ts`). However, `ipdiff3`'s current sniffer binds only one interface, runs `tcpdump -q` (suppressing DHCP options and discovery names), and writes directly to Supabase.

## Goals

- Support multiple Layer 2 networks/VLANs through both deployment models: multiple distributed sensor instances (one per subnet) and a single sensor attached to multiple interfaces or VLAN sub-interfaces (`SENSOR_INTERFACES`).
- Keep `snmp-bridge` free of `CAP_NET_RAW`/`CAP_NET_ADMIN` and keep zero router CPU/FastTrack impact on MikroTik devices.
- Emit exactly four structured, schema-validated event types from the sensor: `arp_seen`, `dhcp_fingerprint`, `rogue_dhcp`, and `discovery_name`.
- Deduplicate and bound event buffering in sensor RAM before posting batches to `POST /api/sensor/events` with dedicated per-sensor tokens (`SENSOR_TOKENS`).
- Reuse battle-tested interface, filtering, and child-process safety logic from `ipdiff3` without coupling the sensor to Supabase or `ipdiff3` repositories.
- Operate seamlessly when zero sensors are configured (zero behavior change and zero extra overhead for existing deployments).

## Non-Goals

- Full packet capture (`.pcap` storage), L7 payload inspection, DNS query logging, or IDS signature matching (use Suricata/Zeek separately if required).
- Per-host L3/L4 flow accounting / top talkers (belongs to a separate NetFlow v9 / IPFIX collector).
- Running `/tool/sniffer` TZSP streaming continuously on MikroTik routers.
- Active scanning (`nmap`), packet injection, or automated port blocking/DHCP snooping enforcement.
- Modifying `ipdiff3`'s production repository in this change (reuse is by clean extraction of shared patterns/modules).

## Open Questions

- **Sensor heartbeat / staleness alerting:** Deferred out of v1 — v1 displays only the read-only `stale: boolean` badge in the Settings panel (`Sensores pasivos`); Telegram staleness alerting can be added in a follow-up if needed.

## Critical User Journeys (CUJs)

### CUJ 1: Unauthorized DHCP server (`rogue_dhcp`) on a CEVT VLAN

- **Given**: A sensor monitors VLAN interface `eth0.100` (`192.168.100.0/24`) with `ALLOWED_DHCP_SERVERS` configured for that subnet on the central `snmp-bridge`.
- **When**: An unmanaged router sends a DHCP `Offer` or `ACK` from an IP/MAC not listed in `ALLOWED_DHCP_SERVERS`.
- **Then**: The sensor emits a `rogue_dhcp` event within one flush interval, `snmp-bridge` validates the sensor token and CIDR, records a critical security anomaly in `security_anomaly_logs`, queues a Telegram alert (if enabled), and displays the alert on the topology UI.

### CUJ 2: Silent static-IP host discovered on a switch/VLAN

- **Given**: A device uses a static IP inside `192.168.1.0/24`, never requests DHCP, and never sends routed traffic through the MikroTik gateway.
- **When**: The device sends an ARP request or reply on the monitored segment.
- **Then**: The sensor emits `arp_seen` tagged with `(sensor_id, iface, subnet)` and `snmp-bridge` records/enriches the host sighting without attributing the router's MAC to non-local packets.

### CUJ 3: Randomized-MAC (LAA) mobile device identified via DHCP Option 55 & `mDNS`

- **Given**: A phone or tablet joins Wi-Fi with a locally administered MAC address (OUI lookup useless).
- **When**: It completes a DHCP handshake and broadcasts an `mDNS`/`LLMNR`/`NetBIOS`/`SSDP` announcement.
- **Then**: The sensor emits `dhcp_fingerprint` (`option55`, `option60`, `hostname`) and `discovery_name` (`proto`, `name`, `service`), allowing `snmp-bridge` to display the passive hostname and OS/device hint in the node detail panel.

### CUJ 4: Real-time GARP / ARP spoofing burst between SNMP poll ticks

- **Given**: A host emits repeated unsolicited ARP announcements claiming another host's IP (e.g., the gateway IP) between two SNMP poll cycles.
- **When**: The sensor observes conflicting IP→MAC announcements or excessive `is_garp: true` events.
- **Then**: The sensor forwards the deduplicated/aggregated `arp_seen` event promptly, and `snmp-bridge` raises an immediate ARP anomaly without waiting for the next polling interval.

### CUJ 5: Zero-sensor deployment

- **Given**: An operator deploys `snmp-bridge` with no `SENSOR_TOKENS` configured and does not run `snmp-bridge-sensor`.
- **When**: `snmp-bridge` starts and handles normal polling.
- **Then**: `POST /api/sensor/events` fails closed (`401`/`404` or disabled), zero raw socket permissions are requested, and all existing topology/alert features work identically.

## Technical Plan (Architecture)

### High-Level Data Flow

```text
[VLAN / L2 Segments]
   eth0 (192.168.88.0/24)  ──┐
   eth0.10 (192.168.0.0/24) ─┼─> tcpdump -w - -U -s 512 -i <iface> "<BPF>"
   eth0.100 (192.168.100/24)─┘         │ (classic pcap binary stream)
                                       ▼
                     ┌───────────────────────────────────┐
                     │ snmp-bridge-sensor (sidecar)      │
                     │ • CAP_NET_RAW, network_mode: host │
                     │ • 0 DB / SNMP / RouterOS / TG     │
                     │ • Binary parser + dns-packet      │
                     │ • In-RAM LRU dedup + batch flush  │
                     └─────────────────┬─────────────────┘
                                       │ POST /api/sensor/events
                                       │ Header: X-Sensor-Token
                                       ▼
                     ┌───────────────────────────────────┐
                     │ snmp-bridge (central, unpriv.)    │
                     │ • USER 1000:1000, cap_drop: [ALL] │
                     │ • Bounded LRU/TTL RAM caches      │
                     │ • Enriches existing nodes         │
                     │ • Unsaved sensor-only → intruder  │
                     │ • Saved sensor-only → ARP section │
                     │ • rogue_dhcp / GARP → anomalies   │
                     └───────────────────────────────────┘
```

### 1. Sidecar Capture & Binary Parsing (`snmp-bridge-sensor`)

- **Hardware/NIC & kernel BPF filtering first (zero user-space CPU for bulk traffic):**
  - Default `SENSOR_PROMISC=false` (`tcpdump -p`) so the NIC hardware MAC filter drops foreign unicast frames before they reach the OS.
  - Build the BPF expression dynamically from `SENSOR_PROTOCOLS` (default: `arp,dhcp,mdns,llmnr,netbios,ssdp`) and optional `SENSOR_EXCLUDE_CIDRS` / `SENSOR_BPF_EXTRA`:
    `arp or port 67 or port 68 or port 5353 or port 5355 or port 137 or port 1900`
    Because BPF executes in the Linux kernel, non-matching traffic never wakes up Node.js. Noisy protocols (e.g., `ssdp`, `mdns`) can be disabled in-kernel via env var without rebuilding.
  - Zero MikroTik CPU, FastTrack, or hardware-offload impact (no router mirroring or TZSP).
- **Capture process per interface:** Spawn one `tcpdump -w - -U -s 512 -i <iface> <bpf>` per configured interface in `SENSOR_INTERFACES` (comma-separated, e.g., `eth0,eth0.10,eth0.100`). Reuse `ipdiff3`'s `INTERFACE_NAME_REGEX`, `parseTcpdumpInterfacesOutput()`, `verifyNetworkInterfaceExists()` (rejecting pseudo-interface `any`), `getInterfaceDirectIpv4Cidrs()`, benign stderr filtering, and `60 s` watchdog restart pattern.
- **Binary pcap decoding (no native C++ addons):**
  - Minimal classic libpcap stream reader (24-byte global header + 16-byte per-packet header using `Buffer`/`DataView`, handling both little-endian and big-endian magic numbers).
  - Ethernet header decoder supporting optional `802.1Q` (`0x8100`) VLAN tags.
  - **ARP (28 bytes):** Extracts sender/target IP & MAC and sets `is_garp: true` when sender IP equals target IP or unsolicited reply.
  - **IPv4/UDP + DHCP (BOOTP 240 bytes + magic cookie `63 82 53 63`):** Parses TLV options strictly bounded by buffer length: `53` (message type), `54` (server ID), `55` (Parameter Request List), `60` (Vendor Class), `12` (Hostname), `255` (end). Emits `dhcp_fingerprint` on `Discover`/`Request` and evaluates `Offer`/`ACK` for `rogue_dhcp`.
  - **`dns-packet` (pure JS/TS, zero native deps):** Decodes `mDNS` (`5353/udp`), `LLMNR` (`5355/udp`), and `NetBIOS-NS` (`137/udp`) names and PTR/SRV/TXT records safely.
  - **`SSDP` (`1900/udp`):** Parses `LOCATION` / `SERVER` / `NT` / `ST` lines from `NOTIFY` / `M-SEARCH` payloads.
  - Strips gateway MACs for non-ARP routed packets outside the interface's direct IPv4 CIDRs (reusing `ipdiff3`'s `stripRoutedGatewayMac` logic).
- **Memory safety & batching:** Bounded RAM deduplication map per `(iface, eventKey)` with TTL flush (`SENSOR_FLUSH_MS = 1500`, `MAX_PENDING_EVENTS = 500`, dropping oldest on overflow).

### 2. HTTP Ingestion Contract (`POST /api/sensor/events`)

- **Auth & Isolation:** Dedicated `SENSOR_TOKENS` env var mapping `<sensor_id>:<token>` (separate from `BRIDGE_API_KEY` and user auth sessions), verified with SHA-256 + `timingSafeEqual`. Protected by existing `ALLOWED_CIDRS` check, payload size cap, and per-sensor rate limit.
- **Strict Request Schema:**
  - `sensor_id: string`
  - `sent_at: number` (Unix seconds)
  - `ifaces: readonly { iface: string; subnet: string | null }[]`
  - `events: readonly SensorEvent[]` discriminated union:
    - `arp_seen`: `{ kind: 'arp_seen'; ts: number; iface: string; subnet: string | null; ip: string; mac: string; is_garp: boolean }`
    - `dhcp_fingerprint`: `{ kind: 'dhcp_fingerprint'; ts: number; iface: string; subnet: string | null; mac: string; hostname: string | null; option55: readonly number[]; option60: string | null }`
    - `rogue_dhcp`: `{ kind: 'rogue_dhcp'; ts: number; iface: string; subnet: string | null; server_ip: string; server_mac: string; offered_ip: string | null }`
    - `discovery_name`: `{ kind: 'discovery_name'; ts: number; iface: string; subnet: string | null; mac: string; ip: string | null; proto: 'mdns' | 'llmnr' | 'netbios' | 'ssdp'; name: string; service: string | null }`
- **Server-side `ALLOWED_DHCP_SERVERS`:** Configured centrally per subnet in `snmp-bridge` `.env` (`<cidr>=<ip1>|<ip2>,...`) so sensors carry zero policy secrets. When `rogue_dhcp` arrives, `snmp-bridge` checks `server_ip` against the allowlist for the matching subnet; if no allowlist entry covers that subnet, alerting for that subnet is suppressed (fail-safe against false positives on unconfigured segments) and counted only in debug stats.

### 3. Ephemeral Integration & Visual Placement in `snmp-bridge`

- **Minimal SQLite schema bump (`SCHEMA_VERSION` `20 → 21` solely to widen `security_anomaly_logs` `CHECK` constraint for `'rogue_dhcp'` and `'sensor_arp_spoof'`; zero new tables):**
  - Bounded LRU/TTL in-memory caches inside `BridgeState` store `sensorHeartbeats`, passive fingerprints (`dhcp_fingerprint`), passive discovery names (`discovery_name`), and `sensor_arp` sightings.
  - `rogue_dhcp` and real-time GARP/ARP spoofing events write directly into the existing `security_anomaly_logs` table and queue Telegram alerts (when configured).
- **Existing nodes:** Enriched in place with `passive_names` and `dhcp_fingerprint` (displayed in the `Información` tab of the detail panel without creating duplicate nodes).
- **Sensor-only discovered nodes (`source: 'sensor_arp'`):**
  - Placed under the router owning the event's `subnet` (or fallback root router if unmapped).
  - **Default trust behavior:** Unsaved sensor-only nodes follow the existing intruder invariant (`is_intruder: true` when parent router has `detect_intruders` enabled), so they appear in the visible primary area with dashed red border (`2,3`, `#ef4444`) and hazard stripe — never hidden inside collapsed groups.
  - **Once marked `Guardado` (`saved: true`):** They drop into the existing `Caché ARP / Desconectados` section with `source: 'sensor_arp'` and dashed slate border, and persist across restarts via the existing `node_overrides` / `offline_nodes` path.

### 4. Concurrency, Backpressure & Race Conditions

- **Per-interface isolation (sensor):** Each interface in `SENSOR_INTERFACES` runs its own `tcpdump` `ChildProcess` and its own `pcapReader` stream state — zero shared parser buffers across interfaces.
- **Single-flight upload & non-blocking capture (sensor):** A `flushInFlight` flag ensures only one `POST /api/sensor/events` request is active at a time. New events continue draining `tcpdump` stdout into the bounded LRU `pendingEvents` map (`MAX_PENDING_EVENTS = 500`, drop-oldest) so slow HTTP responses never stall the kernel pipe. Failed uploads apply exponential backoff (capped at `30 s`).
- **Watchdog restart guard (sensor):** A per-interface `restarting` flag prevents overlapping watchdog ticks from spawning duplicate `tcpdump` processes on the same interface.
- **Coalesced topology rebuilds (server):** Incoming batches mutate `sensorStore` synchronously in-memory (no race on Node.js single-threaded event loop) and set a `sensorDirty` flag rather than invoking `rebuildTopology()` per request. Rebuilds coalesce on a bounded debounce (e.g., max once every `2–5 s`), while critical `rogue_dhcp` and GARP-spoof anomalies flush immediately to `security_anomaly_logs` and Telegram with per-`(subnet, server_ip, server_mac)` cooldown dedup.
- **Per-sensor rate limiting & precedence (server):** Rate limit requests per `sensor_id` (`429` on bursts) so one noisy VLAN cannot starve other sensors or SNMP polling. Live FDB/Wi-Fi/router-ARP entries always take precedence over `sensor_arp` sightings so out-of-order batches never downgrade a confirmed online node.

## Alternatives Considered

### Alternative A: Continuous MikroTik `/tool/sniffer` TZSP Streaming (UDP `37008`)

- **Pros**: Requires no extra container on remote subnets that lack a Linux host; uses native RouterOS tooling.
- **Cons**: Enabling Packet Sniffer on RouterOS disables IPv4 Fast Path / FastTrack globally, misses hardware-offloaded bridge traffic, raises CPU load on production routers, and risks feedback loops if `filter-stream=no` is left default.
- **Reason for Rejection**: Rejected by author: unacceptable router CPU and FastTrack/hardware-offloading penalty for 24/7 monitoring; TZSP remains a short-term diagnostic tool only.

### Alternative B: Embedding `tcpdump` Inside the Main `snmp-bridge` Container

- **Pros**: Fewer containers to manage in single-subnet deployments (e.g., Homelab).
- **Cons**: Grants `CAP_NET_RAW` to the process holding SNMPv3 keys, RouterOS REST credentials, Telegram bot tokens, user sessions, and SQLite write access; observes only the host's own L2 segment, failing the multi-network/multi-VLAN requirement.
- **Reason for Rejection**: Rejected by author: must support multiple networks/VLANs and preserve `snmp-bridge`'s `cap_drop: [ALL]` / `USER 1000:1000` hardening boundary.

### Alternative C: Running `nmap` Passive NSE Scripts (`broadcast-listener`, `targets-sniffer`)

- **Pros**: Reuses an existing CLI binary with built-in protocol scripts.
- **Cons**: `nmap` is a transactional active scanner whose passive scripts terminate after short timeouts (e.g., 30 s) and are not continuous daemons for real-time `rogue_dhcp` or GARP detection.
- **Reason for Rejection**: Rejected by author: unsuitable for continuous 24/7 passive monitoring.

### Alternative D: Parsing `tcpdump -v` Text Output (Direct Extension of `ipdiff3`)

- **Pros**: Minimal initial code delta over `ipdiff3`'s `snifferPacketParser.ts`.
- **Cons**: Verbose text formats differ across Alpine/Debian/Ubuntu `tcpdump` builds and require fragile regex parsing for DHCP Option 55/60 and `mDNS` DNS records.
- **Reason for Rejection**: Rejected by author: binary classic-pcap streaming (`tcpdump -w - -U`) with strict bounds-checked decoders and `dns-packet` avoids distro-dependent text regressions.

### Alternative E: Native `libpcap` / `cap` Node.js Addon (`node-gyp`)

- **Pros**: Slightly lower spawn/IPC overhead than piping from `tcpdump`.
- **Cons**: Requires C++ build toolchain inside Docker, complicates multi-arch (`amd64`/`arm64`) Alpine musl builds, and diverges from `ipdiff3`'s operational model.
- **Reason for Rejection**: Rejected by author: zero-native-addon TypeScript decoders fed by `tcpdump -w - -U` stay portable and easier to audit.

### Alternative F: Persisting Passive Fingerprints in New SQLite Tables (`SCHEMA_VERSION = 21`)

- **Pros**: Preserves `mDNS`/DHCP fingerprints across restarts without waiting for the next broadcast or lease renewal.
- **Cons**: Adds schema migration maintenance, retention pruning, and extra disk writes for ephemeral telemetry.
- **Reason for Rejection**: Rejected by author: passive metadata stays ephemeral in bounded RAM caches (only the existing `security_anomaly_logs` table's `CHECK` constraint is widened in `SCHEMA_VERSION = 21` to record `'rogue_dhcp'` and `'sensor_arp_spoof'`, with zero new tables).

---

## Non-Functional Requirements

- **Security & Privacy**:
  - `snmp-bridge-sensor` holds zero SNMP, RouterOS, Telegram, or SQLite credentials and communicates exclusively via `POST /api/sensor/events` using a per-sensor token (`SENSOR_TOKENS`) validated with SHA-256 + `timingSafeEqual`.
  - Enforce `ALLOWED_CIDRS`, request body size limit (e.g., `128 KB`), per-sensor rate limiting, and strict schema validation (reject unknown event kinds, invalid MAC/IP/CIDR, or oversized arrays).
  - Main `snmp-bridge` image retains `USER 1000:1000`, `cap_drop: [ALL]`, `read_only: true`, and `no-new-privileges:true`.
- **Performance & Memory Safety**:
  - Prioritize NIC hardware filtering (`-p` / `SENSOR_PROMISC=false`) and kernel-level BPF (`SENSOR_PROTOCOLS`, `SENSOR_EXCLUDE_CIDRS`) so bulk unicast traffic never reaches user space.
  - `tcpdump -s 512` caps per-packet memory copy; enforce per-interface event rate cap (`SENSOR_MAX_EVENTS_PER_SEC = 100`), bounded LRU deduplication (`MAX_PENDING_EVENTS = 500`, `SENSOR_FLUSH_MS = 1500`, drop-oldest), and strict Docker limits (`cpus: "0.25"`, `mem_limit: 64m`).
  - Server caches (`sensorHosts`, `sensorHeartbeats`) enforce explicit LRU max-entry bounds and TTL expiration.
- **Rollout & Rollback**:
  - Feature is inert by default when `SENSOR_TOKENS` is empty (zero behavior change on existing deployments).
  - Rollback is stopping `snmp-bridge-sensor` and clearing `SENSOR_TOKENS`.

---

## Detailed Implementation Plan

### Implementation Phases (RED-GREEN TDD)

Build in 4 incremental, testable vertical slices (each phase must pass its tests and typecheck before advancing):

- **Phase 1 — Shared Contracts, Config & Ephemeral Store**: `sensor.ts` (`src/shared/`), `src/shared/types.ts`, `src/shared/securityAnomalies.ts`, `sensorConfig.ts` (`src/server/`), `src/server/config.ts`, `sensorStore.ts` (`src/server/`), and `sensor-routes-and-store.test.ts` (store/config unit tests).
- **Phase 2 — Sidecar Daemon & Build Wiring**: `package.json` / `package-lock.json` (`dns-packet`, `build:sensor`), `tsconfig.sensor.json`, `pcapReader.ts`, `packetDecoders.ts`, `sensorInterfaces.ts`, `sensorRunner.ts`, `index.ts` (under new `sensor` module directory), `sensor-pcap-and-decoders.test.ts`, and `sensor-interfaces.test.ts`.
- **Phase 3 — Server Ingestion, Topology Integration & Anomaly Alerts**: `sensorRoutes.ts` (`src/server/`), `src/server/main.ts`, `src/server/poller.ts`, `src/server/topologyBuilder.ts`, plus integration assertions in `sensor-routes-and-store.test.ts`.
- **Phase 4 — UI Enrichment, Docker Packaging & Verification**: `src/ui/detailFields.ts`, `src/ui/detailFieldExtra.ts`, `src/ui/detailLabels.ts`, `src/ui/settingsPanel.ts`, `Dockerfile.sensor`, `compose.yaml`, `.dockerignore`.

### Target Files to Create/Modify

#### 1. `sensor.ts` (under `src/shared/`, Create)

- **Type / Scope**: Shared domain types and strict runtime validators.
- **Proposed Changes**: Define `SensorEventKind` (`'arp_seen' | 'dhcp_fingerprint' | 'rogue_dhcp' | 'discovery_name'`), `SensorEvent` discriminated union, `SensorBatchPayload`, `SensorHeartbeatInfo`, `PassiveNodeEnrichment`, and `validateSensorBatch()`.
- **Exact Bounds & Constants**:
  - `MAX_BATCH_EVENTS = 500`, `MAX_SENSOR_BODY_BYTES = 131_072` (`128 KB`).
  - `sensor_id`: `/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/`.
  - `iface`: `/^[a-zA-Z0-9._:-]{1,32}$/` (must not be `'any'`).
  - `mac`: normalized uppercase colon-hex `/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/`.
  - `name` / `service` / `option60`: trimmed strings capped at `128` characters (control chars stripped).
  - `option55`: max `64` integers, each in `0..255`.
  - `subnet`: valid IPv4 CIDR (`a.b.c.d/0..32`) or `null`.

#### 2. `src/shared/types.ts` (Modify)

- **Type / Scope**: Shared topology node types.
- **Proposed Changes**: Keep `BaseTopologyNode.source?: string` as-is (do not narrow globally in this change); export `SENSOR_ARP_SOURCE = 'sensor_arp' as const` and add optional `passive_names?: readonly string[]`, `dhcp_fingerprint?: { option55: readonly number[]; option60: string | null }`, and `last_sensor_seen_ts?: number` fields on `TopologyNode`.

#### 3. `src/shared/securityAnomalies.ts` (Modify)

- **Type / Scope**: Canonical anomaly kind union.
- **Proposed Changes**: Append `'rogue_dhcp'` and `'sensor_arp_spoof'` to `SECURITY_ANOMALY_KINDS` (updating any exhaustive `Record<SecurityAnomalyKind, ...>` consumers). Both emit `severity: 'crit'` with structured `node_id` (`sensor:<subnet>` or node MAC), `node_name`, and `detail` JSON containing `sensor_id`, `iface`, `subnet`, `server_ip`/`ip`, and `server_mac`/`mac`.

#### 4. `package.json` & `package-lock.json` (Modify)

- **Type / Scope**: Runtime dependency and build scripts.
- **Proposed Changes**: Add `dns-packet` (pure JS/TS, zero native addons) to `dependencies` (note: `fast-check` is already installed in `devDependencies`). Add `"build:sensor": "tsc -p tsconfig.sensor.json"` and wire it into `npm run build` alongside `build:ui`, `build:plugin`, and `build:server`.

#### 5. `tsconfig.sensor.json` (Create)

- **Type / Scope**: TypeScript build config for the sidecar.
- **Proposed Changes**: Mirror `tsconfig.server.json` with `outDir: "dist"`, `rootDir: "src"`, `include: ["src/sensor/**/*.ts", "src/shared/**/*.ts"]`, emitting `dist/sensor/` and `dist/shared/` without pulling in `src/server/` or `src/ui/`.

#### 6. `sensorConfig.ts` (under `src/server/`, Create)

- **Type / Scope**: Environment configuration parser.
- **Proposed Changes**: Parse `SENSOR_TOKENS` (`sensor_id:token,...`, SHA-256 hashed at startup for `timingSafeEqual` verification), `ALLOWED_DHCP_SERVERS` (`<cidr>=<ip1>|<ip2>,...`; missing subnet suppresses `rogue_dhcp` alerting for that subnet), `SENSOR_HOST_TTL_SEC` (default `86400`), and `SENSOR_MAX_HOSTS` (default `2048`). Fail loudly on malformed entries.

#### 7. `src/server/config.ts` (Modify)

- **Type / Scope**: Server config loader.
- **Proposed Changes**: Wire `sensorConfig.ts` into `Settings` (defaults to empty/inert when `SENSOR_TOKENS` is unset).

#### 8. `sensorStore.ts` (under `src/server/`, Create)

- **Type / Scope**: Ephemeral bounded in-memory store.
- **Proposed Changes**: Implement LRU/TTL caches for `sensorHeartbeats` and `sensorHosts` (keyed by normalized MAC), merge `dhcp_fingerprint` and `discovery_name` entries cleanly, evaluate `rogue_dhcp` against `ALLOWED_DHCP_SERVERS`, and detect ARP anomalies: trigger `'sensor_arp_spoof'` on `>= 2` conflicting IP→MAC announcements or `>= 10` `is_garp: true` bursts for the same IP within `30 s`, with a `300 s` cooldown per `(subnet, ip, mac)` / `(subnet, server_ip, server_mac)`.

#### 9. `sensorRoutes.ts` (under `src/server/`, Create)

- **Type / Scope**: HTTP route handler.
- **Proposed Changes**:
  - `POST /api/sensor/events`: Authenticated solely via `X-Sensor-Token` (returns `401` when `SENSOR_TOKENS` is empty or token mismatches), explicitly gated by `isIpAllowed(req.socket.remoteAddress ?? '', settings.allowedCidrs)`, `MAX_SENSOR_BODY_BYTES = 131_072` (`128 KB`), per-`sensor_id` rate limit (`30` requests per `10 s` window → `429`), and `validateSensorBatch()`. Returns `202` with `{ accepted: number; anomalies_triggered: number }`.
  - `GET /topology/sensors`: Requires authenticated session (`viewer` or `admin`). Returns `{ sensors: readonly SensorHeartbeatInfo[] }`, where each entry exposes `sensor_id`, `last_seen_ts`, `ifaces`, `events_accepted_total`, and `stale: boolean` (`now - last_seen_ts > 90`).

#### 10. `src/server/main.ts` (Modify)

- **Type / Scope**: HTTP server router.
- **Proposed Changes**: Intercept `POST /api/sensor/events` in `dispatchRequest()` **before** `handleApiRequest()` (because `handleApiRequest()` enforces `X-API-Key`, rejects non-`GET` with `405`, and skips `isIpAllowed()`). Reuse the existing `readRawJsonBody(req, MAX_SENSOR_BODY_BYTES)` helper (`131_072` bytes; other routes keep `65_536`). Register `GET /topology/sensors` under `handleTopologyRequest()`.

#### 11. `src/server/poller.ts` & `src/server/topologyBuilder.ts` (Modify)

- **Type / Scope**: Topology assembly & anomaly integration.
- **Proposed Changes**: Attach `sensorStore` to `BridgeState`. When `sensorRoutes.ts` marks `sensorDirty = true`, coalesce `rebuildTopology()` in `poller.ts` with a `SENSOR_REBUILD_DEBOUNCE_MS = 3000` timer. Enrich matching live/offline nodes with `passive_names` and `dhcp_fingerprint`. Synthesize sensor-only hosts (`source: 'sensor_arp'`) under the router whose direct/configured subnet matches the event's `subnet` (falling back to the root router when unmapped), reusing `resolveNearestRouterIntruders()` in `src/shared/intruder.ts` so unsaved nodes appear as `is_intruder: true` in the main visible area and move into `Caché ARP / Desconectados` once saved. Forward `rogue_dhcp` / `sensor_arp_spoof` events immediately into `security_anomaly_logs` + Telegram queue.

#### 12. `pcapReader.ts` (under new `sensor` module directory, Create)

- **Type / Scope**: Pure binary classic-libpcap stream reader.
- **Proposed Changes**: Incremental chunk parser reading the 24-byte global header (detecting LE/BE magic numbers and link type) and 16-byte packet headers with strict bounds checks and capped residual buffer. Zero native addons.

#### 13. `packetDecoders.ts` (under new `sensor` module directory, Create)

- **Type / Scope**: Pure RFC binary decoders (`Ethernet/802.1Q`, `ARP`, `IPv4/UDP`, `DHCP`, `mDNS`/`LLMNR`/`NetBIOS` via `dns-packet`, `SSDP`).
- **Proposed Changes**: Decode raw frames into `SensorEvent[]` with strict `offset + length <= buf.length` guards, `is_garp` detection, DHCP Option `12`/`53`/`54`/`55`/`60`/`255` parsing, and `stripRoutedGatewayMac` inline contract: for non-ARP IPv4 packets whose source IP falls outside the capturing interface's direct IPv4 CIDRs, **skip emitting the event** (do not emit `mac: ''`) so the gateway router's MAC is never attributed to remote hosts and `validateSensorBatch()`'s strict MAC regex is always satisfied.

#### 14. `sensorInterfaces.ts` (under new `sensor` module directory, Create)

- **Type / Scope**: Interface validation and CIDR discovery (patterns adapted from `ipdiff3`).
- **Proposed Changes**: Inline `INTERFACE_NAME_REGEX = /^[a-zA-Z0-9._:-]{1,32}$/`, `parseTcpdumpInterfacesOutput()`, `verifyNetworkInterfaceExists()` (explicitly rejecting pseudo-interface `'any'`), `getInterfaceDirectIpv4Cidrs()` (via `os.networkInterfaces()`), and benign `tcpdump` stderr token filter (`listening on`, `packet`, `captured`, `received by filter`, `dropped by kernel`).

#### 15. `sensorRunner.ts` & `index.ts` (under new `sensor` module directory, Create)

- **Type / Scope**: Sidecar daemon entrypoint.
- **Proposed Changes**: Spawn one `tcpdump -w - -U -s 512 -i <iface> "<BPF>"` per interface in `SENSOR_INTERFACES` (adding `-p` when `SENSOR_PROMISC=false`). Build BPF as `(<protocol_clauses>) and not net <cidr1> and not net <cidr2>` (plus optional `and (<SENSOR_BPF_EXTRA>)`). Feed stdout into `pcapReader` → `packetDecoders`, enforce per-interface `SENSOR_MAX_EVENTS_PER_SEC = 100` (dropping excess events and logging a throttled warning at most once per `60 s`), deduplicate in bounded RAM LRU (`MAX_PENDING_EVENTS = 500`, `SENSOR_FLUSH_MS = 1500`), run `60 s` watchdog restart with per-interface `restarting` guard, touch `SENSOR_HEARTBEAT_PATH` (default `/tmp/sensor.heartbeat`) on startup and on every flush/watchdog tick while at least one `tcpdump` child is alive (failing loudly if unwritable), and POST batches to `SENSOR_CENTRAL_URL/api/sensor/events` with `X-Sensor-Token`.

#### 16. `Dockerfile.sensor`, `compose.yaml` & `.dockerignore` (Create / Modify)

- **Type / Scope**: Sidecar container packaging.
- **Proposed Changes**: Create `Dockerfile.sensor` (mirroring root `Dockerfile` build dependencies and running the new `build:sensor` script), use `compose.yaml` for the canonical single-host combined deployment (with `compose.override.yaml` for local dev builds), and add `Dockerfile.sensor` and `docs` to `.dockerignore`.

#### 17. `src/ui/detailFields.ts`, `src/ui/detailFieldExtra.ts`, `src/ui/detailLabels.ts` & `src/ui/settingsPanel.ts` (Modify)

- **Type / Scope**: UI enrichment.
- **Proposed Changes**: Map `'sensor_arp'` in `SOURCE_EXACT_LABELS` (`src/ui/detailLabels.ts`), render passive `mDNS`/`LLMNR`/`NetBIOS`/`SSDP` names and DHCP Option 55/60 fingerprint (when present) via `src/ui/detailFieldExtra.ts` + `src/ui/detailFields.ts` in the `Información` tab of the detail panel, and add a compact read-only `Sensores pasivos` card inside the `'general'` `SettingsSubTab` of `src/ui/settingsPanel.ts` showing heartbeat, interfaces, and subnets.

#### 18. Tests (Create)

- `sensor-pcap-and-decoders.test.ts` (under `tests/`, Create): Unit tests using synthetic RFC binary frames + sanitized real `.pcap` fixtures covering `802.1Q`, ARP/GARP, DHCP Discover/Request (Opt 55/60/12), DHCP Offer/ACK (`rogue_dhcp`), `mDNS`/`LLMNR`/`NetBIOS`/`SSDP`, truncated/corrupt frames, and `fast-check` fuzzing against random `Buffer`s (zero crashes).
- `sensor-routes-and-store.test.ts` (under `tests/`, Create): Verify `SENSOR_TOKENS` `401`/fail-closed, `ALLOWED_CIDRS` enforcement before `handleApiRequest()`, `128 KB` body cap, `429` rate limit, `ALLOWED_DHCP_SERVERS` evaluation (including silent suppression on unconfigured subnets), LRU/TTL eviction, node enrichment without duplicates, unsaved `sensor_arp` → `is_intruder: true`, and saved `sensor_arp` → `Caché ARP / Desconectados`.
- `sensor-interfaces.test.ts` (under `tests/`, Create): Verify `'any'` rejection, `parseTcpdumpInterfacesOutput()`, and `getInterfaceDirectIpv4Cidrs()`.

### Verification Plan

- **Compilation/Build**: `npm run build` (must compile `dist/sensor/`, `dist/server/`, `dist/ui/`, and `dist/plugin/` with exit code `0`).
- **Unit & Property Tests**: `npm run test:coverage` (all new and existing suites green, including `fast-check` fuzz tests on binary decoders).
- **Static Analysis & Linting**: `npm run auditor:full` (`0` errors, `0` new warnings, `Ratchet: OK`) and `npm run auditor:post-build`.
- **Container Build & Runtime Sanity**: `docker build -f Dockerfile.sensor .` succeeds and `tcpdump` starts as non-root `USER 1000:1000` without `EPERM` on a test interface.
- **Integration & UI Verification**: Verify `POST /api/sensor/events` against the local Docker dev server with synthetic sensor batches and confirm live UI enrichment (`Información` tab + Settings `Sensores pasivos` section) and `rogue_dhcp` alerting via `chrome-devtools` MCP.

## Deployment & Operations Manual (Docker Compose + `.env`)

### 1. Generate a Dedicated Sensor Token

Never reuse `BRIDGE_API_KEY` or user passwords. Generate one random token per sensor:

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

### 2. Optimized `Dockerfile.sensor` Blueprint

Aligned with the repository's existing `Dockerfile` conventions and BuildKit best practices:

- `# syntax=docker/dockerfile:1` enables BuildKit features (`--mount=type=bind`, `--mount=type=cache`, `COPY --link`).
- Base images are pinned explicitly (never `:latest`).
- Separate `build`, `prod-deps`, and `runtime` stages keep devDependencies, compilers, and `npm`/`corepack` out of the final image.
- Bind-mounting `package.json` and `package-lock.json` during `npm ci` keeps manifests out of unnecessary cache layers, and `--mount=type=cache` reuses `/root/.npm` and `/etc/apk/cache` across builds.
- `COPY --link --from=... --chown=1000:1000` uses numeric UID:GID because `--link` layers cannot resolve named users from earlier `RUN` steps.
- Running the sensor as non-root `USER 1000:1000` requires granting `cap_net_raw+ep` to `/usr/bin/tcpdump` (with `libcap` installed only temporarily and removed in the same layer) so `tcpdump` can open a raw packet socket while the Node.js process stays unprivileged. On Linux, `no-new-privileges:true` suppresses file capabilities on `execve()` for non-root UIDs, so `snmp-bridge-sensor` omits `no-new-privileges:true` while keeping `cap_drop: [ALL]` + `cap_add: [NET_RAW]` + `read_only: true`; the main `snmp-bridge` server keeps `no-new-privileges:true` and zero capabilities.

```dockerfile
# syntax=docker/dockerfile:1
ARG BUILD_IMAGE=node:26.15.1-slim
ARG RUNTIME_IMAGE=node:26.15.1-alpine

FROM ${BUILD_IMAGE} AS build
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
 && apt-get update && apt-get install -y --no-install-recommends git ca-certificates

RUN --mount=type=cache,target=/root/.npm \
    npm install -g npm@12.2.3

WORKDIR /app
COPY --link package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --allow-git=all
COPY --link tsconfig*.json ./
COPY --link src/ ./src/
RUN npm run build:sensor \
 && find /app/dist/sensor /app/dist/shared -name '*.map' -delete

FROM ${RUNTIME_IMAGE} AS prod-deps
WORKDIR /app
RUN --mount=type=bind,source=package.json,target=package.json \
    --mount=type=bind,source=package-lock.json,target=package-lock.json \
    --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts

FROM ${RUNTIME_IMAGE} AS runtime
ARG APP_UID=1000
ARG APP_GID=1000

RUN --mount=type=cache,target=/etc/apk/cache,sharing=locked \
    apk update \
 && apk upgrade \
 && apk add tcpdump \
 && apk add --virtual .cap-tmp libcap \
 && setcap cap_net_raw+ep /usr/bin/tcpdump \
 && apk del .cap-tmp \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production
WORKDIR /app
COPY --link --from=build --chown=${APP_UID}:${APP_GID} /app/package.json ./package.json
COPY --link --from=prod-deps --chown=${APP_UID}:${APP_GID} /app/node_modules ./node_modules
COPY --link --from=build --chown=${APP_UID}:${APP_GID} /app/dist/sensor ./dist/sensor
COPY --link --from=build --chown=${APP_UID}:${APP_GID} /app/dist/shared ./dist/shared

USER ${APP_UID}:${APP_GID}
LABEL org.opencontainers.image.source="https://github.com/francogp/snmp-bridge"
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["sh", "-c", "test -n \"$(find /tmp/sensor.heartbeat -mmin -2 2>/dev/null)\""]
ENTRYPOINT ["node", "dist/sensor/index.js"]
```

> **Private npm registries (optional):** Never copy `.npmrc` or pass tokens through `ARG`/`ENV`. Use a BuildKit secret mount inside the `npm ci` steps (`--mount=type=secret,id=npmrc,target=/root/.npmrc,required=false`) and build with `docker buildx build --secret id=npmrc,src=<path-to-.npmrc> -f Dockerfile.sensor .`.

#### `.dockerignore` Checklist

Reuse the repository's root `.dockerignore` (already present). Ensure at least these entries remain excluded:

```gitignore
.git
.github
node_modules
dist
docs
*.md
LICENSE
.env
.env.*
!.env.example
**/.npmrc
tests
e2e
data
scratch
```

### 3. Single-Host Example: `snmp-bridge` + `snmp-bridge-sensor` (`compose.yaml`)

Use the canonical filename `compose.yaml` (not `docker-compose.yml`). Parameterize release tags via `.env` (avoid both `:latest` and hardcoded patch versions that go stale in docs), gate the sensor on `condition: service_healthy`, bound resources with `deploy.resources.limits`, and rotate container logs. Let Compose generate container names unless an external script requires a fixed `container_name`.

```yaml
services:
  snmp-bridge:
    image: ghcr.io/francogp/snmp-bridge:${SNMP_BRIDGE_TAG:?Set SNMP_BRIDGE_TAG in .env}
    restart: unless-stopped
    network_mode: host
    user: '1000:1000'
    read_only: true
    tmpfs:
      - /tmp:size=16m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    env_file:
      - .env
    volumes:
      - snmp-bridge-data:/app/data
    healthcheck:
      test: ['CMD', 'node', 'dist/server/healthcheck.js']
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
    deploy:
      resources:
        limits:
          memory: 256M
    logging:
      driver: json-file
      options:
        max-size: '10m'
        max-file: '3'

  snmp-bridge-sensor:
    # For remote hosts without this repo, omit build: and pull the pre-built image instead
    build:
      context: .
      dockerfile: Dockerfile.sensor
    image: ghcr.io/francogp/snmp-bridge-sensor:${SENSOR_TAG:?Set SENSOR_TAG in .env}
    restart: unless-stopped
    network_mode: host
    user: '1000:1000'
    read_only: true
    tmpfs:
      - /tmp:size=16m
    cap_drop:
      - ALL
    cap_add:
      - NET_RAW
    # Do NOT set no-new-privileges:true here: it blocks setcap cap_net_raw+ep on tcpdump for USER 1000:1000
    env_file:
      - .env.sensor
    depends_on:
      snmp-bridge:
        condition: service_healthy
    healthcheck:
      test: ['CMD', 'sh', '-c', 'test -n "$(find /tmp/sensor.heartbeat -mmin -2 2>/dev/null)"']
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
    deploy:
      resources:
        limits:
          cpus: '0.25'
          memory: 64M
    logging:
      driver: json-file
      options:
        max-size: '10m'
        max-file: '3'

volumes:
  # Set external: true when attaching a pre-existing data volume
  snmp-bridge-data:
```

> **Development overrides:** Place local dev-only settings (alternate ports, debug env vars, `develop.watch`, or build overrides) in `compose.override.yaml` so production defaults in `compose.yaml` stay clean.

### 4. Example `.env` (Central `snmp-bridge`)

Add only these keys to the existing `.env` of `snmp-bridge`:

```dotenv
# Release tag pinned per deployment (avoids stale versions in docs and floating :latest)
SNMP_BRIDGE_TAG=<release-tag>
SENSOR_TAG=<release-tag>

# Comma-separated list of <sensor_id>:<token> (SHA-256 hashed in memory)
SENSOR_TOKENS=homelab-lan:REPLACE_WITH_TOKEN_1,cevt-vlan100:REPLACE_WITH_TOKEN_2

# Optional authorized DHCP servers per subnet (for rogue_dhcp alerts)
# Format: <cidr>=<ip1>|<ip2>,<cidr2>=<ip3>
ALLOWED_DHCP_SERVERS=192.168.88.0/24=192.168.88.1,192.168.100.0/24=192.168.100.1

# Ephemeral RAM cache limits (passive fingerprints stay in RAM; only security_anomaly_logs CHECK widens in v21)
SENSOR_HOST_TTL_SEC=86400
SENSOR_MAX_HOSTS=2048
```

### 5. Example `.env.sensor` (Sidecar — Zero DB/SNMP/RouterOS/Telegram Secrets)

```dotenv
SENSOR_ID=homelab-lan
SENSOR_TOKEN=REPLACE_WITH_TOKEN_1
SENSOR_CENTRAL_URL=http://127.0.0.1:8010

# One or more real Ethernet/VLAN interfaces (never "any")
SENSOR_INTERFACES=enp1s0

# Hardware NIC filter first: false passes -p to tcpdump (non-promiscuous)
SENSOR_PROMISC=false

# Active kernel BPF protocols (remove noisy ones such as ssdp or mdns if needed)
SENSOR_PROTOCOLS=arp,dhcp,mdns,llmnr,netbios,ssdp

# Optional kernel BPF exclusions and rate caps
SENSOR_EXCLUDE_CIDRS=
SENSOR_BPF_EXTRA=
SENSOR_MAX_EVENTS_PER_SEC=100
SENSOR_FLUSH_MS=1500
```

### 6. Multi-VLAN / Distributed Remote Sensor Example

Deploy a standalone sensor on another host/VLAN (for example, CEVT `192.168.100.0/24` or a trunk host with `enp3s0,enp3s0.10,enp3s0.100`):

```dotenv
SENSOR_ID=cevt-vlan100
SENSOR_TOKEN=REPLACE_WITH_TOKEN_2
SENSOR_CENTRAL_URL=http://192.168.0.178:8010
SENSOR_INTERFACES=enp3s0,enp3s0.100
SENSOR_PROMISC=false
SENSOR_PROTOCOLS=arp,dhcp,mdns,llmnr,netbios,ssdp
```

### 7. Validate, Start, Verify & Rollback

1. **Validate Compose syntax without leaking secrets:** `docker compose config --quiet` (avoid plain `docker compose config`, which prints interpolated `.env` secrets).
2. **Start both services:** `docker compose up -d --build`
3. **Verify central server stays unprivileged:** `docker inspect "$(docker compose ps -q snmp-bridge)" --format '{{.HostConfig.CapAdd}} {{.Config.User}}'`
4. **Verify sensor heartbeat:** query `GET /topology/sensors` (authenticated) or open the `Sensores pasivos` section in Settings.
5. **Verify sensor traffic & CPU cap:** `docker stats --no-stream "$(docker compose ps -q snmp-bridge-sensor)"` (should stay well under `0.25` CPU and `64M` RAM).
6. **Rollback (non-destructive):** `docker compose stop snmp-bridge-sensor && docker compose rm -f snmp-bridge-sensor` and remove `SENSOR_TOKENS` from `.env`. Never pass `-v` (`docker compose down -v`) unless you explicitly intend to delete the `snmp-bridge-data` SQLite volume.

---

Drafted with EGM.
