/**
 * Global O(1) delegated tooltip controller using a single reusable `popover="hint"` node
 * covering all current and future `[title]` elements without per-node popovers or observers.
 */
import { HOVER_CLOSE_DELAY_MS, nextTooltipId, supportsHintPopover } from './helpTooltip.ts';
import { hEl } from './svgDom.ts';

export interface GlobalTooltipHandle {
  readonly destroy: () => void;
}

const VIEWPORT_MARGIN_PX = 8;
const TRIGGER_GAP_PX = 6;
const HALF_DIVISOR = 2;

function normalizeTooltipText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function addDescribedByToken(el: Element, token: string): boolean {
  const existing = (el.getAttribute('aria-describedby') ?? '').trim();
  const tokens = existing.length > 0 ? existing.split(/\s+/) : [];
  if (tokens.includes(token)) return false;
  tokens.push(token);
  el.setAttribute('aria-describedby', tokens.join(' '));
  return true;
}

function removeDescribedByToken(el: Element, token: string): void {
  const existing = (el.getAttribute('aria-describedby') ?? '').trim();
  if (existing.length === 0) return;
  const next = existing.split(/\s+/).filter((t) => t !== token);
  if (next.length > 0) el.setAttribute('aria-describedby', next.join(' '));
  else el.removeAttribute('aria-describedby');
}

function resolveTitleText(el: Element): string {
  if (el.hasAttribute('title')) {
    const raw = (el.getAttribute('title') ?? '').trim();
    el.removeAttribute('title');
    if (raw.length === 0) {
      el.removeAttribute('data-sb-title');
      return '';
    }
    el.setAttribute('data-sb-title', raw);
    return raw;
  }
  return (el.getAttribute('data-sb-title') ?? '').trim();
}

function isFocusVisibleSafe(el: Element): boolean {
  try {
    return typeof el.matches === 'function' && el.matches(':focus-visible');
  } catch {
    return true;
  }
}

function findTooltipTarget(target: EventTarget | null): Element | null {
  if (!(target instanceof globalThis.Element)) return null;
  if (target.tagName.toLowerCase() === 'title' && target.namespaceURI?.includes('svg')) {
    return null;
  }
  const found = target.closest('[title], [data-sb-title]');
  if (!found) return null;
  if (found.tagName.toLowerCase() === 'title' && found.namespaceURI?.includes('svg')) {
    return null;
  }
  return found;
}

function positionPopover(el: Element, popover: HTMLElement, doc: Document): void {
  const win = doc.defaultView;
  const tRect = el.getBoundingClientRect();
  const tipW = popover.offsetWidth;
  const tipH = popover.offsetHeight;
  const viewW = win?.innerWidth ?? doc.documentElement.clientWidth;
  const viewH = win?.innerHeight ?? doc.documentElement.clientHeight;
  let top = tRect.top - tipH - TRIGGER_GAP_PX;
  if (top < VIEWPORT_MARGIN_PX) top = tRect.bottom + TRIGGER_GAP_PX;
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewH - tipH - VIEWPORT_MARGIN_PX);
  top = Math.min(Math.max(VIEWPORT_MARGIN_PX, top), maxTop);

  let left = tRect.left + tRect.width / HALF_DIVISOR - tipW / HALF_DIVISOR;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewW - tipW - VIEWPORT_MARGIN_PX);
  left = Math.min(Math.max(VIEWPORT_MARGIN_PX, left), maxLeft);
  popover.style.left = `${String(Math.round(left))}px`;
  popover.style.top = `${String(Math.round(top))}px`;
}

/**
 * Installs a single O(1) delegated `popover="hint"` tooltip controller covering all current
 * and future `[title]` elements inside `root` without per-node popovers or MutationObserver.
 */
