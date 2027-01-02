# Purpose

Playwright end-to-end tests verifying the TypeScript/Node.js 26 server and UI (`dist/server/` + `dist/ui/`).

## Ownership

QA and repository maintainers verifying visual, behavioral, and HTTP API parity prior to production cutover.

## Local Contracts

- Run tests strictly with Chromium via `npm run test:e2e`.
- Keep tests deterministic using in-process fixture HTTP servers unless `PARITY_TS_URL` is explicitly provided.
- Never touch production `:8010` or mutate live device state during automated tests.
- Use ID- or attribute-based locators (`#id`, `[id="..."]`, `[data-testid="..."]`, `[aria-controls="..."]`) rather than text-based `getByRole(..., { name })` locators (`playwright-id-locators-only`).

## Key Files

- [auth-and-history.spec.ts](auth-and-history.spec.ts) — Playwright E2E suite verifying Option B login flow, read-only viewer gating, and `localStorage` persistence of `#sb-hist-range`.
- [fixtureServer.ts](fixtureServer.ts) — Shared in-process HTTP fixture server serving built UI assets, mock auth session endpoints, and mock topology JSON for E2E specs.
- [fixtureTelegram.ts](fixtureTelegram.ts) — Mock `/topology/me/telegram*` HTTP handler plugged into `fixtureServer.ts` for Telegram E2E verification.
- [telegram.spec.ts](telegram.spec.ts) — Playwright E2E suite verifying the collapsible node Telegram editor, Settings → `Telegram` sub-tab, bulk filtering/apply, and viewer access.
- [identity-and-conflicts.spec.ts](identity-and-conflicts.spec.ts) — Playwright E2E suite verifying multi-IP grouped cards, IP conflict critical alert ordering after intruders, and secondary MAC link/unlink controls.
- [intruder.spec.ts](intruder.spec.ts) — Playwright E2E suite verifying trust pill Option C, Animation 1C intruder halo, intruder filter chip, disabled ignored radio when unsaved, and router un-save confirmation dialog.
- [mobile.spec.ts](mobile.spec.ts) — Playwright mobile/tablet E2E suite verifying collapsible legend, touch pan, pinch-to-zoom, and tap-to-open detail drawer.
- [parity.spec.ts](parity.spec.ts) — Playwright E2E suite verifying UI controls, SVG graph, detail panels, history charts, prefs persistence, refresh endpoint, and HTTP API contracts.
- [search.spec.ts](search.spec.ts) — Playwright E2E suite verifying search bar placement, match highlighting, prev/next navigation preserving zoom, and auto-expanding collapsed ARP sections.
- [settings.spec.ts](settings.spec.ts) — Playwright E2E suite verifying the gear-tab settings panel, per-`DeviceKind` temperature override persistence across reload, and `Protocolos y credenciales` detail panel section.
- [wol-and-anchoring.spec.ts](wol-and-anchoring.spec.ts) — Playwright E2E suite verifying Option F welded bottom tabs and native `<dialog>` Wake-on-LAN confirmation flow.

## Work Guidance

- Add assertions whenever a new topology node type, badge, or HTTP route is introduced.
- Keep fixture payloads representative of real homelab devices (router, WAN, switch, hub, NVR, camera, AP, Wi-Fi client).

## Verification

- `npm run test:e2e` — Execute Playwright E2E parity suite in Chromium.

## Child DOX Index

This is a leaf directory containing Playwright E2E specs directly; no nested child `AGENTS.md` files exist.
