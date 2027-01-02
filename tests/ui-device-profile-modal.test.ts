// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import { openDeviceProfileModal } from '../src/ui/deviceProfileModal.ts';

describe('deviceProfileModal protocol cards and live selection counter', () => {
  it('renders interactive protocol cards, toggles is-checked, and updates selection count badge', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    // jsdom lacks HTMLDialogElement.showModal/close by default
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
        this.removeAttribute('open');
      };
    }

    openDeviceProfileModal({
      root,
      existing: null,
      onSubmit: vi.fn(async () => {})
    });

    const dialog = root.querySelector('dialog');
    expect(dialog).not.toBeNull();
    const countBadge = root.querySelector('.sb-dp-proto-count');
    expect(countBadge?.textContent).toBe('Sin monitoreo');
    expect(countBadge?.classList.contains('is-active')).toBe(false);

    const options = [...root.querySelectorAll<HTMLLabelElement>('.sb-dp-proto-option')];
    expect(options.length).toBeGreaterThanOrEqual(8);

    const firstCb = options[0]?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const secondCb = options[1]?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(firstCb).not.toBeNull();
    expect(secondCb).not.toBeNull();

    firstCb!.checked = true;
    firstCb!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(options[0]?.classList.contains('is-checked')).toBe(true);
    expect(countBadge?.textContent).toBe('1 seleccionado');
    expect(countBadge?.classList.contains('is-active')).toBe(true);

    secondCb!.checked = true;
    secondCb!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(options[1]?.classList.contains('is-checked')).toBe(true);
    expect(countBadge?.textContent).toBe('2 seleccionados');

    const cancelBtn = [...root.querySelectorAll('button')].find(
      (b) => b.textContent === 'Cancelar'
    );
    cancelBtn?.click();
    root.remove();
  });
});
