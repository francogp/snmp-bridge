# Purpose

Decoupled, least-privilege passive Layer 2 sensor sidecar (`snmp-bridge-sensor`) that captures low-volume control and discovery traffic (`ARP`, `DHCP`, `mDNS`, `LLMNR`, `NetBIOS`, `SSDP`) via kernel BPF filters and posts signed batches to `POST /api/sensor/events`.

## Ownership

| Agent       | Role              | Description                                     |
| ----------- | ----------------- | ----------------------------------------------- |
| `developer` | General Developer | Passive sensor daemon, decoders, and packaging. |

## Local Contracts

- Zero native C++ addons; all classic-libpcap and RFC protocol decoders operate on bounds-checked `Buffer`s.
- Pseudo-interface `any` is unconditionally rejected; only real Ethernet/VLAN interfaces are accepted.
- Routed non-ARP IPv4 packets outside the interface's direct IPv4 CIDRs are skipped (`stripRoutedGatewayMac`).
- Keep zero DB, SNMP, RouterOS, or Telegram credentials inside the sidecar.
- Send an empty heartbeat batch every `30 s` when idle so healthy sensors on quiet segments never flip to `stale`.
- Always normalize interface CIDRs through `maskIpv4Cidr()` before emitting `ifaces[].subnet` (e.g. `172.18.0.0/16`, never host IP `172.18.0.3/16`).

## Key Files

- [dns-packet.d.ts](dns-packet.d.ts) — Minimal TypeScript declaration for `dns-packet`.
- [index.ts](index.ts) — Sidecar daemon entrypoint.
- [packetDecoders.ts](packetDecoders.ts) — Pure RFC binary decoders for Ethernet/802.1Q, ARP/GARP, DHCP (Options 12/53/54/55/60/255), mDNS/LLMNR/NetBIOS, and SSDP.
- [pcapReader.ts](pcapReader.ts) — Pure binary classic-libpcap stream reader (LE/BE magic numbers, bounded residual buffer).
- [sensorInterfaces.ts](sensorInterfaces.ts) — Interface validation (`any` rejected), direct IPv4 CIDR discovery, benign stderr filter, and kernel BPF builder.
- [sensorRunner.ts](sensorRunner.ts) — Per-interface `tcpdump` lifecycle, LRU deduplication, single-flight batch uploader, watchdog restart, and heartbeat file writer.

## Work Guidance

- Always use `Temporal.Now.instant().epochMilliseconds` instead of `Date.now()`.
- Never emit empty MAC strings; drop unattributable routed packets instead.
- Keep `src/sensor/` free of imports from `src/server/` or `src/ui/`.

## Verification

- `npm run build:sensor` — Verify sidecar TypeScript compilation.
- `npm run test:coverage` — Run sensor unit and `fast-check` fuzz test suites.
