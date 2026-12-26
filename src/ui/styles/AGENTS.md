# Purpose

Scoped SCSS stylesheets and design tokens for the topology UI and embeddable plugin.

## Ownership

Frontend maintainers managing theme variables, spacing scale, typography, and responsive layout styles.

## Local Contracts

- Comply with Stylelint strict value and selector deduplication rules.
- Reference design tokens (SCSS variables or CSS custom properties) instead of raw colors or arbitrary spacing values.

## Key Files

- [_animations.scss](_animations.scss) — Shared canvas and alert halo animations (`sb-alert-halo-pulse` via `--sb-halo-duration`, selection aura, intruder hazard scroll, and reduced-motion rules).
- [_login.scss](_login.scss) — Option B split-screen NOC login view styles (responsive `< 768px` and embed single-column collapse).
- [topology.scss](topology.scss) — Primary stylesheet for topology canvas, detail panel (including printer consumable progress bars `.sb-prn-bar-*`), history view, and tables (`@use 'animations'`, `@use 'login'`).

## Work Guidance

- Keep nesting shallow and merge duplicate selectors cleanly.
- Use standard spacing scale tokens and semantic color tokens for dark theme surfaces.

## Verification

- `npm run auditor:stylelint` — Validate Stylelint rules on SCSS sources.
- `npm run auditor:scss-architecture` — Validate spacing scale and theme token usage.

## Child DOX Index

This is a leaf directory containing scoped SCSS files directly; no nested child `AGENTS.md` files exist.
