/**
 * Generic inheritable async panel controller shared by settings tabs and dynamic panels.
 * Encapsulates `fetchSeq` stale-response discarding, query-aware `inFlight` deduplication,
 * in-memory caching (`setData` for mutations), `HttpError` 401 handling, Hybrid Mode C
 * loading transitions (`'initial' | 'refreshing' | 'idle'`), and clean `reset()`/`destroy()`.
 */
import type { LoadingState } from './loadingState.ts';
import { HttpError } from './telegramApi.ts';

const HTTP_UNAUTHORIZED = 401;
const DEFAULT_QUERY_KEY = '__default__';

export interface AsyncPanelControllerOptions<TData, TQuery = void> {
  /** Label used for error/diagnostic formatting (UI region owns its own LoadingRegion). */
  readonly label: string;
  readonly loader: (query: TQuery) => Promise<TData>;
  /** Optional key for query-aware in-flight dedup (defaults to constant key for void queries). */
  readonly queryKey?: (query: TQuery) => string;
  readonly onData: (data: TData) => void;
  readonly onStateChange: (state: LoadingState, errorMsg: string | null) => void;
  readonly onError?: (err: unknown, message: string) => void;
  readonly onUnauthorized?: () => void;
  readonly isActive?: () => boolean;
}

export interface AsyncPanelController<TData, TQuery = void> {
  readonly load: (query: TQuery, opts?: { readonly force?: boolean }) => Promise<TData | null>;
  readonly getData: () => TData | null;
  readonly setData: (data: TData) => void;
  readonly getState: () => LoadingState;
  readonly reset: () => void;
  readonly destroy: () => void;
}

export function createAsyncPanel<TData, TQuery = void>(
  opts: AsyncPanelControllerOptions<TData, TQuery>
): AsyncPanelController<TData, TQuery> {
  let cached: TData | null = null;
  let state: LoadingState = 'idle';
  let seq = 0;
  let inFlightPromise: Promise<TData | null> | null = null;
  let inFlightKey: string | null = null;
  let destroyed = false;

  const setState = (next: LoadingState, errorMsg: string | null = null): void => {
    state = next;
    if (!destroyed) {
      opts.onStateChange(next, errorMsg);
    }
  };

  const canApply = (mySeq: number): boolean => {
    if (destroyed || mySeq !== seq) return false;
    return opts.isActive ? opts.isActive() : true;
  };

  const load = (query: TQuery, loadOpts?: { readonly force?: boolean }): Promise<TData | null> => {
    if (destroyed) return Promise.resolve(null);
    const key = opts.queryKey ? opts.queryKey(query) : DEFAULT_QUERY_KEY;
    if (!loadOpts?.force && inFlightPromise && inFlightKey === key) {
      return inFlightPromise;
    }

    const mySeq = ++seq;
    inFlightKey = key;
    setState(cached === null ? 'initial' : 'refreshing', null);

    const promise = (async (): Promise<TData | null> => {
      try {
        const data = await opts.loader(query);
        if (!canApply(mySeq)) return null;
        cached = data;
        setState('idle', null);
        opts.onData(data);
        return data;
      } catch (err: unknown) {
        if (!canApply(mySeq)) return null;
        if (err instanceof HttpError && err.status === HTTP_UNAUTHORIZED) {
          setState('idle', null);
          opts.onUnauthorized?.();
          return null;
        }
        const msg = err instanceof Error ? err.message : `Error al cargar ${opts.label}.`;
        setState('idle', msg);
        opts.onError?.(err, msg);
        return null;
      } finally {
        if (mySeq === seq) {
          inFlightPromise = null;
          inFlightKey = null;
        }
      }
    })();

    inFlightPromise = promise;
    return promise;
  };

  const setData = (data: TData): void => {
    seq += 1;
    inFlightPromise = null;
    inFlightKey = null;
    cached = data;
    if (state !== 'idle') {
      setState('idle', null);
    }
  };

  const reset = (): void => {
    seq += 1;
    cached = null;
    inFlightPromise = null;
    inFlightKey = null;
    setState('idle', null);
  };

  const destroy = (): void => {
    destroyed = true;
    seq += 1;
    cached = null;
    inFlightPromise = null;
    inFlightKey = null;
    state = 'idle';
  };

  return {
    load,
    getData: () => cached,
    setData,
    getState: () => state,
    reset,
    destroy
  };
}
