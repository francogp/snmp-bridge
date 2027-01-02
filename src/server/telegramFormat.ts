/**
 * Telegram HTML message formatting and chunking.
 * Sole file exempted in scripts/auditors/validate_no_emoji.ts so outgoing Telegram
 * chat messages can display readable status emojis.
 */
import type { TelegramGlobalEventKey, TelegramNodeAlertKey } from '../shared/alertRegistry.ts';
import { TELEGRAM_LIMITS, type TelegramNotificationEvent } from '../shared/telegram.ts';

const TELEGRAM_ALERT_EMOJI = {
  disconnect: '🔴',
  temp: '🌡️',
  hdd_temp: '🔥',
  disk: '💾',
  hdd_health: '🩺',
  cpu: '🧠',
  mem: '📈',
  fan: '🌀',
  camera: '📹',
  wifi: '📶',
  printer_supply: '🖨️',
  printer_fault: '⚠️',
  link_quality: '🔌',
  label_drift: '🏷️',
  protocol_missing: '❗'
} as const satisfies Record<TelegramNodeAlertKey, string>;

const TELEGRAM_GLOBAL_EVENT_EMOJI = {
  new_intruder: '🕵️',
  ip_conflict: '⚡',
  topology_move: '🔀',
  security_anomaly: '🛡️'
} as const satisfies Record<TelegramGlobalEventKey, string>;

export function escapeTelegramHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function safeField(raw: string): string {
  const clipped =
    raw.length > TELEGRAM_LIMITS.maxFieldChars
      ? `${raw.slice(0, TELEGRAM_LIMITS.maxFieldChars - 1)}…`
      : raw;
  return escapeTelegramHtml(clipped);
}

function resolveEventEmoji(event: TelegramNotificationEvent): string {
  if (event.kind === 'recovery') return '✅';
  if (event.kind === 'online') return '🟢';
  if (event.iconKey in TELEGRAM_GLOBAL_EVENT_EMOJI) {
    return TELEGRAM_GLOBAL_EVENT_EMOJI[event.iconKey as TelegramGlobalEventKey];
  }
  return TELEGRAM_ALERT_EMOJI[event.iconKey as TelegramNodeAlertKey];
}

const TELEGRAM_BATCH_SEPARATOR = '\n──────────\n';

export function formatTelegramEventHtml(event: TelegramNotificationEvent): string {
  const emoji = resolveEventEmoji(event);
  const titlePrefix =
    event.kind === 'recovery' ? 'Recuperado' : event.kind === 'online' ? 'En línea' : 'Alerta';
  const bodyLines: string[] = [`<b><i>Motivo:</i></b> ${safeField(event.reason)}`];
  if (event.location) {
    bodyLines.push(`<b><i>Ubicación:</i></b> ${safeField(event.location)}`);
  }
  const metaParts: string[] = [];
  if (event.ip) metaParts.push(`<b><i>IP:</i></b> <code>${safeField(event.ip)}</code>`);
  if (event.mac) metaParts.push(`<b><i>MAC:</i></b> <code>${safeField(event.mac)}</code>`);
  if (metaParts.length > 0) bodyLines.push(metaParts.join(' · '));
  return `${emoji} <b>${titlePrefix}</b> · <u>${safeField(event.nodeName)}</u>\n<blockquote>${bodyLines.join('\n')}</blockquote>`;
}

export function formatTelegramBatchHtml(
  events: readonly TelegramNotificationEvent[],
  siteName: string
): string[] {
  if (!events.length) return [];
  const header = `📡 <b><u>${safeField(siteName)}</u></b>\n\n`;
  const chunks: string[] = [];
  let current = header;
  for (const ev of events) {
    const block = formatTelegramEventHtml(ev);
    const sep = current === header ? '' : TELEGRAM_BATCH_SEPARATOR;
    if (current.length + sep.length + block.length > TELEGRAM_LIMITS.maxMessageChars) {
      if (current !== header) {
        chunks.push(current);
        current = header;
      }
      if (header.length + block.length > TELEGRAM_LIMITS.maxMessageChars) {
        chunks.push(block.slice(0, TELEGRAM_LIMITS.maxMessageChars));
        continue;
      }
    }
    const nextSep = current === header ? '' : TELEGRAM_BATCH_SEPARATOR;
    current += nextSep + block;
  }
  if (current !== header) chunks.push(current);
  return chunks;
}

export function formatTelegramTestHtml(siteName: string): string {
  return `✅ <b>Prueba de Telegram</b> · <u>${safeField(siteName)}</u>\n<blockquote>La conexión con <code>snmp-bridge</code> está funcionando correctamente.</blockquote>`;
}
