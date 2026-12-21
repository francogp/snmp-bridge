# Purpose

Scoped SCSS stylesheets and design tokens for the topology UI and embeddable plugin.

## Ownership

Frontend maintainers managing theme variables, spacing scale, typography, and responsive layout styles.

## Local Contracts

- Comply with Stylelint strict value and selector deduplication rules.
- Reference design tokens (SCSS variables or CSS custom properties) instead of raw colors or arbitrary spacing values.

## Key Files

- [topology.scss](topology.scss) — Primary stylesheet for topology canvas, detail panel, history view, and tables.

## Work Guidance

- Keep nesting shallow and merge duplicate selectors cleanly.
- Use standard spacing scale tokens and semantic color tokens for dark theme surfaces.

## Verification

- `npm run auditor:stylelint` — Validate Stylelint rules on SCSS sources.
- `npm run auditor:scss-architecture` — Validate spacing scale and theme token usage.

## Child DOX Index

This is a leaf directory containing scoped SCSS files directly; no nested child `AGENTS.md` files exist.
