/**
 * Bounded LRU + single-flight history query executor backed by a persistent read-only
 * worker thread (with an inline executor helper for fast unit tests).
 */
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { gzip } from 'node:zlib';

import type { MetricsDB } from './db.ts';
import {
  buildFormattedHistoryPayload,
  computeHistoryEtag,
  type HistoryFormatInput
} from './historyQueries.ts';
import type { HistoryWorkerQueryMessage, HistoryWorkerResponse } from './historyWorker.ts';
import { resolveWorkerUrl } from './workerUrl.ts';

const gzipAsync = promisify(gzip);

const HISTORY_CACHE_TTL_MS = 20_000;
const MAX_HISTORY_CACHE_ENTRIES = 16;
const HISTORY_WORKER_TIMEOUT_MS = 10_000;
const MAX_WORKER_RESTARTS = 3;
const WORKER_RESTART_WINDOW_MS = 60_000;
const GZIP_LEVEL = 6;
const HTTP_SERVICE_UNAVAILABLE = 503;

export interface HistoryCacheEntry {
  readonly raw: Buffer;
  readonly gzip: Buffer;
  readonly etag: string;
  readonly version: number;
  readonly expiresAtMs: number;
}

export class HistoryExecutorError extends Error {
  public readonly status: number;

  public constructor(message: string, status: number = HTTP_SERVICE_UNAVAILABLE) {
    super(message);
    this.name = 'HistoryExecutorError';
    this.status = status;
  }
}

export interface HistoryExecutor {
  getOrBuild(version: number, input: HistoryFormatInput): Promise<HistoryCacheEntry>;
  close(): Promise<void>;
}

class LruHistoryCache {
  private readonly entries = new Map<number, HistoryCacheEntry>();
  private readonly maxEntries: number;