export function installGlobalTitleTooltips(root: HTMLElement): GlobalTooltipHandle {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const popoverId = `sb-global-tip-${String(nextTooltipId())}`;

  const popover = hEl('div', 'sb-global-tip-popover');
  popover.id = popoverId;
  popover.setAttribute('popover', supportsHintPopover() ? 'hint' : 'manual');
  popover.setAttribute('role', 'tooltip');
  const card = hEl('div', 'sb-global-tip-card');
  popover.appendChild(card);
  root.appendChild(popover);

  let activeTrigger: Element | null = null;
  let activeText = '';
  let addedDescribedBy = false;
  let isOpen = false;
  let hideTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearHideTimer = (): void => {
    if (hideTimer !== null) {
      globalThis.clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const hide = (): void => {
    clearHideTimer();
    if (activeTrigger && addedDescribedBy) {
      removeDescribedByToken(activeTrigger, popoverId);
    }
    activeTrigger = null;
    activeText = '';
    addedDescribedBy = false;
    isOpen = false;
    popover.removeAttribute('data-open');
    if (typeof popover.hidePopover === 'function') {
      try {
        popover.hidePopover();
      } catch {
        // Ignore when already closed or detached.
      }
    }
  };

  const scheduleHide = (): void => {
    clearHideTimer();
    hideTimer = globalThis.setTimeout(() => {
      hideTimer = null;
      hide();
    }, HOVER_CLOSE_DELAY_MS);
  };

  const showFor = (el: Element): void => {
    if (!el.isConnected) {
      hide();
      return;
    }
    const text = resolveTitleText(el);
    if (text.length === 0) {
      if (el === activeTrigger) hide();
      return;
    }
    if (el === activeTrigger && text === activeText && isOpen) {
      clearHideTimer();
      return;
    }
    if (activeTrigger && activeTrigger !== el && addedDescribedBy) {
      removeDescribedByToken(activeTrigger, popoverId);
      addedDescribedBy = false;
    }
    const isSameTrigger = activeTrigger === el;
    clearHideTimer();
    activeTrigger = el;
    activeText = text;
    card.textContent = text;

    const accessibleName = normalizeTooltipText(
      el.getAttribute('aria-label') || el.textContent || ''
    );
    const shouldDescribe = normalizeTooltipText(text) !== accessibleName;
    if (shouldDescribe) {
      const addedNow = addDescribedByToken(el, popoverId);
      addedDescribedBy = isSameTrigger ? addedDescribedBy || addedNow : addedNow;
    } else if (isSameTrigger && addedDescribedBy) {
      removeDescribedByToken(el, popoverId);
      addedDescribedBy = false;
    } else {
      addedDescribedBy = false;
    }

    const wasOpen = isOpen;
    isOpen = true;
    popover.setAttribute('data-open', 'true');
    if (typeof popover.showPopover === 'function') {
      try {
        if (wasOpen && typeof popover.hidePopover === 'function') {
          popover.hidePopover();
        }
        popover.showPopover();
      } catch {
        // Ignore when detached or unsupported in test DOM.
      }
    }
    positionPopover(el, popover, doc);
  };

  const onPointerOver = (ev: Event): void => {
    if (activeTrigger && !activeTrigger.isConnected) hide();
    if ('pointerType' in ev && ev.pointerType === 'touch') return;
    const el = findTooltipTarget(ev.target);
    if (el) showFor(el);
  };

  const onPointerOut = (ev: Event): void => {
    if (!activeTrigger) return;
    const rel = 'relatedTarget' in ev ? ev.relatedTarget : null;
    if (rel instanceof globalThis.Node && (activeTrigger.contains(rel) || popover.contains(rel))) {
      return;
    }
    scheduleHide();
  };

  const onFocusIn = (ev: Event): void => {
    const el = findTooltipTarget(ev.target);
    if (!el || !isFocusVisibleSafe(el)) return;
    showFor(el);
  };

  const onFocusOut = (ev: Event): void => {
    if (!activeTrigger) return;
    const rel = 'relatedTarget' in ev ? ev.relatedTarget : null;
    if (rel instanceof globalThis.Node && activeTrigger.contains(rel)) return;
    scheduleHide();
  };

  const onKeyDown = (ev: Event): void => {
    if (!isOpen || !('key' in ev) || ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    hide();
  };

  const onPopoverEnter = (): void => {
    clearHideTimer();
  };

  const onPopoverLeave = (): void => {
    scheduleHide();
  };

  root.addEventListener('pointerover', onPointerOver);
  root.addEventListener('pointerout', onPointerOut);
  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('focusout', onFocusOut);
  popover.addEventListener('pointerenter', onPopoverEnter);
  popover.addEventListener('pointerleave', onPopoverLeave);
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('pointerdown', hide, true);
  doc.addEventListener('click', hide, true);
  doc.addEventListener('scroll', hide, { capture: true, passive: true });
  win?.addEventListener('resize', hide, { passive: true });

  return {
    destroy: () => {
      hide();
      root.removeEventListener('pointerover', onPointerOver);
      root.removeEventListener('pointerout', onPointerOut);
      root.removeEventListener('focusin', onFocusIn);
      root.removeEventListener('focusout', onFocusOut);
      popover.removeEventListener('pointerenter', onPopoverEnter);
      popover.removeEventListener('pointerleave', onPopoverLeave);
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('pointerdown', hide, true);
      doc.removeEventListener('click', hide, true);
      doc.removeEventListener('scroll', hide, { capture: true });
      win?.removeEventListener('resize', hide);
      popover.remove();
    }
  };
}
