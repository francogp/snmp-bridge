/**
 * Outgoing Telegram Bot API client with secret redaction, 15s batching per destination,
 * per-user/global queue isolation with admin priority, rate limiting, circuit breakers,
 * and bounded graceful shutdown.
 */
import { isTelegramNodeAlertKey, type TelegramNodeAlertKey } from '../shared/alertRegistry.ts';
import {
  isPositivePrivateChatId,
  TELEGRAM_LIMITS,
  type TelegramNotificationEvent,
  type TelegramNotificationKind
} from '../shared/telegram.ts';
import { httpGetText, httpPostJson, type HttpClientOptions } from './httpClient.ts';
import { extractAlertBaseType } from './telegramDb.ts';
import { formatTelegramBatchHtml, formatTelegramTestHtml } from './telegramFormat.ts';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_BAD_GATEWAY = 502;
const HTTP_SERVICE_UNAVAILABLE = 503;
const MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_RETRY_AFTER_MS = 2_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
const MS_PER_SECOND = 1_000;
const MAX_ERR_PREVIEW_CHARS = 200;
const GET_ME_MAX_BYTES = 16_384;
const SEND_MSG_MAX_BYTES = 65_536;
const MIN_GLOBAL_WAIT_MS = 20;
const MIN_GROUP_WAIT_MS = 50;
const DEFAULT_BATCH_WINDOW_MS = 15_000;
const GET_ME_OK_TTL_MS = 600_000;
const GET_ME_ERR_TTL_MS = 60_000;
const DEST_BREAKER_MS = 600_000;
const GLOBAL_BREAKER_MS = 300_000;
const STOP_FLUSH_TIMEOUT_MS = 2_000;
const MAX_RETRIES = 3;
const GLOBAL_RATE_PER_SEC = 25;
const PRIVATE_RATE_MIN_MS = 1_000;
const GROUP_RATE_WINDOW_MS = 60_000;
const GROUP_RATE_MAX = 20;

export interface TelegramHttpResult {
  readonly status: number;
  readonly text: string;
}

export interface TelegramClientOptions {
  readonly enabled: boolean;
  readonly botToken: string | null;
  readonly siteName: string;
  readonly timeoutMs: number;
  readonly protectContent?: boolean;
  readonly batchWindowMs?: number;
  readonly maxQueueGlobal?: number;
  readonly maxQueuePerUser?: number;
  readonly httpPost?: (
    url: string,
    body: unknown,
    options: HttpClientOptions
  ) => Promise<TelegramHttpResult>;
  readonly httpGet?: (url: string, options: HttpClientOptions) => Promise<TelegramHttpResult>;
  readonly onDeliveryConfirmed?: (
    items: readonly TelegramNotificationEvent[],
    sentTs: number
  ) => void;
  readonly onDeliveryDropped?: (items: readonly TelegramNotificationEvent[]) => void;
  readonly isDeliveryAllowed?: (usernameLower: string, chatId: string) => boolean;
}

interface PendingBatch {
  readonly key: string;
  readonly usernameLower: string;
  readonly chatId: string;
  readonly threadId: number | null;
  readonly items: TelegramNotificationEvent[];
  timer: ReturnType<typeof setTimeout> | null;
}

export function redactTelegramSecrets(text: string, token: string | null): string {
  let out = text.replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
  if (token) {
    out = out.replaceAll(token, '[REDACTED]');
  }
  return out;
}

function nowMs(): number {
  return Temporal.Now.instant().epochMilliseconds;
}

function destKey(chatId: string, threadId: number | null): string {
  return `${chatId}#${threadId === null ? '' : String(threadId)}`;
}

function batchKey(usernameLower: string, chatId: string, threadId: number | null): string {
  return `${usernameLower}|${destKey(chatId, threadId)}`;
}

const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';

