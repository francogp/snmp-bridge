/**
 * Generic modern accessible tooltip / toggletip component using the Popover API
 * (`popover="hint"` with `popover="auto"` fallback), `interestfor`, and CSS Anchor Positioning.
 * Strictly XSS-safe via `textContent` and emoji-free (Font Awesome inline SVG icon).
 */
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export interface HelpTooltipOptions {
  readonly id?: string;
  readonly label: string;
  readonly summary: string;
  readonly example?: string;
  readonly triggerContent?: Element;
  readonly triggerClassName?: string;
}

const HELP_ICON_SIZE = 12;
export const HOVER_CLOSE_DELAY_MS = 180;
const runtimeCleanups = new WeakMap<Document, Array<() => void>>();
let autoIdCounter = 0;

export function nextTooltipId(): number {
  autoIdCounter += 1;
  return autoIdCounter;
}

export function supportsHintPopover(): boolean {
  const doc = globalThis.document;
  if (!doc) return false;
  const probe = doc.createElement('div');
  probe.setAttribute('popover', 'hint');
  return probe.popover === 'hint';
}

function supportsInterestFor(): boolean {
  const ctor = globalThis.HTMLButtonElement;
  return typeof ctor === 'function' && 'interestForElement' in ctor.prototype;
}

function isHelpPopover(el: EventTarget | null): el is HTMLElement {
  return (
    typeof globalThis.HTMLElement === 'function' &&
    el instanceof globalThis.HTMLElement &&
    el.classList.contains('sb-help-tip-popover')
  );
}

function findTriggerForPopover(doc: Document, popover: HTMLElement): HTMLButtonElement | null {
  if (!popover.id) return null;
  const selector = `button.sb-help-tip-trigger[popovertarget="${popover.id}"]`;
  return doc.querySelector<HTMLButtonElement>(selector);
}

function ensureHelpTooltipRuntime(doc: Document): void {
  if (runtimeCleanups.has(doc)) return;
  const cleanups: Array<() => void> = [];
  runtimeCleanups.set(doc, cleanups);

  const hasHint = supportsHintPopover();
  const hideTimers = new WeakMap<HTMLElement, ReturnType<typeof globalThis.setTimeout>>();

  const clearHideTimer = (popover: HTMLElement): void => {
    const timer = hideTimers.get(popover);
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      hideTimers.delete(popover);
    }
  };

  const showPopoverSafely = (popover: HTMLElement): void => {
    clearHideTimer(popover);
    if (!hasHint && popover.getAttribute('popover') === 'hint') {
      popover.setAttribute('popover', 'auto');
    }
    if (typeof popover.showPopover === 'function' && !popover.matches(':popover-open')) {
      try {
        popover.showPopover();
      } catch {
        // Ignore invalid state if detached or unsupported in test DOM.
      }
    }
  };

  const scheduleHidePopover = (popover: HTMLElement): void => {
    clearHideTimer(popover);
    const timer = globalThis.setTimeout(() => {
      hideTimers.delete(popover);
      if (typeof popover.hidePopover === 'function' && popover.matches(':popover-open')) {
        try {
          popover.hidePopover();
        } catch {
          // Ignore invalid state if already closed or detached.
        }
      }
    }, HOVER_CLOSE_DELAY_MS);
    hideTimers.set(popover, timer);
  };

  const bindDocCapture = (type: string, handler: (ev: Event) => void): void => {
    doc.addEventListener(type, handler, true);
    cleanups.push(() => doc.removeEventListener(type, handler, true));
  };

  if (!hasHint) {
    bindDocCapture('beforetoggle', (ev: Event) => {
      if (isHelpPopover(ev.target) && ev.target.getAttribute('popover') === 'hint') {
        ev.target.setAttribute('popover', 'auto');
      }
    });
  }

  // `toggle` does not bubble, so capture at the document level to keep `aria-expanded` synced.
  bindDocCapture('toggle', (ev: Event) => {
    if (!isHelpPopover(ev.target)) return;
    const trigger = findTriggerForPopover(doc, ev.target);
    if (!trigger) return;
    const nextState = (ev as { readonly newState?: string }).newState;
    trigger.setAttribute('aria-expanded', nextState === 'open' ? 'true' : 'false');
  });

  if (supportsInterestFor()) return;

  const getPopoverForTrigger = (trigger: EventTarget | null): HTMLElement | null => {
    if (
      typeof globalThis.HTMLButtonElement !== 'function' ||
      !(trigger instanceof globalThis.HTMLButtonElement) ||
      !trigger.classList.contains('sb-help-tip-trigger')
    ) {
      return null;
    }
    const targetId = trigger.getAttribute('popovertarget');
    return targetId ? doc.getElementById(targetId) : null;
  };

  const handleTriggerOrPopover = (ev: Event, entering: boolean): void => {
    const targetPop = getPopoverForTrigger(ev.target);
    if (targetPop) {
      if (entering) showPopoverSafely(targetPop);
      else scheduleHidePopover(targetPop);
      return;
    }
    if (isHelpPopover(ev.target)) {
      if (entering) clearHideTimer(ev.target);
      else scheduleHidePopover(ev.target);
    }
  };

  for (const [evName, entering] of [
    ['pointerenter', true],
    ['pointerleave', false],
    ['focusin', true],
    ['focusout', false]
  ] as const) {
    bindDocCapture(evName, (ev: Event) => {
      handleTriggerOrPopover(ev, entering);
    });
  }
}

