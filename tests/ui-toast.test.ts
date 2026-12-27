// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createToastHost } from '../src/ui/toast.ts';

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('global toast host', () => {
  it('mounts persistent polite/assertive live regions outside popover="manual" and renders safely via textContent', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const host = createToastHost(root);

    const region = root.querySelector<HTMLElement>('.sb-toast-region');
    const polite = root.querySelector<HTMLElement>('[role="status"][aria-live="polite"]');
    const assertive = root.querySelector<HTMLElement>('[role="alert"][aria-live="assertive"]');
    expect(region?.getAttribute('popover')).toBe('manual');
    expect(polite).not.toBeNull();
    expect(assertive).not.toBeNull();
    expect(region?.contains(polite)).toBe(false);
    expect(region?.contains(assertive)).toBe(false);

    host.show({ tone: 'ok', title: 'OK', message: '<img src=x onerror=alert(1)>' });
    expect(region?.querySelector('img')).toBeNull();
    expect(region?.querySelector('.sb-toast-message')?.textContent).toBe(
      '<img src=x onerror=alert(1)>'
    );
    expect(polite?.textContent).toContain('OK');

    host.show({ tone: 'error', title: 'Boom' });
    expect(assertive?.textContent).toBe('Boom');
    host.destroy();
    expect(root.querySelector('.sb-toast-region')).toBeNull();
  });

  it('auto-dismisses after duration, pauses on pointerenter/focusin, and supports FIFO max=4 eviction', () => {
    vi.useFakeTimers();
    const root = document.createElement('div');
    const host = createToastHost(root);

    const id1 = host.show({ tone: 'info', title: 'T1', durationMs: 1000 });
    const toast1 = root.querySelector<HTMLElement>(`[data-toast-id="${id1}"]`);
    expect(toast1).not.toBeNull();

    vi.advanceTimersByTime(600);
    toast1?.dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(2000);
    expect(root.querySelector(`[data-toast-id="${id1}"]`)).not.toBeNull();

    toast1?.dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(500);
    expect(root.querySelector(`[data-toast-id="${id1}"]`)).toBeNull();

    for (let i = 1; i <= 6; i += 1) {
      host.show({ tone: 'ok', title: `Item ${String(i)}`, durationMs: 0 });
    }
    const items = Array.from(root.querySelectorAll('.sb-toast-title')).map((el) => el.textContent);
    expect(items).toEqual(['Item 3', 'Item 4', 'Item 5', 'Item 6']);

    const closeBtn = root.querySelector<HTMLButtonElement>('.sb-toast-close');
    closeBtn?.click();
    expect(root.querySelectorAll('.sb-toast')).toHaveLength(3);

    const cardBody = root.querySelector<HTMLElement>('.sb-toast-body');
    cardBody?.click();
    expect(root.querySelectorAll('.sb-toast')).toHaveLength(2);
    host.destroy();
  });

  it('supports dedupeKey and forwards opt-in reportError toasts once', () => {
    const onErrorReport = vi.fn();
    const root = document.createElement('div');
    const host = createToastHost(root, { onErrorReport });

    host.show({ tone: 'ok', title: 'First', dedupeKey: 'wol' });
    host.show({ tone: 'ok', title: 'Second', dedupeKey: 'wol' });
    expect(root.querySelectorAll('.sb-toast')).toHaveLength(1);
    expect(root.querySelector('.sb-toast-title')?.textContent).toBe('Second');

    host.show({ tone: 'error', title: 'Fail', reportError: true, scope: 'ui:test' });
    expect(onErrorReport).toHaveBeenCalledTimes(1);
    host.destroy();
  });

  it('pauses on focusin/focusout, re-promotes popover="manual", and tolerates missing/throwing Popover API', () => {
    vi.useFakeTimers();
    const root = document.createElement('div');
    const host = createToastHost(root);
    const region = root.querySelector<HTMLElement>('.sb-toast-region');
    expect(region).not.toBeNull();

    let open = false;
    const showSpy = vi.fn(() => {
      open = true;
    });
    const hideSpy = vi.fn(() => {
      open = false;
    });
    Object.defineProperty(region, 'matches', {
      configurable: true,
      value: (sel: string) => sel === ':popover-open' && open
    });
    Object.defineProperty(region, 'showPopover', { configurable: true, value: showSpy });
    Object.defineProperty(region, 'hidePopover', { configurable: true, value: hideSpy });

    const id = host.show({ tone: 'info', title: 'Focus Test', durationMs: 1000 });
    expect(showSpy).toHaveBeenCalledTimes(1);
    const id2 = host.show({ tone: 'ok', title: 'Repromote Test', durationMs: 1000 });
    expect(hideSpy).toHaveBeenCalledTimes(1);
    expect(showSpy).toHaveBeenCalledTimes(2);
    host.dismiss(id2);
    expect(hideSpy).toHaveBeenCalledTimes(1);

    const card = root.querySelector<HTMLElement>(`[data-toast-id="${id}"]`);
    vi.advanceTimersByTime(500);
    card?.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    vi.advanceTimersByTime(2000);
    expect(root.querySelector(`[data-toast-id="${id}"]`)).not.toBeNull();
    card?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    vi.advanceTimersByTime(600);
    expect(root.querySelector(`[data-toast-id="${id}"]`)).toBeNull();
    expect(hideSpy).toHaveBeenCalledTimes(2);

    Object.defineProperty(region, 'showPopover', {
      configurable: true,
      value: () => {
        throw new Error('unsupported');
      }
    });
    expect(() => host.show({ tone: 'warn', title: 'Fallback works' })).not.toThrow();
    host.destroy();
  });

  it('dismisses toast on card click', () => {
    const root = document.createElement('div');
    const host = createToastHost(root);
    const id = host.show({ tone: 'ok', title: 'Click me', durationMs: 0 });
    const card = root.querySelector<HTMLElement>(`[data-toast-id="${id}"]`);
    expect(card).not.toBeNull();
    card?.click();
    expect(root.querySelector(`[data-toast-id="${id}"]`)).toBeNull();
    host.destroy();
  });
});
