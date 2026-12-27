/**
 * Shared error log DTOs, validators, secret redaction (always applied before truncation),
 * and Markdown formatter used by both the server error store and the UI Errors tab.
 */

export type ErrorLogSource = 'server' | 'client';
export type ErrorLogLevel = 'error' | 'warn';

export interface ErrorLogEntry {
  readonly id: number;
  readonly ts: number;
  readonly source: ErrorLogSource;
  readonly level: ErrorLogLevel;
  readonly scope: string;
  readonly message: string;
  readonly stack: string | null;
  readonly context: string | null;
}

export interface ErrorLogListPayload {
  readonly errors: readonly ErrorLogEntry[];
  readonly total: number;
  readonly counts: {
    readonly server: number;
    readonly client: number;
  };
}

export interface ClientErrorInput {
  readonly level: ErrorLogLevel;
  readonly scope: string;
  readonly message: string;
  readonly stack: string | null;
  readonly context: string | null;
}

export const ERROR_LOG_MAX_SERVER = 700;
export const ERROR_LOG_MAX_CLIENT = 300;
export const ERROR_LOG_LIMIT = ERROR_LOG_MAX_SERVER + ERROR_LOG_MAX_CLIENT;
export const ERROR_LOG_DEFAULT_LIMIT = 200;
export const ERROR_LOG_MAX_BODY_BYTES = 16_384;

const PRE_REDACT_CAP = 32_768;
const MAX_SCOPE_LEN = 64;
const MAX_MESSAGE_LEN = 1_000;
const MAX_STACK_LEN = 8_000;
const MAX_CONTEXT_LEN = 4_000;
const CONTEXT_PREVIEW_LEN = 3_500;
const REDACTED = '[REDACTED]';

const TELEGRAM_BOT_URL_RE = /(https:\/\/api\.telegram\.org\/bot)[^/\s]+/gi;
const SNMP_FLAG_SECRET_RE = /(\s-[AX]\s+)(?:"[^"]*"|'[^']*'|\S+)/g;
const SESSION_COOKIE_RE = /(sb_session=)[^;\s"']+/gi;
const KV_SECRET_RE =
  /((?:password|passwd|pass|auth_?pass|priv_?pass|auth_?key|priv_?key|token|secret|api_?key|authorization|cookie|x-api-key)["']?\s*[:=]\s*["']?)([^\s"',;}]+)/gi;

export function isErrorLogSource(value: unknown): value is ErrorLogSource {
  return value === 'server' || value === 'client';
}

export function isErrorLogLevel(value: unknown): value is ErrorLogLevel {
  return value === 'error' || value === 'warn';
}

export function redactErrorSecrets(raw: string): string {
  const bounded = raw.length > PRE_REDACT_CAP ? raw.slice(0, PRE_REDACT_CAP) : raw;
  return bounded
    .replaceAll(TELEGRAM_BOT_URL_RE, `$1${REDACTED}`)
    .replaceAll(SNMP_FLAG_SECRET_RE, `$1${REDACTED}`)
    .replaceAll(SESSION_COOKIE_RE, `$1${REDACTED}`)
    .replaceAll(KV_SECRET_RE, `$1${REDACTED}`);
}

function sanitizeErrorField(raw: string, maxLen: number): string {
  const redacted = redactErrorSecrets(raw);
  return redacted.length > maxLen ? redacted.slice(0, maxLen) : redacted;
}

export function sanitizeErrorContext(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const redacted = redactErrorSecrets(raw);
  if (redacted.length <= MAX_CONTEXT_LEN) return redacted;
  return JSON.stringify({
    truncated: true,
    preview: redacted.slice(0, CONTEXT_PREVIEW_LEN)
  });
}

export function normalizeErrorScope(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'unknown';
  return sanitizeErrorField(trimmed, MAX_SCOPE_LEN);
}

export function normalizeErrorMessage(raw: unknown): string {
  if (typeof raw === 'string') return sanitizeErrorField(raw.trim(), MAX_MESSAGE_LEN);
  if (raw instanceof Error) {
    return sanitizeErrorField(raw.message || raw.name || 'Error', MAX_MESSAGE_LEN);
  }
  return sanitizeErrorField(String(raw), MAX_MESSAGE_LEN);
}

export function normalizeErrorStack(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return sanitizeErrorField(trimmed, MAX_STACK_LEN);
}

export function parseClientErrorInput(raw: unknown): ClientErrorInput | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.level !== undefined && !isErrorLogLevel(rec.level)) return null;
  const level: ErrorLogLevel = rec.level ?? 'error';
  if (typeof rec.message !== 'string' || rec.message.trim().length === 0) return null;
  const scope = normalizeErrorScope(rec.scope ?? 'client');
  const message = normalizeErrorMessage(rec.message);
  const stack = normalizeErrorStack(rec.stack);
  let context: string | null = null;
  if (typeof rec.context === 'string' && rec.context.trim().length > 0) {
    context = sanitizeErrorContext(rec.context.trim());
  } else if (typeof rec.context === 'object' && rec.context !== null) {
    try {
      context = sanitizeErrorContext(JSON.stringify(rec.context));
    } catch {
      context = null;
    }
  }
  return { level, scope, message, stack, context };
}

export function formatErrorTimestamp(tsMs: number): string {
  if (!Number.isFinite(tsMs)) return String(tsMs);
  const zdt = Temporal.Instant.fromEpochMilliseconds(Math.trunc(tsMs)).toZonedDateTimeISO(
    Temporal.Now.timeZoneId()
  );
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(zdt.year)}-${pad(zdt.month)}-${pad(zdt.day)} ${pad(zdt.hour)}:${pad(zdt.minute)}:${pad(zdt.second)}`;
}

export function formatErrorLogMarkdown(entry: ErrorLogEntry): string {
  const lines = [
    `### [${entry.level.toUpperCase()}] ${entry.scope} (${entry.source})`,
    `- **Fecha:** ${formatErrorTimestamp(entry.ts)}`,
    `- **ID:** #${String(entry.id)}`,
    `- **Mensaje:** ${entry.message}`
  ];
  if (entry.context) {
    lines.push(`- **Contexto:** \`${entry.context}\``);
  }
  if (entry.stack) {
    lines.push('', '```text', entry.stack, '```');
  }
  return lines.join('\n');
}
