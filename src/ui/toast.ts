/**
 * Global, accessible toast notification system rendered bottom-left and stacking upward.
 * Uses Top Layer `popover="manual"` (with automatic re-promotion above `<dialog>` and
 * non-popover fallback), persistent sr-only `aria-live` siblings outside the popover,
 * pause-on-hover/focus timers (WCAG 2.2.1), FIFO eviction (max 4), and pure `textContent`.
 */
import { createFaIconSvg, FA_ALERT_ICONS, FA_UI_ICONS, type FaIconDef } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export type ToastTone = 'info' | 'ok' | 'warn' | 'error';

export interface ToastOptions {
  readonly tone: ToastTone;
  readonly title: string;
  readonly message?: string;
  /** Override duration in ms (0 = sticky until manually dismissed). */
  readonly durationMs?: number;
  /** Optional dedupe key; replaces an existing visible toast with the same key. */
  readonly dedupeKey?: string;
  /** When true and tone === 'error', forwards to the host client error reporter. */
  readonly reportError?: boolean;
  /** Optional scope for client error reporting (defaults to 'ui:toast'). */
  readonly scope?: string;
}

export interface ToastHost {
  readonly show: (opts: ToastOptions) => string;
  readonly dismiss: (id: string) => void;
  readonly clear: () => void;
  readonly destroy: () => void;
}

export interface ToastHostOptions {
  readonly onErrorReport?: (opts: ToastOptions) => void;
}

const MAX_VISIBLE_TOASTS = 4;
const TOAST_ICON_SIZE = 16;
const CLOSE_ICON_SIZE = 12;

const DEFAULT_DURATION_MS: Readonly<Record<ToastTone, number>> = {
  info: 9_000,
  ok: 10_000,
  warn: 13_000,
  error: 16_000
};

const TOAST_ICONS: Readonly<Record<ToastTone, FaIconDef>> = {
  info: FA_UI_ICONS.circleInfo,
  ok: FA_UI_ICONS.circleCheck,
  warn: FA_ALERT_ICONS.warn,
  error: FA_ALERT_ICONS.hddHealth
};

interface ActiveToast {
  readonly id: string;
  readonly dedupeKey: string | null;
  readonly el: HTMLElement;
  remainingMs: number;
  startedAtMs: number;
  timer: ReturnType<typeof globalThis.setTimeout> | null;
  paused: boolean;
  readonly cleanup: () => void;
}

let toastIdSeq = 0;

function nextToastId(): string {
  toastIdSeq += 1;
  return `sb-toast-${String(toastIdSeq)}`;
}

function showPopoverSafe(el: HTMLElement, rePromote: boolean): void {
  if (typeof el.showPopover !== 'function') return;
  try {
    const isOpen = typeof el.matches === 'function' && el.matches(':popover-open');
    if (isOpen && rePromote && typeof el.hidePopover === 'function') {
      el.hidePopover();
    }
    if (!isOpen || rePromote) {
      el.showPopover();
    }
  } catch {
    // Ignore when detached or unsupported in test DOM.
  }
}

function hidePopoverSafe(el: HTMLElement): void {
  if (typeof el.hidePopover !== 'function') return;
  try {
    if (typeof el.matches !== 'function' || el.matches(':popover-open')) {
      el.hidePopover();
    }
  } catch {
    // Ignore when already closed or detached.
  }
}

