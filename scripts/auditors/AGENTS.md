# Purpose

Host project custom auditor extensions registered in `.auditor/audit.config.ts`.

## Ownership

| Agent       | Role              | Description                            |
| ----------- | ----------------- | -------------------------------------- |
| `developer` | General Developer | Maintenance of custom auditor plugins. |

## Local Contracts

- All plugins extend `FileScanAuditor` (or `BaseAuditor`) from `@francogp/auditor` and strictly adhere to its capability and metadata contract.
- Every sub-auditor must have a matching unit test under `tests/<id>.test.ts`.
- Keep all prose and DOX indices in English (`documentation.language: 'en'`).

## Key Files

- [validate_no_emoji.ts](validate_no_emoji.ts) — Bans raw emojis and Unicode UI pictographs in `src/{ui,server,shared}` so all icons use inline Font Awesome Free SVGs (single-file exemption for `src/server/telegramFormat.ts` outbound Telegram messages).

## Work Guidance

- Ignore comment-only lines when scanning source files so JSDoc or inline notes do not trigger false positives.
- Do not modify `.auditor/audit.config.ts` without prior human approval.

## Verification

- `npm run auditor:full` — Execute all built-in and custom auditor suites.
- `npm run test:coverage` — Run unit tests including `tests/validate_no_emoji.test.ts`.

## Child DOX Index

This is a leaf directory containing custom auditor extensions directly; no nested child `AGENTS.md` files exist.
