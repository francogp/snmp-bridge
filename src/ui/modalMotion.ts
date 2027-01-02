/**
 * Shared reduced-motion media query helper and common dialog footer builder
 * for UI modals.
 */
import { hEl } from './svgDom.ts';

export function isReducedMotionPreferred(): boolean {
  if (typeof globalThis.matchMedia !== 'function') return false;
  return globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function createDialogErrorAndActions(opts: {
  readonly confirmLabel: string;
  readonly confirmClass: string;
  readonly confirmType: 'button' | 'submit';
}): {
  readonly errEl: HTMLParagraphElement;
  readonly actions: HTMLDivElement;
  readonly cancelBtn: HTMLButtonElement;
  readonly confirmBtn: HTMLButtonElement;
} {
  const errEl = hEl('p', 'sb-settings-env-note', '');
  errEl.hidden = true;
  const actions = hEl('div', 'sb-wol-actions');
  const cancelBtn = hEl('button', 'sb-btn', 'Cancelar');
  cancelBtn.type = 'button';
  const confirmBtn = hEl('button', opts.confirmClass, opts.confirmLabel);
  confirmBtn.type = opts.confirmType;
  actions.append(cancelBtn, confirmBtn);
  return { errEl, actions, cancelBtn, confirmBtn };
}