export function createToastHost(root: HTMLElement, hostOpts: ToastHostOptions = {}): ToastHost {
  const politeLive = hEl('div', 'sb-sr-only sb-toast-live-polite');
  politeLive.setAttribute('role', 'status');
  politeLive.setAttribute('aria-live', 'polite');
  politeLive.setAttribute('aria-atomic', 'true');

  const assertiveLive = hEl('div', 'sb-sr-only sb-toast-live-assertive');
  assertiveLive.setAttribute('role', 'alert');
  assertiveLive.setAttribute('aria-live', 'assertive');
  assertiveLive.setAttribute('aria-atomic', 'true');

  const region = hEl('div', 'sb-toast-region');
  region.setAttribute('popover', 'manual');

  root.append(politeLive, assertiveLive, region);

  const active: ActiveToast[] = [];
  let destroyed = false;

  const announce = (tone: ToastTone, title: string, message?: string): void => {
    const text = message ? `${title}: ${message}` : title;
    const target = tone === 'error' || tone === 'warn' ? assertiveLive : politeLive;
    target.textContent = '';
    target.textContent = text;
  };

  const clearTimer = (entry: ActiveToast): void => {
    if (entry.timer !== null) {
      globalThis.clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const removeEntry = (id: string): void => {
    const idx = active.findIndex((item) => item.id === id);
    if (idx === -1) return;
    const [entry] = active.splice(idx, 1);
    if (!entry) return;
    clearTimer(entry);
    entry.cleanup();
    entry.el.remove();
    if (active.length === 0) {
      hidePopoverSafe(region);
    }
  };

  const startTimer = (entry: ActiveToast): void => {
    clearTimer(entry);
    if (entry.remainingMs <= 0 || entry.paused || destroyed) return;
    entry.startedAtMs = Temporal.Now.instant().epochMilliseconds;
    entry.timer = globalThis.setTimeout(() => {
      removeEntry(entry.id);
    }, entry.remainingMs);
  };

  const pauseEntry = (entry: ActiveToast): void => {
    if (entry.paused || entry.remainingMs <= 0) return;
    entry.paused = true;
    if (entry.timer !== null) {
      const elapsed = Math.max(0, Temporal.Now.instant().epochMilliseconds - entry.startedAtMs);
      entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
    }
    clearTimer(entry);
  };

  const resumeEntry = (entry: ActiveToast): void => {
    if (!entry.paused) return;
    entry.paused = false;
    startTimer(entry);
  };

  const show = (opts: ToastOptions): string => {
    if (destroyed) return '';
    if (opts.dedupeKey) {
      const dup = active.find((item) => item.dedupeKey === opts.dedupeKey);
      if (dup) removeEntry(dup.id);
    }
    while (active.length >= MAX_VISIBLE_TOASTS) {
      const oldest = active[0];
      if (!oldest) break;
      removeEntry(oldest.id);
    }

    const id = nextToastId();
    const duration = opts.durationMs ?? DEFAULT_DURATION_MS[opts.tone];

    const card = hEl('div', 'sb-toast');
    card.dataset.tone = opts.tone;
    card.dataset.toastId = id;

    const iconWrap = hEl('span', 'sb-toast-icon');
    iconWrap.appendChild(createFaIconSvg(TOAST_ICONS[opts.tone], { size: TOAST_ICON_SIZE }));

    const body = hEl('div', 'sb-toast-body');
    body.appendChild(hEl('div', 'sb-toast-title', opts.title));
    if (opts.message && opts.message.trim().length > 0) {
      body.appendChild(hEl('div', 'sb-toast-message', opts.message));
    }

    const closeBtn = hEl('button', 'sb-toast-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Cerrar notificación');
    closeBtn.appendChild(createFaIconSvg(FA_UI_ICONS.xmark, { size: CLOSE_ICON_SIZE }));

    card.append(iconWrap, body, closeBtn);
    region.appendChild(card);

    const onClose = (): void => removeEntry(id);
    const onCardClick = (ev: MouseEvent): void => {
      if (ev.target instanceof globalThis.Node && closeBtn.contains(ev.target)) return;
      const sel = globalThis.getSelection?.()?.toString() ?? '';
      if (sel.length > 0) return;
      removeEntry(id);
    };
    const onEnter = (): void => pauseEntry(entry);
    const onLeave = (): void => resumeEntry(entry);
    const onFocusIn = (): void => pauseEntry(entry);
    const onFocusOut = (ev: FocusEvent): void => {
      const next = ev.relatedTarget;
      if (next instanceof globalThis.Node && card.contains(next)) return;
      resumeEntry(entry);
    };

    const entry: ActiveToast = {
      id,
      dedupeKey: opts.dedupeKey ?? null,
      el: card,
      remainingMs: duration,
      startedAtMs: 0,
      timer: null,
      paused: false,
      cleanup: () => {
        closeBtn.removeEventListener('click', onClose);
        card.removeEventListener('click', onCardClick);
        card.removeEventListener('pointerenter', onEnter);
        card.removeEventListener('pointerleave', onLeave);
        card.removeEventListener('focusin', onFocusIn);
        card.removeEventListener('focusout', onFocusOut);
      }
    };

    closeBtn.addEventListener('click', onClose);
    card.addEventListener('click', onCardClick);
    card.addEventListener('pointerenter', onEnter);
    card.addEventListener('pointerleave', onLeave);
    card.addEventListener('focusin', onFocusIn);
    card.addEventListener('focusout', onFocusOut);

    active.push(entry);
    showPopoverSafe(region, true);
    announce(opts.tone, opts.title, opts.message);
    startTimer(entry);

    if (opts.tone === 'error' && opts.reportError === true) {
      hostOpts.onErrorReport?.(opts);
    }
    return id;
  };

  const clear = (): void => {
    while (active.length > 0) {
      const entry = active[0];
      if (!entry) break;
      removeEntry(entry.id);
    }
  };

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    clear();
    politeLive.remove();
    assertiveLive.remove();
    region.remove();
  };

  return { show, dismiss: removeEntry, clear, destroy };
}