/**
 * Builds an inline help toggletip/tooltip trigger and its sibling `popover="hint"` card.
 * Never nest this inside a `<label>`; place it alongside `<label htmlFor>` using `.sb-label-with-tip`.
 */
export function createHelpTooltip(opts: HelpTooltipOptions): HTMLElement {
  const doc = globalThis.document;
  ensureHelpTooltipRuntime(doc);

  const idSeq = nextTooltipId();
  const popoverId = opts.id ?? `sb-help-tip-${String(idSeq)}`;
  const anchorName = `--sb-tip-${String(idSeq)}`;

  const wrap = hEl('span', 'sb-help-tip');

  const triggerClasses = opts.triggerClassName
    ? `sb-btn sb-btn-xs sb-btn-icon sb-help-tip-trigger ${opts.triggerClassName}`
    : 'sb-btn sb-btn-xs sb-btn-icon sb-help-tip-trigger';
  const trigger = hEl('button', triggerClasses);
  trigger.type = 'button';
  trigger.setAttribute('aria-label', opts.label);
  if (!opts.triggerContent) {
    trigger.setAttribute('aria-label', `Ayuda sobre ${opts.label}`);
  }
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('interestfor', popoverId);
  trigger.setAttribute('popovertarget', popoverId);
  trigger.setAttribute('popovertargetaction', 'show');
  trigger.style.setProperty('--sb-tip-anchor', anchorName);
  trigger.appendChild(
    opts.triggerContent ?? createFaIconSvg(FA_UI_ICONS.circleInfo, { size: HELP_ICON_SIZE })
  );

  const popover = hEl('div', 'sb-help-tip-popover');
  popover.id = popoverId;
  popover.setAttribute('popover', 'hint');
  popover.setAttribute('role', 'tooltip');
  popover.style.setProperty('--sb-tip-anchor', anchorName);

  const card = hEl('div', 'sb-help-tip-card');
  card.append(
    hEl('strong', 'sb-help-tip-title', opts.label),
    hEl('p', 'sb-help-tip-body', opts.summary)
  );
  if (opts.example && opts.example.trim().length > 0) {
    card.appendChild(hEl('p', 'sb-help-tip-example', `Ej.: ${opts.example.trim()}`));
  }
  popover.appendChild(card);

  wrap.append(trigger, popover);
  return wrap;
}