function parseRetryAfterMs(text: string): number {
  try {
    const parsed = JSON.parse(text) as { parameters?: { retry_after?: unknown } };
    const sec = Number(parsed?.parameters?.retry_after);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, (sec + 1) * MS_PER_SECOND);
    }
  } catch {
    // ignore malformed error body
  }
  return DEFAULT_RETRY_AFTER_MS;
}

function describeTelegramFailure(status: number, rawText: string, token: string | null): string {
  const safe = redactTelegramSecrets(rawText, token).slice(0, MAX_ERR_PREVIEW_CHARS);
  if (status === HTTP_UNAUTHORIZED) return 'Token de bot de Telegram inválido o revocado (401).';
  if (status === HTTP_FORBIDDEN) {
    return 'El bot no tiene permiso para escribir en ese chat o fue bloqueado (403).';
  }
  if (status === HTTP_BAD_REQUEST) {
    if (safe.toLowerCase().includes('chat not found')) {
      return 'Chat no encontrado (400). Verificá el chat_id y que hayas iniciado conversación con el bot.';
    }
    return 'Solicitud rechazada por Telegram (400). Verificá chat_id y thread_id.';
  }
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return 'Límite de frecuencia de Telegram alcanzado (429). Reintentá en unos segundos.';
  }
  return `Error de Telegram (HTTP ${String(status)}).`;
}

export class TelegramClient {
  public enabled: boolean;
  private botToken: string | null;
  private siteName: string;
  private timeoutMs: number;
  private protectContent: boolean;
  private readonly batchWindowMs: number;
  private readonly maxQueueGlobal: number;
  private readonly maxQueuePerUser: number;
  private readonly httpPost: (
    url: string,
    body: unknown,
    options: HttpClientOptions
  ) => Promise<TelegramHttpResult>;
  private readonly httpGet: (
    url: string,
    options: HttpClientOptions
  ) => Promise<TelegramHttpResult>;
  private onDeliveryConfirmed?: (
    items: readonly TelegramNotificationEvent[],
    sentTs: number
  ) => void;
  private onDeliveryDropped?: (items: readonly TelegramNotificationEvent[]) => void;
  private isDeliveryAllowed?: (usernameLower: string, chatId: string) => boolean;

  private readonly batches = new Map<string, PendingBatch>();
  private readonly destBreakers = new Map<string, number>();
  private readonly lastErrorByUser = new Map<string, string>();
  private readonly groupSendTimes = new Map<string, number[]>();
  private readonly privateLastSend = new Map<string, number>();
  private globalSendTimes: number[] = [];
  private globalBreakerUntil = 0;
  private globalLastError: string | null = null;
  private getMeCache: { username: string | null; expiresAt: number } | null = null;
  private getMeInFlight: Promise<string | null> | null = null;
  private readonly abortController = new AbortController();
  private inFlightFlush: Promise<void> = Promise.resolve();
  private stopped = false;

  public constructor(opts: TelegramClientOptions) {
    this.enabled = opts.enabled;
    this.botToken = opts.botToken;
    this.siteName = opts.siteName;
    this.timeoutMs = opts.timeoutMs;
    this.protectContent = opts.protectContent ?? false;
    this.batchWindowMs = opts.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
    this.maxQueueGlobal = opts.maxQueueGlobal ?? TELEGRAM_LIMITS.maxQueueGlobal;
    this.maxQueuePerUser = opts.maxQueuePerUser ?? TELEGRAM_LIMITS.maxQueuePerUser;
    this.httpPost = opts.httpPost ?? ((url, body, o) => httpPostJson(url, body, o));
    this.httpGet = opts.httpGet ?? ((url, o) => httpGetText(url, o));
    this.onDeliveryConfirmed = opts.onDeliveryConfirmed;
    this.onDeliveryDropped = opts.onDeliveryDropped;
    this.isDeliveryAllowed = opts.isDeliveryAllowed;
  }

  public setDeliveryAllowedChecker(fn: (usernameLower: string, chatId: string) => boolean): void {
    this.isDeliveryAllowed = fn;
  }

