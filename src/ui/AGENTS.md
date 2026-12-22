# Purpose

Standalone topology web UI and embeddable plugin frontend built with TypeScript and scoped SCSS.

## Ownership

Frontend maintainers managing SVG topology rendering, layout, gauges, detail inspection, and history views.

## Local Contracts

- Build both standalone UI (`dist/ui/`) and embeddable plugin (`dist/plugin/`) bundles cleanly.
- Use `globalThis` instead of environment-specific globals and avoid silent ID/name fallbacks.
- Keep styling scoped under `src/ui/styles/` using design tokens.
- Defer `svg.setPointerCapture(pointerId)` until pointer movement exceeds the drag threshold (`>= 5px`) inside `pointermove`, and handle node selection on `click` so Chromium does not hijack node click events when opening the detail panel.
- Keep `LEGEND_ITEMS` labels verbatim in sync with `app/static/topology.html`, and guard `data-refresh-seconds` parsing against empty or whitespace-only strings before calling `Number(...)`.

## Key Files

- [alertsPanel.ts](alertsPanel.ts) — Collapsible right-hand active alerts sidebar with persisted severity and category filters.
- [detailFields.ts](detailFields.ts) — Pure node detail field builders for tooltips and the detail drawer.
- [detailPanel.ts](detailPanel.ts) — Interactive node detail drawer rendering metadata and alerts.
- [detailTables.ts](detailTables.ts) — Detail panel table section builders for drives, cameras, ports, interfaces, and storage.
- [deviceIcons.ts](deviceIcons.ts) — Font Awesome Free Solid v6 inline SVG catalog, XSS-safe DOM builder, WCAG contrast helper, and `resolveDeviceKind()` heuristics.
- [gauges.ts](gauges.ts) — Signal bar, utilization, and temperature gauge SVG builders.
- [historyView.ts](historyView.ts) — Historical metrics chart and table view renderer.
- [index.ts](index.ts) — Standalone browser entrypoint wiring API polling and UI controls.
- [layout.ts](layout.ts) — Deterministic hierarchical topology node layout calculator.
- [layoutAnchors.ts](layoutAnchors.ts) — WAN uplink and external/public host anchor placement helpers.
- [metricThresholds.ts](metricThresholds.ts) — Shared metric thresholds, severity colors, and fan evaluation helpers.
- [nodeAlerts.ts](nodeAlerts.ts) — Threshold-based alert evaluation for topology nodes.
- [nodeGeometry.ts](nodeGeometry.ts) — Node bounding box sizing and semantic border color helpers.
- [nodeTitle.ts](nodeTitle.ts) — Node title resolution and line-wrapping helpers for SVG topology cards.
- [plugin.ts](plugin.ts) — Embeddable plugin entrypoint exported via `snmp-bridge/plugin`.
- [renderer.ts](renderer.ts) — Topology SVG canvas coordinator, status bar, and tooltip rendering.
- [rendererCards.ts](rendererCards.ts) — SVG node card, gauge bar, alert badge, and host-expand pill rendering helpers.
- [rendererLinks.ts](rendererLinks.ts) — SVG link path routing and link label rendering helpers.
- [rendererPills.ts](rendererPills.ts) — SVG pill and signal-bar badge helpers for topology links.
- [scss.d.ts](scss.d.ts) — Ambient module declaration for SCSS side-effect imports.
- [svgDom.ts](svgDom.ts) — Shared SVG and HTML DOM element creation helpers.

## Work Guidance

- Extract shared DOM/SVG helpers instead of duplicating element creation across views.
- Keep cognitive complexity bounded by splitting card, edge, and toolbar rendering helpers.

## Verification

- `npm run build:ui` — Build standalone UI bundle.
- `npm run build:plugin` — Build embeddable plugin JS, CSS, and type declarations.

## Child DOX Index

- [styles/AGENTS.md](styles/AGENTS.md) — Scoped SCSS design tokens and topology styles.
