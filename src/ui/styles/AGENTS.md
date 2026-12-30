# Purpose

Scoped SCSS stylesheets and design tokens for the topology UI and embeddable plugin.

## Ownership

Frontend maintainers managing theme variables, spacing scale, typography, and responsive layout styles.

## Local Contracts

- Comply with Stylelint strict value and selector deduplication rules.
- Reference design tokens (SCSS variables or CSS custom properties) instead of raw colors or arbitrary spacing values.
- Use [_controls.scss](_controls.scss) (`.sb-input`, `.sb-select`, `.sb-btn*`, checkboxes/radios, and `@mixin control-surface`) as the single source of truth for all form and button controls instead of redefining ad-hoc input styles.

## Key Files

- [_activityTimeline.scss](_activityTimeline.scss) — Scoped styles for the Option C online/offline activity timeline inside the detail panel.
- [_animations.scss](_animations.scss) — Shared canvas and alert halo animations (`sb-alert-halo-pulse` via `--sb-halo-duration`, selection aura, intruder hazard scroll, `.sb-svg.sb-motion-reduced` flood cap, and reduced-motion rules with `will-change: auto`).
- [_controls.scss](_controls.scss) — Canonical Single Source of Truth for form controls (`.sb-input`, `.sb-select`, `.sb-btn*`, checkboxes/radios, and `@mixin control-surface`).
- [_errors.scss](_errors.scss) — Scoped styles for the admin-only `Opciones → Errores` debug log tab.
- [_loading.scss](_loading.scss) — Unified Hybrid Mode C loading styles (skeleton shimmer, native indeterminate `<progress>`, `forced-colors`, reduced motion, and retry card).
- [_locations.scss](_locations.scss) — Scoped styles for the admin-only `Opciones → Ubicaciones` Master-Detail tree editor and detail-panel location slot.
- [_login.scss](_login.scss) — Option B split-screen NOC login view styles (responsive `< 768px` and embed single-column collapse).
- [_telegram.scss](_telegram.scss) — Scoped styles for per-user Telegram opt-in alerts (detail drawer section, settings sub-tabs, and bulk device table).
- [_toast.scss](_toast.scss) — Scoped styles for the global accessible bottom-left toast stack with upward stacking (`column-reverse`) and `@starting-style` transitions.
- [_tooltips.scss](_tooltips.scss) — Scoped styles for generic accessible `popover="hint"` tooltips/toggletips with CSS Anchor Positioning and `@container anchored()` fallback.
- [_users.scss](_users.scss) — Scoped styles for the admin-only `Usuarios` tab (create form, protected root row, inline password reset, and 2-step delete confirmation).
- [topology.scss](topology.scss) — Primary stylesheet for topology canvas, detail panel (including printer consumable progress bars `.sb-prn-bar-*`), history view, and tables (`@use 'animations'`, `@use 'controls'`, `@use 'errors'`, `@use 'loading'`, `@use 'login'`, `@use 'telegram'`, `@use 'toast'`, `@use 'tooltips'`, `@use 'users'`).

## Work Guidance

- Keep nesting shallow and merge duplicate selectors cleanly.
- Use standard spacing scale tokens and semantic color tokens for dark theme surfaces.

## Verification

- `npm run auditor:stylelint` — Validate Stylelint rules on SCSS sources.
- `npm run auditor:scss-architecture` — Validate spacing scale and theme token usage.

## Child DOX Index

This is a leaf directory containing scoped SCSS files directly; no nested child `AGENTS.md` files exist.
