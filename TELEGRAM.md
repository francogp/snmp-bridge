# Telegram Opt-In Alerts Setup Guide

Step-by-step guide to connect `snmp-bridge` to a Telegram bot, obtain your personal or channel `Chat ID`, configure `.env`, and subscribe devices and alert types per user.

For general installation, polling, and deployment instructions, see [README.md](README.md). For the full architecture, SQLite schema (`SCHEMA_VERSION = 10`), HTTP API contracts, and anti-flapping state machine, see [docs/designs/telegram-opt-in-alerts.md](docs/designs/telegram-opt-in-alerts.md).

---

## Step 1 — Create the Bot with `@BotFather`

1. Open Telegram and search for **`@BotFather`**.
2. Send `/newbot`.
3. Choose a display name (for example, `Homelab Alerts`) and a unique username ending in `bot` (for example, `my_homelab_alerts_bot`).
4. `@BotFather` returns an HTTP API **token** with the format `123456789:ABCdef...`.
5. Keep this token secret — anyone with it can control the bot. It goes into `TELEGRAM_BOT_TOKEN` in `.env` (never commit `.env` to Git).

---

## Step 2 — Obtain the Destination `Chat ID` (and Optional `Thread ID`)

You can deliver alerts to a **private chat**, a **group/supergroup** (with or without Topics), or a **channel**.

### Option A — Private Chat (Personal Alerts)

1. Open your newly created bot in Telegram and press **Start** (`/start`).
   - _Required:_ Telegram blocks bots from sending the first message to a user who has never started the bot.
2. Open **`@userinfobot`** in Telegram and press **Start**.
3. Copy the positive numeric ID returned (for example, `123456789`).
4. Private numeric chat IDs **cannot** use `thread_id`.

### Option B — Channel or Supergroup (Shared Alerts)

1. Create a private or public **Channel** (or **Group**).
2. Add your bot as an **Administrator** with permission to **Post messages**.
3. Send any message in the channel or group (for example, `test`).
4. Retrieve the numeric chat ID (channels and supergroups always start with **`-100...`**, for example `-1001234567890`):
   - **From Telegram Web (fastest):** open the channel in Telegram Web (`https://web.telegram.org/a/#-1001234567890`); the `#-100...` fragment in the URL **is** the exact Bot API `chat_id` (`-1001234567890`).
   - **From mobile:** forward the message to **`@RawDataBot`** and copy `forward_from_chat.id` (or `forward_origin.chat.id`).
   - **From a browser or CLI:** open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` after posting the message and read `"chat":{"id": -100...}`.
   - _Note:_ Private invite links (`https://t.me/+...`) are **not** valid `chat_id` values. Public channels may use `@channel_username` instead of `-100...`.
5. _(Optional — Supergroup Topics only)_ To target a specific topic, copy a message link inside that topic (`https://t.me/c/<internal_id>/<thread_id>/<msg_id>`): the middle positive integer (`<thread_id>`) is your **`Thread ID`**.

---

## Step 3 — Configure `.env` and Restart

Add the following variables to your `.env` (see [.env.example](.env.example)):

```env
# --- Telegram Opt-In Alerts (per-user subscriptions are OFF by default) ---
TELEGRAM_ENABLED=true
TELEGRAM_BOT_TOKEN=123456789:YOUR_BOTFATHER_TOKEN
# Blocks forwarding/saving via Bot API (pair with Channel Type -> Protect Content)
TELEGRAM_PROTECT_CONTENT=true
TELEGRAM_TIMEOUT_SECONDS=10
TELEGRAM_HOLD_DOWN_SECONDS=60
TELEGRAM_COOLDOWN_SECONDS=300
```

### Environment Validation Rules (Fail-Loud)

| Variable                     | Default | Validation / Notes                                                                                            |
| :--------------------------- | :------ | :------------------------------------------------------------------------------------------------------------ |
| `TELEGRAM_ENABLED`           | `false` | Enables outgoing Bot API delivery.                                                                            |
| `TELEGRAM_BOT_TOKEN`         | empty   | Required when `TELEGRAM_ENABLED=true`; must match `^[0-9]{6,15}:[A-Za-z0-9_-]{20,80}$`.                       |
| `TELEGRAM_PROTECT_CONTENT`   | `false` | When `true`, sends `protect_content: true` on all outgoing Bot API messages to prevent forwarding and saving. |
| `TELEGRAM_TIMEOUT_SECONDS`   | `10`    | Bounds: `2`–`60` seconds.                                                                                     |
| `TELEGRAM_HOLD_DOWN_SECONDS` | `60`    | Bounds: `0`–`3600` seconds. Duration a critical alert must persist before sending.                            |
| `TELEGRAM_COOLDOWN_SECONDS`  | `300`   | Bounds: `0`–`86400` seconds. Minimum per-alert re-notification interval.                                      |

Restart the container so the updated `.env` is loaded:

```bash
# Local development (live bind mounts):
npm run dev:docker

# Production (Docker Compose):
docker compose up -d --force-recreate
```

---

## Step 4 — Enable Your Account and Send a Test Message in the UI

