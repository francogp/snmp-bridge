# Purpose

Shared domain types and pure formatting utilities consumed by both backend and UI modules.

## Ownership

Core maintainers governing cross-boundary contracts between `src/server` and `src/ui`.

## Local Contracts

- Must remain environment-agnostic with zero Node.js built-in or DOM imports.
- Declare strict compile-time domain types with zero `any` or untyped string dictionaries.
- **Unified port label format**: Format `Port`, `ether`, and `eth` interface labels uniformly as `Ether X` via `shortPortLabel()`, and format `SFP`/`SFP+`/`QSFP`/`QSFP+`/`QSFP28`/`SFP28`/`gi`/`fa`/`te`/`wlan` labels with a single space before the port number (e.g., `SFP 9`, `SFP+ 1`). Accept optional whitespace or hyphen separators (`[\s-]*`) so RouterOS names like `ETHER-10-LAN` and `SFP-1-WAN` normalize to `Ether 10` and `SFP 1`.
- **Link quality alert gating & canonical keys**: Gate `opt.tx_fault === true` on `input.status === 'up'` inside `evaluateOpticalAndTemp()` (matching `rx_loss` and `optical_rx_dbm`). Classify wireless interfaces via `LinkMedium = 'wireless'` (`IF_TYPE_IEEE80211` exported from `src/server/snmpOids.ts`, or start-anchored `isWirelessInterfaceName()` in `linkQuality.ts`), returning `'ok'` in `evaluateCopperAndFlaps()` and guarding `pushPortQualityAlert()` so radio retransmissions/client transitions never trigger `link_quality` alerts (real Wi-Fi signal health uses `RSSI` dBm alerts). In `pushLinkQualityAlerts()`, normalize `signalKey` via `stripLinkPortAlias()` (stripping `(...)` aliases while keeping `displayName` in the visible `label`) and deduplicate with `crit > warn` precedence. Keep `stripLinkPortAlias()` local to `nodeAlerts.ts` to avoid adding dependents to `format.ts`.

## Key Files

