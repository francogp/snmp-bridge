# Purpose

Standalone topology web UI and embeddable plugin frontend built with TypeScript and scoped SCSS.

## Ownership

Frontend maintainers managing SVG topology rendering, layout, gauges, detail inspection, and history views.

## Local Contracts

- Build both standalone UI (`dist/ui/`) and embeddable plugin (`dist/plugin/`) bundles cleanly.
- Use `globalThis` instead of environment-specific globals and avoid silent ID/name fallbacks.
- Keep styling scoped under `src/ui/styles/` using design tokens.
- Defer `svg.setPointerCapture(pointerId)` until pointer movement exceeds the drag threshold (`>= 5px`) inside `pointermove`, and handle node selection on `click` so Chromium does not hijack node click events when opening the detail panel.
- Guard `data-refresh-seconds` parsing against empty or whitespace-only strings before calling `Number(...)`.
- **Offline retained quiet state vs critical nodes**: Render `source === 'offline_retained' && alert_mode !== 'critical'` with `#64748b` slate stroke (`stroke-dasharray="2,3"`) and the discreet `.sb-ghost-badge` without emitting a red alert or Alerts sidebar entry; keep red `Offline (Crítico)` alerts exclusively for `alert_mode === 'critical'` nodes whose `status === 'down' || status === 'arp'` (covering offline hosts pinned by permanent static RouterOS ARP entries) and `Intruso` critical alerts whenever `is_intruder === true` and `alert_mode !== 'ignored'`.
- **Online-first host ordering & collapsible ARP section**: Group confirmed online hosts (`!isInactiveOrArpHost(node)`) above unconfirmed ARP/offline/stale hosts. Render inactive non-critical hosts beneath a collapsible SVG header bar (`Caché ARP / Desconectados (N)`) expanded by default and persisted via `globalThis.localStorage` key `sb_arp_collapsed:<parentId>`; `alert_mode === 'critical'` nodes always stay in the visible primary group.
- **Router Wi-Fi signal pill precedence & width-aware bounds**: `isWirelessBand()` (`2.4G`/`5G`/`6G` or `rssi !== undefined`) must run **before** `isRouterAccessPortLink()` in `rendererLinkLabels.ts`, and `routerWifiClients` must be placed directly under the router **before** `HUB_MIN_MACS` in `topologyNodes.ts`. `wrapNodeTitle()` and `shortVendor()` derive limits from real card inner width (`w - stripeW`), and `computeBounds()` derives bounds from placed nodes + `arpSections` without forcing `minX = -460`.
- **Collapsible router simple queues**: Render real queue names in the expanded `QUEUES (N)` card section using an SVG `<path>` chevron, real bandwidth scaling (`QUEUE_REF_MBPS = 100`), persistent `globalThis.localStorage` collapse state keyed by `sb_queues_collapsed:<nodeId>`, hierarchical `depth` indentation with SVG `L`-connectors, and dimmed `[X]`/`[I]` markers for disabled/invalid queues (mirrored in `detailTables.ts`).
- **Router child port pills**: `drawLinkLabel()` in `rendererLinkLabels.ts` must render port/rate pills for `tgtType === 'router'` alongside `tgtType === 'switch'`.
- **SVG, tooltip & layout performance**: Avoid per-card `<defs><clipPath>` (use rounded-left `<path class="sb-card-stripe">`), memoize `sizeById`/`alertsById` per topology payload, cache tooltip `hostRect` via `ResizeObserver` with cancelable `rAF`, pause polling on `visibilitychange`, and compute real asymmetric `fitsBesideSingleInfra` spacing without artificial mirror padding.
- **Collapsible legend & touch camera**: `legendPanel.ts` defaults collapsed on `(max-width: 720px), (pointer: coarse)` and persists state via `sb_legend_collapsed:<baseUrl>`. `svgCamera.ts` handles unified Pointer Events (1-finger/primary drag pan past `5px`, 2-finger pinch-to-zoom + pan with re-anchor on release, double-tap zoom/fitAll, mouse `wheel`, and `data-no-pan` guards).
- **Bottom IP standardization & expand pill clearance**: Render IP pills/chips at the bottom of cards (excluding `wan` and `camera`) via `nodeIpChips.ts`, and anchor expand pills (`+N hosts` / `− hosts`) strictly below `h / 2` so they never overlap bottom IP chips.
- **Left icon stripe & VM card line invariant**: Preserve the full-height `path.sb-card-stripe` Font Awesome device-icon stripe on every node card, render `Host:`/`Puerto:` via the shared `vmHostLine()` helper in both `gaugeSubtitle()` and `cardLine()` (before the `'ARP'` fallback), and keep `MULTI_IP_SIDE_MARGIN = 22` aligned with `GAUGE_PAD_X * 2`.
- **Hypervisor card styling & router FDB port pills**: Promoted SNMP hypervisors (`is_hypervisor: true`) use `#06b6d4` with the subtle `.sb-hv-ring` outer halo, are treated as non-collapsible infra children in `partitionTopologyLinks()` (so collapsed switches never orphan them to the top row), and hide redundant `Host:` lines when already nested (`node.hypervisor_id`). `drawLinkLabel()` renders port pills on router FDB access links too while excluding synthetic fallback labels via `isRouterFallbackLinkLabel()` from `src/shared/routerFallbackLabels.ts`.
- **Unified Rack Ear, status toggle, intruder visibility & band contrast**: Render `.sb-trust-pill.sb-rack-ear` inside a single outer `<rect>` (`w + earW`), toggled by the persistent `#sb-chk-status-ear` header checkbox (`localStorage` via `localPrefs.ts`, default ON). Intruders (`is_intruder === true`) are never hidden inside collapsed host groups or `Caché ARP / Desconectados`, and offline/ARP intruders (`arp_fallback`, `offline_retained`, `source === 'arp'`, `status === 'arp'`, `status === 'down'`) keep a dashed red border (`2,3`, `#ef4444`). Wi-Fi `2.4G` uses Teal `#14b8a6` (pill text `#ccfbf1`), `hub` uses Slate `#94a3b8` dashed, AP EasyMesh uses `#ec4899`, and `#f59e0b` is reserved strictly for warnings/stale/dropped states.
- **Grouped legend & lint target constraints**: Keep `DEFAULT_LEGEND_ITEMS` grouped into `Equipos`, `Cableado y estado`, `Inalámbrico`, and `Alertas` (`legendPanel.ts`). In `e2e/`, use `[...arr].sort(...)` instead of `toSorted()` (`TS2550`); keep capitalized `Scale(...)` in `src/ui/styles/_animations.scss` for Stylelint `sass-traps/collision-casing`; keep `synthetic?: boolean` in `src/shared/` for `@francogp/domain-type(no-boolean-literal-annotation)`.
- **Live node-backed history labels, X-axis & quick filters**: Resolve titles for all `Histórico` charts (`device`, `router`, `wan`, `switch_port`) and quick-filter dropdown options (`listHistoryFilterOptions(data, nodes)`) from live topology nodes via `buildNodeLabelMap(nodes)` in `historyView.ts` while keeping stable SQLite keys. Render `#sb-hist-range` (`24h`/`7d`/`30d`/`90d` filtered by `retention_days`), `If-None-Match` caching per range with `historyFetchSeq` guard, and `Temporal`-formatted X-axis timestamps (`viewBox="0 0 400 136"`).
- **Option B login UI, RBAC & local preferences**: Bootstrap auth via `GET /topology/auth/session` (fail-closed retry UI on error). Render Option B NOC Split Telemetry (`loginView.ts`) when unauthenticated and `AUTH_PUBLIC_VIEWER=false`, or read-only viewer mode with `#sb-btn-login` when `true`. Gate `tabSettings`, `refreshBtn`, canvas WoL anchor tabs (`rendererCards.ts`), and `detailPanel.ts` mutable controls (`DetailPanelOptions.readOnly`) strictly to `admin`. Persist UI/layout/panel prefs in `localStorage` (`localPrefs.ts`) without wiping them on logout or `401`.
- **Alert badge severity colors, centering & Option C card identity**: Never place pulsing alert animations inside the toggleable Rack Ear (`#sb-chk-status-ear`); render `.sb-crit-halo` (`1s` `#ef4444`) or `.sb-warn-halo` (`2s` `#f59e0b`) sharing `@keyframes sb-alert-halo-pulse` via `--sb-halo-duration` on `.sb-alert-badge` (suppressed inside `.sb-alerts-list`), preserve each node's identity/band left stripe on warning (`#2a2216` fill) and non-intruder critical (`#2b1d20` fill) cards while keeping the animated diagonal hazard stripe (`.sb-intruder-hazard`) exclusive to intruders, center icons mathematically via `startX = bx + (bw - contentW) / 2`, color each icon by its own worst severity using exact bar tokens (`COLOR_CRIT` / `COLOR_WARN`), and keep `.sb-btn` as `display: inline-flex; align-items: center; gap: var(--sb-gap-sm)` for exact vertical alignment.
- **Unique alert icons & intruder-first sidebar ordering**: Keep zero duplicate SVG paths inside `FA_ALERT_ICONS` (1:1 mapping in `src/shared/nodeAlerts.ts`, `heat` fire exclusive to `temp_c >= crit`). Sort `alertsPanel.ts` entries strictly by `hasIntruder` first, then `hasIpConflict`, then `hasCrit`, then alphabetical title.
- **SVG pan selection guard & safe panel containment**: Keep `user-select: none` scoped strictly to `.sb-svg` (leaving `.sb-detail-panel` and tables copyable) and clear accidental selections once on drag threshold crossing in `svgCamera.ts`. Use `contain: layout style` on `.sb-detail-panel` (avoiding paint containment so `.sb-dp-icon-menu` is never clipped) and `contain: layout style paint` on `.sb-alerts-inner` (never on `.sb-alerts-panel` so collapsed `.sb-alerts-tab` remains visible).
- **Incremental in-place panel rendering**: `detailPanel.ts` preserves 11 stable DOM slots via `panelSessions` (`WeakMap`, cleared in `destroyDetailPanel()`, including `macLinkHost` and `wolHost`), syncs alert controls in place without destroying `<fieldset>` or `scrollTop`, and uses `destroyDetailPanel(panel)` from `appendDeleteSection`. `historyView.ts` mounts `.sb-detail-charts` inside `.sb-dp-charts-slot`, `plugin.ts` guards all 3 `renderNodeHistoryCharts` call sites via `lastDetailHistoryKey`, and `alertsPanel.ts` guards full `render()` with a signature including card visual fields while preserving `listEl.scrollTop`.
- **Offline/ARP `wifi_client` colors & unified link styles**: Evaluate `arp`/`arp_fallback`/`offline_retained` (non-critical, `#64748b`) and `status === 'down'` (`#52525b`) before `wifi_client` band colors in `nodeColors.ts`, use `#cbd5e1` pill text for down links in `rendererLinkLabels.ts`, and in `rendererLinks.ts` evaluate `status === 'down'` before `link.band` so `offline_retained` and `arp` share dotted slate connectors (`2,3`, `1.2`, `0.55`), other `down` links use dashed `#52525b` (`5,4`), and online Wi-Fi uses `6,4`.
- **In-place selection aura, zero-reflow sizing & accessibility hygiene**: Use `syncSelectionAura()` (`rendererCards.ts`) in `openDetailPanel`/`closeDetailPanel` without rebuilding the SVG tree; cache `topoView` dimensions via `ResizeObserver` before mutating SVG in `renderGraph()`; cache `alertsPanel.ts` `listEl.scrollTop` via a `{ passive: true }` `scroll` listener (cleaned up in `destroy()` and reset when `visibleCount === 0`) instead of reading `scrollTop` inside `render()`; prefix interactive SVG `aria-label` attributes with their exact visible text (WCAG 2.5.3, e.g. `.sb-anchor-tab-interactive` in `rendererCards.ts`); and keep every dynamic `<label>` bound to a real control (`htmlFor`/`id` in `detailPanel.ts`, `<div>` heading in `detailHypervisorEditor.ts`) with explicit `name` attributes on inputs/checkboxes.
- **Zero-RTT bootstrap, lazy hidden tabs & atomic SVG swap**: `mountTopologyWidget()` accepts an optional `initialSession` (parsed and validated in `index.ts` via `isAuthSessionPayload()`) to skip the initial `/topology/auth/session` round-trip while keeping fallback fetch intact for embedded plugins. Explicit `ActiveTab` state gates lazy hydration of `histView` and `settingsPanel` so hidden tabs stay unpopulated on boot; `bootstrapInitialData()` awaits settings and topology before a single initial `renderGraph()` and defers background history prefetch (`1.5s` + `requestIdleCallback`); `renderTopologySvg()` builds layers detached and commits them atomically via `svg.replaceChildren(...)`.