1. Open `/topology` and sign in as an authenticated **`Admin`** or **`Viewer`** account (anonymous `AUTH_PUBLIC_VIEWER` sessions receive `HTTP 401`).
2. Open **Settings (gear icon)** → **Telegram**.
3. Check the bot status banner (`Bot activo` when configured properly; any API error is shown inline with tokens redacted).
4. Enable `Activar alertas en mi cuenta de Telegram`.
5. Enter your destination **`Chat ID`** (and optional **`Thread ID`** for supergroup Topics).
6. Adjust optional account preferences:
   - `Cooldown (segundos)`: minimum `0s` for `Admin`, `60s` for `Viewer`.
   - **Per-alert recovery mode** (configured per device): `Apagado` / `Solo alerta` / `Alerta + recuperación` (and `Solo al conectarse` for `Conexión`).
   - **Global events:** `Nuevo intruso detectado` (`new_intruder`) and `Cambio de puerto o AP` (`topology_move`).
7. Click `Enviar prueba` and verify the test message arrives in Telegram.
8. Click `Guardar cuenta`.

---

## Step 5 — Subscribe Devices and Alert Types (Default OFF)

All per-node subscriptions start **OFF** for every account. You can manage them in two places:

1. **Bulk editor (`Settings → Telegram → Alertas masivas por dispositivo`)**:
   - Filter devices by text (name, IP, MAC), device kind, status, or active alerts only.
   - Select one or more rows with the checkboxes.
   - Choose the desired mode per alert using its `<select>` dropdown: `Sin cambio`, `Solo alerta` / `Solo desc.`, `Alerta + rec.` / `Desc. + con.`, `Solo con.` (on `Conexión`), or `Apagar`.
   - Click `Guardar selección` (only alerts applicable to each device kind are applied).
2. **Per-node drawer (click any node on the map)**:
   - Expand the collapsible `Alertas en Telegram` section.
   - Only alert types applicable to that node (derived dynamically from `src/shared/alertRegistry.ts` and `src/shared/nodeAlerts.ts`) are shown.
   - Choose the desired mode per alert (`Apagado`, `Solo alerta`, `Alerta + recuperación`, or `Solo al conectarse` on `Conexión`) and click `Guardar`.

---

## Step 6 — Multi-User Whitelist, Protection & Live Revocation

Access control and personalization work together via **Settings → `Usuarios`** (SQLite `auth_users`, `SCHEMA_VERSION = 10`):

1. **Create a `viewer` user with an authorized Chat ID:** sign in as an `admin`, ask the person to message **`@userinfobot`** to obtain their numeric ID, then add them under **Settings → `Usuarios`**. Each `chat_id` is globally unique across all users (case-insensitive for `@channel` handles).
2. **`viewer` personalization without destination spoofing:** when the `viewer` signs in, **Settings → `Telegram`** displays their assigned `Chat ID` read-only. They can freely customize their own alert toggles, per-node subscriptions, bulk rules, cooldown (`>= 60s`), and send a test message (`{}`). Sending destination fields from a `viewer` session returns `HTTP 403`.
3. **Admin destinations:** root super-admin (`.env`) and SQLite `admin` accounts configure their own `Chat ID` directly under **Settings → `Telegram`**.
4. **Content protection:** keep `TELEGRAM_PROTECT_CONTENT=true` in `.env` so outgoing DMs and channel messages block forwarding and saving. In **`@BotFather`** (`/setjoingroups` → **Disable**), prevent anyone from adding the bot to unauthorized groups.
5. **Instant revocation (no Docker restart required):**
   - **Deactivate (`Desactivar`):** sets `active = 0`, immediately revokes web sessions (`HTTP 401`), cancels queued/in-flight Telegram deliveries, and preserves preferences for later reactivation.
   - **Delete (`Eliminar`):** cascades removal of the account, sessions, Telegram settings, subscriptions, and delivery state.

---

## Step 7 — Runtime Behavior & Troubleshooting

### How Delivery Works

- **Silent startup baseline:** the first complete poll after startup records active faults silently without flooding Telegram. Only **new** transitions after baseline trigger notifications.
- **Hold-down & 15s batching:** critical conditions and disconnects must persist for `TELEGRAM_HOLD_DOWN_SECONDS` before firing; alerts targeting the same destination are grouped into a single HTML message every `15s`.
- **Transitive anti-cascade:** when a non-WAN parent router or switch goes offline, downstream disconnect alerts are suppressed automatically.
- **Collector-health metric freezing:** stale or failing collectors (Wi-Fi, NVR, printer, or managed SNMP host) freeze metric alerts instead of emitting false recoveries.

### Common Errors

| Error / Symptom                           | Cause & Fix                                                                                 |
| :---------------------------------------- | :------------------------------------------------------------------------------------------ |
| `401 Unauthorized` / invalid token        | Double-check `TELEGRAM_BOT_TOKEN` in `.env` and restart the container.                      |
| `403 Forbidden` (private chat)            | You did not press **Start** (`/start`) on the bot yet, or blocked it.                       |
| `403 Forbidden` (channel / group)         | Add the bot as an **Administrator** with **Post messages** permission.                      |
| `400 Bad Request` (`thread_id`)           | Remove `thread_id` for private chats (`> 0` numeric IDs) or verify the supergroup Topic ID. |
| Private invite link rejected              | Replace `https://t.me/+...` with the numeric `-100...` chat ID from Step 2 Option B.        |
| Empty `getUpdates` response               | Post a new message in the channel/group after promoting the bot to admin and check again.   |
| No alerts received right after restarting | Expected: startup baseline is silent and alerts require hold-down (`60s` default).          |

---

## Related Documentation

- [README.md](README.md) — Main project overview, Quick Start, API endpoints, and Docker deployment.
- [.env.example](.env.example) — Complete environment variable reference.
- [docs/designs/telegram-opt-in-alerts.md](docs/designs/telegram-opt-in-alerts.md) — Technical design, database schema, and state machine specification.