- [activityIntervals.ts](activityIntervals.ts) — Pure RLE online/offline activity interval contracts, window clipping, summary computation, and local-day `Temporal` slicing helpers.
- [alertLabels.ts](alertLabels.ts) — Pure, DOM-free Spanish alert presentation label formatters shared between UI and server.
- [alertRegistry.ts](alertRegistry.ts) — Dynamic Single Source of Truth alarm registry driving UI filters, Telegram toggles, bulk editors, and server validation.
- [auth.ts](auth.ts) — Shared `AUTH_ROLES`, session/login payloads, credential bounds, and history range options (`24h`/`7d`/`30d`/`90d`).
- [deviceIdentity.ts](deviceIdentity.ts) — Canonical `dev:<MAC>` ID helpers, physical MAC eligibility filters, OEM serial sanitizer, and multi-IP/MAC pair builder.
- [deviceKindResolver.ts](deviceKindResolver.ts) — Pure device kind classification heuristics and `ALERT_ICON_KEYS` catalog.
- [deviceKinds.ts](deviceKinds.ts) — Canonical `DEVICE_KINDS` union, type guard, and Spanish labels for UI icon overrides.
- [deviceProfiles.ts](deviceProfiles.ts) — Shared Layer-2 `device_profiles` DTOs, `DEFAULT_DEVICE_PROFILES_SEED` (60 default profiles including monitored exporters, passive A1 kinds, `ups_snmp_v2c`, and SNMPv3 defaults), protocol normalization, and runtime response guards.
- [diskFormat.ts](diskFormat.ts) — Pure disk name, size formatting, and fullest-volume selection helpers.
- [errorLog.ts](errorLog.ts) — Shared error log DTOs, per-source quota constants (`700`/`300`), pre-truncation secret redaction, validators, and Markdown formatter.
- [format.ts](format.ts) — Pure port and uptime display formatting helpers.
- [intruder.ts](intruder.ts) — Pure nearest-ancestor router BFS for intruder flagging and unsaved descendant counts.
- [ipConflicts.ts](ipConflicts.ts) — Pure IP conflict detector (`active_arp_clash`, `arp_flip_flop`, `dhcp_conflict`) with multi-NIC/MLO exclusions.
- [ipMacPairs.ts](ipMacPairs.ts) — Multi-IP / MAC pair deduplication and primary-first sorting helper.
- [labelDrift.ts](labelDrift.ts) — Pure port-label vs. `host_name` drift detection helpers shared by topology builder and UI (`isLabelDriftEligibleType` evaluates all real device types wired directly to a `switch`/`router`, excluding only synthetic `wan`/`hub`).
- [linkQuality.ts](linkQuality.ts) — Pure physical link quality evaluator (`evaluatePortQuality`, `mergeLinkQuality`, `formatLinkQualitySummary`) for fiber DDM and copper errors/duplex/flaps/uplink.
- [linkQualityFormat.ts](linkQualityFormat.ts) — Summary formatter, reason sorting, and optical/rank helpers for `linkQuality.ts`.
- [locations.ts](locations.ts) — Pure hierarchical location tree types, cycle-guarded path/parent metadata builder, DFS option flattener, and cycle detector.
- [mac.ts](mac.ts) — Pure MAC address normalization helper.
- [nodeAlerts.ts](nodeAlerts.ts) — Threshold-based alert evaluation (`signalKey`, `wifi_rssi`) and `resolveConnectivityState()` shared by UI and Telegram evaluator.
- [nodeDisplayName.ts](nodeDisplayName.ts) — Canonical node display name source resolution, preference guards, and global priority order validation.
- [normalize.ts](normalize.ts) — Pure text and device name normalization helpers.
- [routerFallbackLabels.ts](routerFallbackLabels.ts) — Single source of truth for synthetic router fallback link labels shared between server and UI.
- [securityAnomalies.ts](securityAnomalies.ts) — Shared security anomaly DTOs (`sysname_drift`, `managed_identity_mismatch`, `mac_spoof_simultaneous`, `mac_spoof_flapping`, `rogue_dhcp`, `sensor_arp_spoof`, `host_description_changed`), severity/kind guards, and quota constants (`SECURITY_LOG_MAX_ROWS = 1000`).
- [sensor.ts](sensor.ts) — Shared domain types, bounds constants, and strict runtime validator (`validateSensorBatch`) for the passive multi-network sensor sidecar.
- [serialSanitizer.ts](serialSanitizer.ts) — OEM serial number and SMBIOS UUID sanitizer rejecting dummy vendor placeholders.
- [signal.ts](signal.ts) — Pure wireless signal quality classification helpers.
- [telegram.ts](telegram.ts) — Shared Telegram DTOs, validation bounds, `normalizeTelegramChatId()`, role-clamped cooldown helper, and `isTelegramMePayload()` guard (`can_edit_chat_id`, `protect_content`).
- [telegramSendLog.ts](telegramSendLog.ts) — Shared DTOs, quota constants (`TELEGRAM_SEND_LOG_MAX_ROWS = 1_000`), and kind guard for the general Telegram send history log.
- [users.ts](users.ts) — Shared managed-user DTOs (`ManagedUserSummary`, `UsersListPayload`, create/update/delete bodies), username regex, and runtime guards.
- [vault.ts](vault.ts) — Shared protocol-based credential vault unions (`VAULT_PROTOCOLS`, `NODE_DEVICE_PROTOCOLS`, including `windows_exporter` and `node_exporter`), DTOs (including `NodeBindingsResponse` device profile fields), step-up TTL, audit/rate-limit bounds, `SENSOR_DHCP_ALLOWLIST_META_KEY`, and runtime type guards (`isVaultProtocol`, `isNodeDeviceProtocol`, `isVaultBindingLevel`).
- [thresholds.ts](thresholds.ts) — Pure shared alert threshold contracts, defaults (including descending `wifi_rssi` and `printer_supply`), `evalFanStatus()`, per-`DeviceKind` resolution, and fail-loud validation.
- [topologyMoveLog.ts](topologyMoveLog.ts) — Shared topology-move diagnostic log DTOs, outcome union (`alert` | `batch` | `grace` | `frozen`), and quota constants (`TOPOLOGY_MOVE_LOG_MAX_ROWS = 1_000`).
- [types.ts](types.ts) — Canonical topology, device, printer (`PrinterTelemetry`, `isPrinterHrStatus`, `isReceptacleFull`, `resolvePrinterTotalPages`, `PRINTER_PRIMARY_INK_COLORS`), connectivity SSoT (`isRetainedOfflineSource`, `isConfirmedOnlineNode`), alert, history (`hours`, `bucket_seconds`), and API payload TypeScript interfaces (`TopologyPrefs` removed in favor of browser `localStorage`).
- [vmVendor.ts](vmVendor.ts) — Closed `VmNicVendor` detection and display labels shared by server and UI.
- [wol.ts](wol.ts) — Pure Wake-on-LAN magic packet builder, IPv4 broadcast calculator, standby port predicate, and online guard.

## Work Guidance

- Keep functions small, deterministic, and covered by unit tests.
- Update both `src/server` and `src/ui` callers when changing shared contracts.

## Verification

- `npm run build:server` — Verify server compilation against shared types.
- `npm run build:ui` — Verify UI bundle compilation against shared types.

## Child DOX Index

This is a leaf directory containing shared contracts and formatters directly; no nested child `AGENTS.md` files exist.