  public setCallbacks(
    onConfirmed: (items: readonly TelegramNotificationEvent[], sentTs: number) => void,
    onDropped: (items: readonly TelegramNotificationEvent[]) => void
  ): void {
    this.onDeliveryConfirmed = onConfirmed;
    this.onDeliveryDropped = onDropped;
  }

  public reconfigure(opts: {
    readonly enabled: boolean;
    readonly botToken: string | null;
    readonly protectContent: boolean;
    readonly timeoutSec: number;
  }): void {
    this.enabled = opts.enabled;
    this.botToken = opts.botToken;
    this.protectContent = opts.protectContent;
    this.timeoutMs = Math.max(1000, opts.timeoutSec * MS_PER_SECOND);
    this.getMeCache = null;
    this.globalBreakerUntil = 0;
  }

  public setSiteName(siteName: string): void {
    this.siteName = siteName;
  }

  public isConfigured(): boolean {
    return this.enabled && Boolean(this.botToken);
  }

  public getLastError(usernameLower?: string): string | null {
    if (usernameLower) {
      return this.lastErrorByUser.get(usernameLower) ?? this.globalLastError;
    }
    return this.globalLastError;
  }

  public clearDestinationBreaker(chatId: string, threadId: number | null): void {
    this.destBreakers.delete(destKey(chatId, threadId));
  }

  public async getBotUsername(): Promise<string | null> {
    if (!this.isConfigured() || !this.botToken) return null;
    const now = nowMs();
    if (this.getMeCache && now < this.getMeCache.expiresAt) {
      return this.getMeCache.username;
    }
    if (this.getMeInFlight) return this.getMeInFlight;
    const url = `${TELEGRAM_API_ORIGIN}/bot${this.botToken}/getMe`;
    const run = (async (): Promise<string | null> => {
      try {
        const res = await this.httpGet(url, {
          verifyTls: true,
          timeoutMs: this.timeoutMs,
          maxBytes: GET_ME_MAX_BYTES,
          signal: this.abortController.signal
        });
        if (res.status === HTTP_OK) {
          const parsed = JSON.parse(res.text) as { ok?: boolean; result?: { username?: string } };
          const username =
            parsed?.ok && typeof parsed.result?.username === 'string'
              ? parsed.result.username
              : null;
          this.getMeCache = { username, expiresAt: nowMs() + GET_ME_OK_TTL_MS };
          this.globalLastError = null;
          return username;
        }
        this.globalLastError = describeTelegramFailure(res.status, res.text, this.botToken);
        this.getMeCache = { username: null, expiresAt: nowMs() + GET_ME_ERR_TTL_MS };
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.globalLastError = redactTelegramSecrets(msg, this.botToken);
        this.getMeCache = { username: null, expiresAt: nowMs() + GET_ME_ERR_TTL_MS };
        return null;
      } finally {
        this.getMeInFlight = null;
      }
    })();
    this.getMeInFlight = run;
    return run;
  }

