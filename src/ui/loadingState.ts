/**
 * Shared accessible loading-state primitives implementing Hybrid Mode C:
 * - `'initial'`: skeleton placeholders + `aria-hidden`/`inert` on inner body (with focus rescue).
 * - `'refreshing'`: native indeterminate `<progress>` sync bar in a fixed 3px slot (CLS = 0).
 * - Persistent `.sb-sr-only` `role="status"` announcer outside `aria-busy`/`inert` subtrees
 *   (with `\u00A0` toggle so VoiceOver re-announces repeated loading messages).
 * Pure DOM builders only (zero `innerHTML`, CSP / Trusted Types safe).
 */
import { hEl } from './svgDom.ts';

export type LoadingState = 'idle' | 'initial' | 'refreshing';

export interface LoadingRegionOptions {
  readonly label: string;
  readonly announceDelayMs?: number;
}

export interface LoadingRegion {
  readonly announcer: HTMLElement;
  readonly syncSlot: HTMLElement;
  readonly syncBar: HTMLProgressElement;
  readonly setState: (state: LoadingState, message?: string) => void;
  readonly destroy: () => void;
}

const DEFAULT_ANNOUNCE_DELAY_MS = 120;

export function createLoadingRegion(opts: LoadingRegionOptions): LoadingRegion {
  const delayMs = opts.announceDelayMs ?? DEFAULT_ANNOUNCE_DELAY_MS;
  const announcer = hEl('p', 'sb-sr-only sb-loading-announcer');
  announcer.setAttribute('role', 'status');
  announcer.setAttribute('aria-live', 'polite');

  const syncSlot = hEl('div', 'sb-sync-slot');
  const syncBar = hEl('progress', 'sb-sync-progress');
  syncBar.setAttribute('aria-label', opts.label);
  syncBar.hidden = true;
  syncSlot.appendChild(syncBar);

  let announceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let lastMessage = '';
  let destroyed = false;

  const cancelTimer = (): void => {
    if (announceTimer !== null) {
      globalThis.clearTimeout(announceTimer);
      announceTimer = null;
    }
  };

  const setState = (state: LoadingState, message?: string): void => {
    if (destroyed) return;
    cancelTimer();
    syncBar.hidden = state !== 'refreshing';
    if (state === 'idle') {
      announcer.textContent = '';
      return;
    }
    const text = message ?? opts.label;
    announceTimer = globalThis.setTimeout(() => {
      announceTimer = null;
      if (destroyed) return;
      const next = text === lastMessage ? `${text}\u00A0` : text;
      lastMessage = text;
      announcer.textContent = next;
    }, delayMs);
  };

  const destroy = (): void => {
    destroyed = true;
    cancelTimer();
    announcer.textContent = '';
    announcer.remove();
    syncSlot.remove();
  };

  return { announcer, syncSlot, syncBar, setState, destroy };
}

export function createSkeletonBlock(extraClass?: string): HTMLElement {
  const cls = extraClass ? `sb-skeleton-block ${extraClass}` : 'sb-skeleton-block';
  const el = hEl('div', cls);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

export function createSkeletonFormRow(columns: number): HTMLElement {
  const row = hEl('div', 'sb-skeleton-form-row');
  row.setAttribute('aria-hidden', 'true');
  const count = Math.max(1, columns);
  row.style.gridTemplateColumns = `repeat(${String(count)}, minmax(0, 1fr))`;
  for (let i = 0; i < count; i += 1) {
    const field = hEl('div', 'sb-skeleton-field');
    field.append(
      createSkeletonBlock('sb-skeleton-label'),
      createSkeletonBlock('sb-skeleton-input')
    );
    row.appendChild(field);
  }
  return row;
}

export function createSkeletonTableRows(rows: number, columns: number): DocumentFragment {
  const frag = globalThis.document.createDocumentFragment();
  const rowCount = Math.max(1, rows);
  const colCount = Math.max(1, columns);
  for (let r = 0; r < rowCount; r += 1) {
    const tr = hEl('tr', 'sb-skeleton-row');
    tr.setAttribute('aria-hidden', 'true');
    for (let c = 0; c < colCount; c += 1) {
      const td = hEl('td');
      td.appendChild(createSkeletonBlock('sb-skeleton-cell'));
      tr.appendChild(td);
    }
    frag.appendChild(tr);
  }
  return frag;
}

export function createRetryCard(message: string, onRetry: () => void): HTMLElement {
  const card = hEl('div', 'sb-retry-card');
  const msg = hEl('p', 'sb-retry-message', message);
  const btn = hEl('button', 'sb-btn sb-btn-sm', 'Reintentar');
  btn.type = 'button';
  btn.addEventListener('click', onRetry, { once: true });
  card.append(msg, btn);
  return card;
}

export function syncLoadingShell(
  region: LoadingRegion,
  container: HTMLElement,
  state: LoadingState,
  hasData: boolean
): boolean {
  region.setState(state);
  container.setAttribute('aria-busy', state === 'idle' ? 'false' : 'true');
  return state === 'initial' && !hasData;
}

export function applyBodyInert(
  bodyEl: HTMLElement,
  isInert: boolean,
  safeFocusEl?: HTMLElement
): void {
  if (isInert) {
    const active = globalThis.document?.activeElement;
    if (active instanceof globalThis.Node && bodyEl.contains(active) && safeFocusEl) {
      safeFocusEl.focus();
    }
    bodyEl.inert = true;
    bodyEl.setAttribute('aria-hidden', 'true');
    return;
  }
  bodyEl.inert = false;
  bodyEl.removeAttribute('aria-hidden');
}