- **Localized presentation boundary (`detailLabels.ts`)**: Keep backend, API, and SQLite domain identifiers strictly untouched (`NodeStatus`, `WifiBand`, `node.source`, `IpConflictReason`, `SettingSource`, `HubKind`, `WolUiState`, `AnchoredPortInfo['port_status']`, `Printer*`). Format all user-facing Spanish copy through `src/ui/detailLabels.ts` and expose raw technical values via native HTML `title` tooltips (`rawHint` / `buildTechnicalHint()`).
- **Printer SNMP telemetry UI**: `resolveDeviceKind()` auto-resolves nodes with `node.printer` to `'printer'` without mutating manual `node.icon_kind`. `src/shared/nodeAlerts.ts` evaluates `thresholds.printer_supply` dynamically in runtime (descending `warn > crit`, `consumed` only, `crit` wins over `warn` on `ink:${color}` dedup, ignoring `offline`/`warmup`). `detailPanel.ts` exposes `onOpenHistory` even in `readOnly` mode to jump straight to `Histórico` with `pendingHistDeviceId` in `plugin.ts`.
- **Printer card ink strip & Font Awesome icons**: Render `.sb-printer-ink-strip` directly above bottom IP chips (`nodeGeometry.ts` + `nodeSizeParts.ts` + `rendererCards.ts`), using colored progress bars when `level_pct !== null` and binary `OK` pills or `FA_ALERT_ICONS.hddHealth` (`fa-circle-exclamation`, never raw `!` or Unicode emojis) when empty/depleted. Track resolved per-kind `printer_supply` thresholds in `detailPanel.ts` `sectionsSig`, clear `pendingHistDeviceId` on tab switch/manual select in `plugin.ts`, and break equal-severity `ink:${color}` ties by lower `%` in `src/shared/nodeAlerts.ts`.
- **Single-owner Toast-only notifications & FIFO bottom-left queue**: Route all transient errors, validation failures, and action confirmations exclusively through `toast.ts` (`popover="manual"`, persistent `.sb-sr-only` `aria-live` siblings, `align-items: center`, click-to-dismiss respecting text selection, pause-on-hover/focus, extended durations). Do not render inline error banners (`.sb-settings-banner`, `.sb-dp-error`, `.sb-dp-maclink-err`, `.sb-users-feedback`, `.sb-wol-alert`/`.sb-wol-status`, `.sb-tg-inline-msg`). Keep `plugin.ts` as the single emitter for server/network mutations and pass `onNotify` into `detailMacLinkEditor.ts` only for client-side validation. Use `flex-direction: column` with `region.appendChild(card)` in `_toast.scss` so newest toasts enter at the bottom and older ones shift upward (matching DOM FIFO order and `active[0]` eviction).
- **Shared sortable headers, Hybrid Mode C loading states & `Z_LAYERS` SSoT**: Reuse `createSortableHeaders()` (`tableSort.ts`) across `Telegram` and `Opciones → Errores` (defaulting `Errores` to `Fecha` descending). Drive async tabs/panels through `asyncPanel.ts`, `loadingState.ts`, and the declarative `SettingsTabDescriptor` registry in `settingsPanel.ts`, and include `&[hidden] { display: none; }` on every toggleable `display: flex|grid` class because `topology.scss` has no global `[hidden]` reset. Keep `Z_LAYERS` (exact export name) in `src/ui/zLayers.ts` synchronized with `--z-*` tokens in `topology.scss` and referenced from `.auditor/audit.config.ts`.

