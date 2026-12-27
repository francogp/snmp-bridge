/**
 * Shared JSON request/CSRF gate, timestamp, and optional Telegram chat ID parsing helpers for HTTP route modules.
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import { normalizeTelegramChatId, TELEGRAM_CHAT_ID_RE } from '../shared/telegram.ts';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const MS_PER_SECOND = 1000;

export interface JsonRouteContext {
  readonly sendJson: (
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: OutgoingHttpHeaders
  ) => void;
  readonly readRawJsonBody: (
    req: IncomingMessage,
    maxBytes?: number
  ) => Promise<{ status: number; body: unknown }>;
  readonly passesJsonCsrfGates: (req: IncomingMessage, res: ServerResponse) => boolean;
}

export type ParseOptionalStringResult =
  | { readonly status: 'ok'; readonly value: string | null }
  | { readonly status: 'error'; readonly error: string };

export function nowUnixSec(): number {
  return Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
}

export function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

export async function readCsrfJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: JsonRouteContext,
  method: string,
  expectedMethod: 'POST' | 'PUT' | 'DELETE',
  maxBytes?: number
): Promise<Record<string, unknown> | null> {
  if (method !== expectedMethod) {
    ctx.sendJson(res, HTTP_METHOD_NOT_ALLOWED, { detail: 'Method not allowed' });
    return null;
  }
  if (!ctx.passesJsonCsrfGates(req, res)) return null;
  const rawRes = await ctx.readRawJsonBody(req, maxBytes);
  if (rawRes.status !== HTTP_OK) {
    const detail =
      rawRes.status === HTTP_PAYLOAD_TOO_LARGE ? 'Request body too large' : 'Invalid JSON body';
    ctx.sendJson(res, rawRes.status, { detail });
    return null;
  }
  if (!isPlainObject(rawRes.body)) {
    ctx.sendJson(res, HTTP_BAD_REQUEST, { detail: 'Body must be a JSON object' });
    return null;
  }
  return rawRes.body;
}

export function parseOptionalChatId(raw: unknown): ParseOptionalStringResult {
  if (raw === null || raw === undefined) return { status: 'ok', value: null };
  if (typeof raw !== 'string') {
    return { status: 'error', error: 'chat_id must be a string or null' };
  }
  const normalized = normalizeTelegramChatId(raw);
  if (normalized === '') return { status: 'ok', value: null };
  if (!TELEGRAM_CHAT_ID_RE.test(normalized)) {
    return { status: 'error', error: 'chat_id format is invalid' };
  }
  return { status: 'ok', value: normalized };
}
