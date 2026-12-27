// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createAsyncPanel } from '../src/ui/asyncPanel.ts';
import {
  applyBodyInert,
  createLoadingRegion,
  createRetryCard,
  type LoadingState
} from '../src/ui/loadingState.ts';
import { HttpError } from '../src/ui/telegramApi.ts';

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('createLoadingRegion & applyBodyInert', () => {
  it('toggles native indeterminate <progress>, delays VoiceOver announcements with nbsp toggle, and cancels on destroy', () => {
    vi.useFakeTimers();
    const region = createLoadingRegion({ label: 'Sincronizando…', announceDelayMs: 120 });
    document.body.append(region.announcer, region.syncSlot);

    expect(region.announcer.getAttribute('role')).toBe('status');
    expect(region.announcer.getAttribute('aria-live')).toBe('polite');
    expect(region.announcer.textContent).toBe('');
    expect(region.syncBar.hasAttribute('value')).toBe(false);
    expect(region.syncBar.hasAttribute('tabindex')).toBe(false);
    expect(region.syncBar.hidden).toBe(true);

    region.setState('refreshing', 'Cargando…');
    expect(region.syncBar.hidden).toBe(false);
    expect(region.announcer.textContent).toBe('');
    vi.advanceTimersByTime(120);
    expect(region.announcer.textContent).toBe('Cargando…');

    region.setState('idle');
    expect(region.syncBar.hidden).toBe(true);
    expect(region.announcer.textContent).toBe('');

    region.setState('initial', 'Cargando…');
    expect(region.syncBar.hidden).toBe(true);
    vi.advanceTimersByTime(120);
    expect(region.announcer.textContent).toBe('Cargando…\u00A0');

    region.setState('initial', 'Cancelado');
    region.destroy();
    vi.advanceTimersByTime(500);
    expect(region.announcer.textContent).toBe('');
  });

  it('rescues focus before setting inert and creates a working retry card', () => {
    const safeBtn = document.createElement('button');
    const body = document.createElement('div');
    const innerInput = document.createElement('input');
    body.appendChild(innerInput);
    document.body.append(safeBtn, body);
    innerInput.focus();

    applyBodyInert(body, true, safeBtn);
    expect(body.inert).toBe(true);
    expect(body.getAttribute('aria-hidden')).toBe('true');
    expect(document.activeElement).toBe(safeBtn);

    applyBodyInert(body, false);
    expect(body.inert).toBe(false);
    expect(body.hasAttribute('aria-hidden')).toBe(false);

    const onRetry = vi.fn();
    const card = createRetryCard('Fallo de red', onRetry);
    card.querySelector('button')?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('createAsyncPanel', () => {
  it('handles query-aware inFlight dedup, stale fetchSeq discard, setData cache sync, 401, and reset', async () => {
    const resolvers = new Map<string, (v: string) => void>();
    const states: LoadingState[] = [];
    const received: string[] = [];
    const onUnauthorized = vi.fn();

    const panel = createAsyncPanel<string, string>({
      label: 'demo',
      queryKey: (q) => q,
      loader: (q) =>
        new Promise<string>((resolve) => {
          resolvers.set(q, resolve);
        }),
      onStateChange: (s) => states.push(s),
      onData: (d) => received.push(d),
      onUnauthorized
    });

    const pA1 = panel.load('a');
    const pA2 = panel.load('a');
    expect(pA1).toBe(pA2);
    expect(states[0]).toBe('initial');

    const pB = panel.load('b');
    expect(pB).not.toBe(pA1);

    // Resolve stale 'a' first: must be ignored
    resolvers.get('a')?.('old-a');
    await pA1;
    expect(received).toEqual([]);

    resolvers.get('b')?.('fresh-b');
    await pB;
    expect(received).toEqual(['fresh-b']);
    expect(panel.getData()).toBe('fresh-b');

    // Subsequent load uses 'refreshing' because cache exists
    const pC = panel.load('c');
    expect(states.at(-1)).toBe('refreshing');
    panel.setData('manual-c');
    expect(panel.getData()).toBe('manual-c');
    expect(panel.getState()).toBe('idle');
    resolvers.get('c')?.('late-c');
    await pC;
    expect(panel.getData()).toBe('manual-c');

    // 401 triggers onUnauthorized
    const panel401 = createAsyncPanel<string>({
      label: 'auth',
      loader: async () => {
        throw new HttpError(401, 'Unauthorized');
      },
      onStateChange: () => {},
      onData: () => {},
      onUnauthorized
    });
    await panel401.load(undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    panel.reset();
    expect(panel.getData()).toBeNull();
    expect(panel.getState()).toBe('idle');
  });
});