## Key Files

- [alertsPanel.ts](alertsPanel.ts) — Collapsible right-hand active alerts sidebar with persisted severity and category filters.
- [asyncPanel.ts](asyncPanel.ts) — Generic inheritable async panel controller (`fetchSeq`, query-aware `inFlight` dedup, caching, `setData`, `HttpError` 401 handling, and Hybrid Mode C transitions).
- [detailFieldExtra.ts](detailFieldExtra.ts) — Supplemental hub, virtualization, disk, metric, and timestamp field builders for node details.
- [detailFields.ts](detailFields.ts) — Pure node detail field builders for tooltips and the detail drawer.
- [detailHypervisorEditor.ts](detailHypervisorEditor.ts) — Inline hypervisor host and VM notes editor section for the detail panel.
- [detailLabels.ts](detailLabels.ts) — Pure, DOM-free Spanish presentation label formatters and technical `title` hint builders for domain values.
- [detailMacLinkEditor.ts](detailMacLinkEditor.ts) — Inline secondary MAC link/unlink editor for endpoint nodes (Wi-Fi 7 MLO / multi-NIC).
- [detailPanel.ts](detailPanel.ts) — Interactive node detail drawer rendering metadata and alerts.
- [detailTables.ts](detailTables.ts) — Detail panel table section builders for drives, cameras, ports, interfaces, and storage.
- [detailTelegramEditor.ts](detailTelegramEditor.ts) — Collapsible per-node Telegram opt-in alert editor mounted inside the detail panel.
- [deviceIcons.ts](deviceIcons.ts) — Font Awesome Free Solid v6 inline SVG catalog, XSS-safe DOM builder, WCAG contrast helper, and `resolveDeviceKind()` heuristics.
- [errorsApi.ts](errorsApi.ts) — Pure HTTP client helpers for `/topology/errors` and `/topology/admin/errors`.
- [errorsSettingsTab.ts](errorsSettingsTab.ts) — Admin-only `Opciones → Errores` debug log tab with filters, detail preview, inline clear confirmation, and LAN/iOS-safe copy buttons.
- [gauges.ts](gauges.ts) — Signal bar, utilization, and temperature gauge SVG builders.
- [helpTooltip.ts](helpTooltip.ts) — Generic modern accessible tooltip/toggletip (`popover="hint"`, `interestfor`, Anchor Positioning fallback).
- [historyView.ts](historyView.ts) — Historical metrics chart and table view renderer.
- [index.ts](index.ts) — Standalone browser entrypoint wiring API polling and UI controls.
- [layout.ts](layout.ts) — Deterministic hierarchical topology node layout calculator.
- [layoutAnchors.ts](layoutAnchors.ts) — WAN uplink and external/public host anchor placement helpers.
- [layoutHostState.ts](layoutHostState.ts) — Classifies confirmed online hosts versus inactive ARP/offline/stale hosts.
- [layoutPortKey.ts](layoutPortKey.ts) — Port family and Wi-Fi band sort key parsing for deterministic topology ordering.
- [layoutSort.ts](layoutSort.ts) — Deterministic sibling ordering by physical port (`Ether < SFP / SFP+ / SFP28 < QSFP < wlan/band`), then immutable `mac` → numeric `ip` → `id`.
- [legendPanel.ts](legendPanel.ts) — Collapsible top-left color legend panel defaulting collapsed on mobile/coarse viewports.
- [loadingState.ts](loadingState.ts) — Accessible loading-state primitives (Hybrid Mode C: skeleton builders, native indeterminate `<progress>`, persistent `\u00A0` `role="status"` announcer, `inert` focus rescue, and retry card).
- [localPrefs.ts](localPrefs.ts) — Per-browser `localStorage` preferences (`expand_all_hosts`, `show_status_ear`, capped `expanded_parents`, `history_hours`) preserved across logout/`401`.
- [loginView.ts](loginView.ts) — Option B NOC Split Telemetry login view (pure DOM, Trusted Types safe, collapsible to single column on mobile/embed).
- [metricThresholds.ts](metricThresholds.ts) — Shared metric thresholds and severity color helpers.
- [nodeColors.ts](nodeColors.ts) — Semantic border and accent color mapping for topology node cards.
- [nodeGeometry.ts](nodeGeometry.ts) — Node bounding box sizing helpers.
- [nodeSizeParts.ts](nodeSizeParts.ts) — Internal base width, vendor/VM line, and queue sizing helpers for `nodeGeometry`.
- [nodeIpChips.ts](nodeIpChips.ts) — Bottom IP chip layout calculations shared between `nodeGeometry` and `rendererCards`.
- [wolModal.ts](wolModal.ts) — Native `<dialog>` Wake-on-LAN confirmation modal backed by `@francogp/auditor/modals`.
- [zLayers.ts](zLayers.ts) — Canonical `Z_LAYERS` scale built with `resolveModalZLayers()` from `@francogp/auditor/modals` (`STICKY`, `LEGEND`, `ALERTS`, `DETAIL`, `MODAL`, `TOOLTIP`, `TOAST`).
- [nodeSearch.ts](nodeSearch.ts) — Pure topology node search matching and zoom-preserving camera centering helpers.
- [nodeTitle.ts](nodeTitle.ts) — Node title resolution and line-wrapping helpers for SVG topology cards.
- [plugin.ts](plugin.ts) — Embeddable plugin entrypoint exported via `snmp-bridge/plugin`.
- [renderer.ts](renderer.ts) — Topology SVG canvas coordinator, status bar, and tooltip rendering.
- [rendererCards.ts](rendererCards.ts) — SVG node card, gauge bar, alert badge, and host-expand pill rendering helpers.
- [rendererLinkLabels.ts](rendererLinkLabels.ts) — SVG link label rendering helpers for Wi-Fi signal pills, backhaul lines, and port pills.
- [rendererLinkPaths.ts](rendererLinkPaths.ts) — Orthogonal SVG link path builders for shared-trunk bus and ARP section routing.
- [rendererLinks.ts](rendererLinks.ts) — SVG link path routing and link label rendering helpers.
- [rendererPills.ts](rendererPills.ts) — SVG pill and signal-bar badge helpers for topology links.
- [scss.d.ts](scss.d.ts) — Ambient module declaration for SCSS side-effect imports.
- [searchPanel.ts](searchPanel.ts) — Floating node search/filter bar placed above the color legend with match counter and prev/next navigation.
- [settingsPanel.ts](settingsPanel.ts) — Persistent gear-tab settings panel for global thresholds, sparse per-`DeviceKind` overrides, and Phase 1 safe `.env` runtime options with hot-reload.
- [svgCamera.ts](svgCamera.ts) — Unified Pointer Events camera controller for SVG pan, pinch-to-zoom, wheel zoom, and double-tap.
- [svgDom.ts](svgDom.ts) — Shared SVG and HTML DOM element creation helpers.
- [tableSort.ts](tableSort.ts) — Shared accessible sortable table header helper (`aria-sort` + rotating caret icon).
- [telegramApi.ts](telegramApi.ts) — Pure HTTP client helpers for `/topology/me/telegram*` endpoints and exported `readErrorDetail()`.
- [telegramSettingsTab.ts](telegramSettingsTab.ts) — Settings sub-tab for per-user Telegram account configuration (read-only Chat ID for `viewer`) and bulk device alert editing.
- [toast.ts](toast.ts) — Global accessible bottom-left toast host using Top Layer `popover="manual"`, persistent `aria-live` siblings, pause-on-hover/focus, and FIFO max `4`.
- [usersApi.ts](usersApi.ts) — Pure HTTP client helpers for `/topology/admin/users` CRUD endpoints.
- [usersSettingsTab.ts](usersSettingsTab.ts) — Admin-only settings sub-tab for managing SQLite users, roles, inline password resets, and per-user `viewer` Telegram Chat ID whitelist.

## Work Guidance

- Extract shared DOM/SVG helpers instead of duplicating element creation across views.
- Keep cognitive complexity bounded by splitting card, edge, and toolbar rendering helpers.

## Verification

- `npm run build:ui` — Build standalone UI bundle.
- `npm run build:plugin` — Build embeddable plugin JS, CSS, and type declarations.

## Child DOX Index

- [styles/AGENTS.md](styles/AGENTS.md) — Scoped SCSS design tokens and topology styles.