  private async postSendMessage(
    chatId: string,
    threadId: number | null,
    text: string
  ): Promise<TelegramHttpResult> {
    if (!this.botToken) throw new Error('Telegram bot token is not configured');
    const url = `${TELEGRAM_API_ORIGIN}/bot${this.botToken}/sendMessage`;
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    };
    if (threadId !== null) body.message_thread_id = threadId;
    if (this.protectContent) body.protect_content = true;
    return this.httpPost(url, body, {
      verifyTls: true,
      timeoutMs: this.timeoutMs,
      maxBytes: SEND_MSG_MAX_BYTES,
      signal: this.abortController.signal
    });
  }

  public async sendTestMessage(
    chatId: string,
    threadId: number | null
  ): Promise<{ ok: boolean; error?: string; status?: number }> {
    if (!this.isConfigured() || !this.botToken) {
      return {
        ok: false,
        status: HTTP_SERVICE_UNAVAILABLE,
        error: 'Telegram no está habilitado o configurado en .env.'
      };
    }
    try {
      const res = await this.postSendMessage(
        chatId,
        threadId,
        formatTelegramTestHtml(this.siteName)
      );
      if (res.status === HTTP_OK) {
        this.clearDestinationBreaker(chatId, threadId);
        return { ok: true };
      }
      const errMsg = describeTelegramFailure(res.status, res.text, this.botToken);
      if (res.status === HTTP_UNAUTHORIZED) {
        this.globalBreakerUntil = nowMs() + GLOBAL_BREAKER_MS;
        this.globalLastError = errMsg;
      }
      return { ok: false, status: HTTP_BAD_GATEWAY, error: errMsg };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cause =
        err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
      return {
        ok: false,
        status: HTTP_BAD_GATEWAY,
        error: `No se pudo contactar api.telegram.org: ${redactTelegramSecrets(msg + cause, this.botToken)}`
      };
    }
  }

  private countTotalQueued(): number {
    let total = 0;
    for (const b of this.batches.values()) total += b.items.length;
    return total;
  }

  private countUserQueued(usernameLower: string): number {
    let total = 0;
    for (const b of this.batches.values()) {
      if (b.usernameLower === usernameLower) total += b.items.length;
    }
    return total;
  }

  private evictOldestMatching(
    predicate: (b: PendingBatch, item: TelegramNotificationEvent) => boolean
  ): TelegramNotificationEvent | null {
    let oldestBatch: PendingBatch | null = null;
    let oldestIdx = -1;
    let oldestTs = Infinity;
    for (const b of this.batches.values()) {
      for (let i = 0; i < b.items.length; i += 1) {
        const item = b.items[i]!;
        if (!predicate(b, item)) continue;
        if (item.ts < oldestTs || (item.ts === oldestTs && oldestIdx === -1)) {
          oldestTs = item.ts;
          oldestBatch = b;
          oldestIdx = i;
        }
      }
    }
    if (!oldestBatch || oldestIdx < 0) return null;
    const [removed] = oldestBatch.items.splice(oldestIdx, 1);
    if (oldestBatch.items.length === 0) {
      if (oldestBatch.timer) clearTimeout(oldestBatch.timer);
      this.batches.delete(oldestBatch.key);
    }
    return removed ?? null;
  }

  public enqueue(event: TelegramNotificationEvent): void {
    if (this.stopped || !this.isConfigured()) {
      this.onDeliveryDropped?.([event]);
      return;
    }
    const now = nowMs();
    if (now < this.globalBreakerUntil) {
      this.onDeliveryDropped?.([event]);
      return;
    }
    const dKey = destKey(event.chatId, event.threadId);
    const destUntil = this.destBreakers.get(dKey);
    if (destUntil && now < destUntil) {
      this.onDeliveryDropped?.([event]);
      return;
    }

    if (this.countUserQueued(event.usernameLower) >= this.maxQueuePerUser) {
      const evicted = this.evictOldestMatching((b) => b.usernameLower === event.usernameLower);
      if (evicted) this.onDeliveryDropped?.([evicted]);
    }
    if (this.countTotalQueued() >= this.maxQueueGlobal) {
      let evicted: TelegramNotificationEvent | null;
      if (event.role === 'admin') {
        evicted =
          this.evictOldestMatching((_b, it) => it.role === 'viewer') ??
          this.evictOldestMatching(() => true);
      } else {
        evicted = this.evictOldestMatching((_b, it) => it.role === 'viewer');
        if (!evicted) {
          this.onDeliveryDropped?.([event]);
          return;
        }
      }
      if (evicted) this.onDeliveryDropped?.([evicted]);
    }

    const key = batchKey(event.usernameLower, event.chatId, event.threadId);
    let batch = this.batches.get(key);
    if (!batch) {
      batch = {
        key,
        usernameLower: event.usernameLower,
        chatId: event.chatId,
        threadId: event.threadId,
        items: [],
        timer: null
      };
      this.batches.set(key, batch);
    }
    batch.items.push(event);
    if (!batch.timer) {
      const t = setTimeout(() => {
        void this.flushBatch(key);
      }, this.batchWindowMs);
      t.unref();
      batch.timer = t;
    }
  }

  public cancelUnsentAlert(
    usernameLower: string,
    nodeId: string,
    alertKey: string,
    deliverySeq: number
  ): boolean {
    let canceled = false;
    this.removeFromBatches((b, it) => {
      const hit =
        b.usernameLower === usernameLower &&
        it.nodeId === nodeId &&
        it.alertKey === alertKey &&
        it.deliverySeq === deliverySeq;
      if (hit) canceled = true;
      return hit;
    });
    return canceled;
  }

  private removeFromBatches(
    predicate: (b: PendingBatch, it: TelegramNotificationEvent) => boolean
  ): void {
    for (const [key, b] of this.batches) {
      const filtered = b.items.filter((it) => !predicate(b, it));
      b.items.length = 0;
      b.items.push(...filtered);
      if (b.items.length === 0) {
        if (b.timer) clearTimeout(b.timer);
        this.batches.delete(key);
      }
    }
  }

  public cancelUserNodeAlertTypes(
    usernameLower: string,
    nodeId: string,
    alertTypes: ReadonlySet<TelegramNodeAlertKey>,
    kindFilter?: TelegramNotificationKind
  ): void {
    if (!alertTypes.size) return;
    this.removeFromBatches((b, it) => {
      if (b.usernameLower !== usernameLower || it.nodeId !== nodeId) return false;
      if (kindFilter !== undefined && it.kind !== kindFilter) return false;
      const base = extractAlertBaseType(it.alertKey);
      return isTelegramNodeAlertKey(base) && alertTypes.has(base);
    });
  }

  public cancelUserAlertKey(usernameLower: string, alertKey: string): void {
    this.removeFromBatches(
      (b, it) => b.usernameLower === usernameLower && it.alertKey === alertKey
    );
  }

  public cancelNode(nodeId: string): void {
    const camKey = `camera:nvr:${nodeId}`;
    this.removeFromBatches((_b, it) => it.nodeId === nodeId || it.alertKey === camKey);
  }

  public cancelUser(usernameLower: string): number {
    const dropped: TelegramNotificationEvent[] = [];
    for (const [key, b] of this.batches) {
      if (b.usernameLower !== usernameLower) continue;
      if (b.timer) clearTimeout(b.timer);
      dropped.push(...b.items);
      this.batches.delete(key);
    }
    if (dropped.length > 0) {
      this.onDeliveryDropped?.(dropped);
    }
    return dropped.length;
  }

  private async waitRateSlot(chatId: string): Promise<void> {
    const now = nowMs();
    this.globalSendTimes = this.globalSendTimes.filter((t) => now - t < MS_PER_SECOND);
    if (this.globalSendTimes.length >= GLOBAL_RATE_PER_SEC) {
      const waitMs = Math.max(MIN_GLOBAL_WAIT_MS, MS_PER_SECOND - (now - this.globalSendTimes[0]!));
      await new Promise((r) => setTimeout(r, waitMs));
    }
    if (isPositivePrivateChatId(chatId)) {
      const prev = this.privateLastSend.get(chatId) ?? 0;
      const delta = nowMs() - prev;
      if (delta < PRIVATE_RATE_MIN_MS) {
        await new Promise((r) => setTimeout(r, PRIVATE_RATE_MIN_MS - delta));
      }
      this.privateLastSend.set(chatId, nowMs());
    } else {
      const cur = (this.groupSendTimes.get(chatId) ?? []).filter(
        (t) => nowMs() - t < GROUP_RATE_WINDOW_MS
      );
      if (cur.length >= GROUP_RATE_MAX) {
        const waitMs = Math.max(MIN_GROUP_WAIT_MS, GROUP_RATE_WINDOW_MS - (nowMs() - cur[0]!));
        await new Promise((r) => setTimeout(r, waitMs));
      }
      cur.push(nowMs());
      this.groupSendTimes.set(chatId, cur);
    }
    this.globalSendTimes.push(nowMs());
  }

  private async classifySendFailure(
    batch: PendingBatch,
    status: number,
    text: string,
    attempt: number
  ): Promise<'stop' | 'retry'> {
    const errMsg = describeTelegramFailure(status, text, this.botToken);
    if (status === HTTP_BAD_REQUEST || status === HTTP_FORBIDDEN) {
      this.lastErrorByUser.set(batch.usernameLower, errMsg);
      this.destBreakers.set(destKey(batch.chatId, batch.threadId), nowMs() + DEST_BREAKER_MS);
      return 'stop';
    }
    if (status === HTTP_UNAUTHORIZED) {
      this.globalLastError = errMsg;
      this.globalBreakerUntil = nowMs() + GLOBAL_BREAKER_MS;
      return 'stop';
    }
    if (attempt === MAX_RETRIES) {
      this.lastErrorByUser.set(batch.usernameLower, errMsg);
      return 'stop';
    }
    const delayMs =
      status === HTTP_TOO_MANY_REQUESTS
        ? parseRetryAfterMs(text)
        : Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    await new Promise((r) => setTimeout(r, delayMs));
    return 'retry';
  }

  private async sendChunkWithRetry(
    batch: PendingBatch,
    text: string
  ): Promise<{ ok: boolean; aborted?: boolean }> {
    if (!this.botToken) return { ok: false };

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      if (this.abortController.signal.aborted) return { ok: false };
      if (this.isDeliveryAllowed && !this.isDeliveryAllowed(batch.usernameLower, batch.chatId)) {
        return { ok: false, aborted: true };
      }
      await this.waitRateSlot(batch.chatId);
      if (this.isDeliveryAllowed && !this.isDeliveryAllowed(batch.usernameLower, batch.chatId)) {
        return { ok: false, aborted: true };
      }
      try {
        const res = await this.postSendMessage(batch.chatId, batch.threadId, text);
        if (res.status === HTTP_OK) {
          this.lastErrorByUser.delete(batch.usernameLower);
          return { ok: true };
        }
        const action = await this.classifySendFailure(batch, res.status, res.text, attempt);
        if (action === 'stop') return { ok: false };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastErrorByUser.set(batch.usernameLower, redactTelegramSecrets(msg, this.botToken));
        if (attempt === MAX_RETRIES || this.abortController.signal.aborted) {
          return { ok: false };
        }
        await new Promise((r) =>
          setTimeout(r, Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt))
        );
      }
    }
    return { ok: false };
  }

  private async flushBatch(key: string): Promise<void> {
    const batch = this.batches.get(key);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    this.batches.delete(key);
    if (!batch.items.length) return;

    const job = (async (): Promise<void> => {
      const chunks = formatTelegramBatchHtml(batch.items, this.siteName);
      let allOk = true;
      for (const chunk of chunks) {
        const res = await this.sendChunkWithRetry(batch, chunk);
        if (!res.ok) {
          allOk = false;
          break;
        }
      }
      if (allOk) {
        this.onDeliveryConfirmed?.(
          batch.items,
          Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
        );
      } else {
        this.onDeliveryDropped?.(batch.items);
      }
    })();

    this.inFlightFlush = this.inFlightFlush.then(
      () => job,
      () => job
    );
    await job;
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    const keys = [...this.batches.keys()];
    for (const k of keys) {
      const b = this.batches.get(k);
      if (b?.timer) {
        clearTimeout(b.timer);
        b.timer = null;
      }
    }
    const flushAll = Promise.all(keys.map((k) => this.flushBatch(k))).then(
      () => this.inFlightFlush
    );
    const timeout = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, STOP_FLUSH_TIMEOUT_MS);
      t.unref();
    });
    await Promise.race([flushAll, timeout]);
    this.abortController.abort();
    for (const b of this.batches.values()) {
      if (b.timer) clearTimeout(b.timer);
    }
    this.batches.clear();
  }
}