  public constructor(maxEntries: number = MAX_HISTORY_CACHE_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  public get(hours: number, version: number, nowMs: number): HistoryCacheEntry | null {
    const prev = this.entries.get(hours);
    if (!prev || prev.version !== version || nowMs >= prev.expiresAtMs) return null;
    this.entries.delete(hours);
    this.entries.set(hours, prev);
    return prev;
  }

  public set(hours: number, entry: HistoryCacheEntry): void {
    if (this.entries.has(hours)) {
      this.entries.delete(hours);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(hours, entry);
  }
}

function getOrStartHistoryFlight(
  cache: LruHistoryCache,
  inFlight: Map<string, Promise<HistoryCacheEntry>>,
  version: number,
  hours: number,
  start: () => Promise<HistoryCacheEntry>
): Promise<HistoryCacheEntry> {
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  const hit = cache.get(hours, version, nowMs);
  if (hit) return Promise.resolve(hit);
  const flightKey = `${String(version)}:${String(hours)}`;
  const existing = inFlight.get(flightKey);
  if (existing) return existing;
  const pending = start().finally(() => {
    inFlight.delete(flightKey);
  });
  inFlight.set(flightKey, pending);
  return pending;
}

export function createInlineHistoryExecutor(db: MetricsDB): HistoryExecutor {
  const cache = new LruHistoryCache();
  const inFlight = new Map<string, Promise<HistoryCacheEntry>>();
  return {
    getOrBuild(version: number, input: HistoryFormatInput): Promise<HistoryCacheEntry> {
      return getOrStartHistoryFlight(cache, inFlight, version, input.hours, async () => {
        const rawDb = db.getConnection();
        const payload = buildFormattedHistoryPayload(rawDb, input);
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        const compressed = await gzipAsync(raw, { level: GZIP_LEVEL });
        const entry: HistoryCacheEntry = {
          raw,
          gzip: compressed,
          etag: computeHistoryEtag(raw),
          version,
          expiresAtMs: Temporal.Now.instant().epochMilliseconds + HISTORY_CACHE_TTL_MS
        };
        cache.set(input.hours, entry);
        return entry;
      });
    },
    close(): Promise<void> {
      return Promise.resolve();
    }
  };
}

interface PendingJob {
  readonly resolve: (entry: HistoryCacheEntry) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly version: number;
  readonly hours: number;
}

export class WorkerHistoryExecutor implements HistoryExecutor {
  private readonly dbPath: string;
  private readonly cache: LruHistoryCache;
  private readonly timeoutMs: number;
  private readonly inFlight = new Map<string, Promise<HistoryCacheEntry>>();
  private readonly pendingById = new Map<number, PendingJob>();
  private worker: Worker | null = null;
  private nextId = 1;
  private closed = false;
  private restartTimestamps: number[] = [];

  public constructor(
    dbPath: string,
    opts?: { readonly maxCacheEntries?: number; readonly timeoutMs?: number }
  ) {
    this.dbPath = dbPath;
    this.cache = new LruHistoryCache(opts?.maxCacheEntries ?? MAX_HISTORY_CACHE_ENTRIES);
    this.timeoutMs = opts?.timeoutMs ?? HISTORY_WORKER_TIMEOUT_MS;
  }

  private ensureWorker(): Worker {
    if (this.closed) {
      throw new HistoryExecutorError('History executor is closed');
    }
    if (this.worker) return this.worker;

    const nowMs = Temporal.Now.instant().epochMilliseconds;
    this.restartTimestamps = this.restartTimestamps.filter(
      (ts) => nowMs - ts < WORKER_RESTART_WINDOW_MS
    );
    if (this.restartTimestamps.length >= MAX_WORKER_RESTARTS) {
      throw new HistoryExecutorError('History worker restart limit exceeded');
    }
    this.restartTimestamps.push(nowMs);

    const worker = new Worker(resolveWorkerUrl(import.meta.url, 'historyWorker'), {
      workerData: { dbPath: this.dbPath }
    });
    worker.on('message', (msg: HistoryWorkerResponse) => {
      this.handleMessage(msg);
    });
    worker.on('error', (err) => {
      this.handleWorkerFailure(err instanceof Error ? err.message : String(err));
    });
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.worker = null;
        if (!this.closed && code !== 0) {
          this.handleWorkerFailure(`History worker exited with code ${String(code)}`);
        }
      }
    });
    this.worker = worker;
    return worker;
  }

  private handleMessage(msg: HistoryWorkerResponse): void {
    const job = this.pendingById.get(msg.id);
    if (!job) return;
    this.pendingById.delete(msg.id);
    clearTimeout(job.timer);
    if (msg.status !== 'ok') {
      job.reject(new HistoryExecutorError(msg.error));
      return;
    }
    const entry: HistoryCacheEntry = {
      raw: Buffer.from(msg.raw),
      gzip: Buffer.from(msg.gzip),
      etag: msg.etag,
      version: job.version,
      expiresAtMs: Temporal.Now.instant().epochMilliseconds + HISTORY_CACHE_TTL_MS
    };
    this.cache.set(job.hours, entry);
    job.resolve(entry);
  }

  private handleWorkerFailure(reason: string): void {
    const active = this.worker;
    this.worker = null;
    if (active) {
      void active.terminate();
    }
    const err = new HistoryExecutorError(reason);
    for (const [id, job] of this.pendingById) {
      this.pendingById.delete(id);
      clearTimeout(job.timer);
      job.reject(err);
    }
  }

  public getOrBuild(version: number, input: HistoryFormatInput): Promise<HistoryCacheEntry> {
    return getOrStartHistoryFlight(this.cache, this.inFlight, version, input.hours, () => {
      return new Promise<HistoryCacheEntry>((resolvePromise, rejectPromise) => {
        let worker: Worker;
        try {
          worker = this.ensureWorker();
        } catch (err) {
          rejectPromise(err instanceof Error ? err : new HistoryExecutorError(String(err)));
          return;
        }
        const id = this.nextId++;
        const timer = setTimeout(() => {
          if (!this.pendingById.has(id)) return;
          this.pendingById.delete(id);
          rejectPromise(new HistoryExecutorError('History query timed out'));
          this.handleWorkerFailure('History worker timed out');
        }, this.timeoutMs);
        timer.unref();

        this.pendingById.set(id, {
          resolve: resolvePromise,
          reject: rejectPromise,
          timer,
          version,
          hours: input.hours
        });
        const msg: HistoryWorkerQueryMessage = {
          ...input,
          type: 'query',
          id
        };
        worker.postMessage(msg);
      });
    });
  }

  public async close(): Promise<void> {
    this.closed = true;
    const active = this.worker;
    this.worker = null;
    for (const [id, job] of this.pendingById) {
      this.pendingById.delete(id);
      clearTimeout(job.timer);
      job.reject(new HistoryExecutorError('History executor closed'));
    }
    if (active) {
      try {
        active.postMessage({ type: 'close' });
      } catch {
        // Ignore if already exiting
      }
      await active.terminate();
    }
  }
}
