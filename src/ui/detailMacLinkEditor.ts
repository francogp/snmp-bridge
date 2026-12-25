/**
 * Inline secondary MAC link/unlink editor for endpoint nodes (Wi-Fi 7 MLO / multi-NIC).
 */
import { isEligiblePhysicalMac } from '../shared/deviceIdentity.ts';
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyNode } from '../shared/types.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

const RM_ICON_SIZE = 10;

export type LinkNodeMacHandler = (nodeId: string, mac: string) => Promise<boolean>;
export type UnlinkNodeMacHandler = (nodeId: string, mac: string) => Promise<boolean>;

export function isMacLinkEditing(panel: HTMLElement): boolean {
  const input = panel.querySelector<HTMLInputElement>('.sb-dp-maclink-input');
  return Boolean(
    input && (globalThis.document.activeElement === input || input.dataset.dirty === '1')
  );
}

export function appendMacLinkEditor(
  host: HTMLElement,
  node: TopologyNode,
  onLink?: LinkNodeMacHandler,
  onUnlink?: UnlinkNodeMacHandler
): () => void {
  const wrap = hEl('div', 'sb-dp-maclink-box');
  wrap.appendChild(hEl('div', 'sb-dp-section-label', 'Vincular MAC secundaria'));

  const manualMacs = node.manual_linked_macs ?? [];
  if (manualMacs.length > 0 && onUnlink) {
    const list = hEl('div', 'sb-dp-maclink-list');
    for (const mac of manualMacs) {
      const chip = hEl('span', 'sb-dp-maclink-chip');
      chip.appendChild(hEl('span', 'sb-dp-maclink-val', mac));
      const rm = hEl('button', 'sb-dp-maclink-rm');
      rm.type = 'button';
      rm.appendChild(createFaIconSvg(FA_UI_ICONS.xmark, { size: RM_ICON_SIZE }));
      rm.setAttribute('aria-label', `Desvincular ${mac}`);
      rm.addEventListener('click', () => {
        rm.disabled = true;
        void onUnlink(node.id, mac).finally(() => {
          rm.disabled = false;
        });
      });
      chip.appendChild(rm);
      list.appendChild(chip);
    }
    wrap.appendChild(list);
  }

  let cleanupInput = (): void => {};
  if (onLink) {
    const row = hEl('div', 'sb-dp-maclink-row');
    const input = globalThis.document.createElement('input');
    input.type = 'text';
    input.name = 'sb-dp-maclink';
    input.className = 'sb-dp-maclink-input';
    input.placeholder = '08:B3:39:9C:27:89';
    input.setAttribute('aria-label', 'MAC secundaria');

    const btn = hEl('button', 'sb-btn sb-dp-maclink-btn', 'Vincular');
    btn.type = 'button';

    const errEl = hEl('div', 'sb-dp-maclink-err');
    errEl.setAttribute('role', 'alert');

    const onInput = (): void => {
      input.dataset.dirty = input.value.trim().length > 0 ? '1' : '0';
      errEl.textContent = '';
    };
    const onSubmit = (): void => {
      const norm = normalizeMac(input.value);
      if (!norm || !isEligiblePhysicalMac(norm)) {
        errEl.textContent = 'MAC inválida o virtual';
        return;
      }
      btn.disabled = true;
      errEl.textContent = '';
      void onLink(node.id, norm).then((ok) => {
        btn.disabled = false;
        if (ok) {
          input.value = '';
          input.dataset.dirty = '0';
        }
      });
    };
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        onSubmit();
      }
    };

    input.addEventListener('input', onInput);
    input.addEventListener('keydown', onKeyDown);
    btn.addEventListener('click', onSubmit);
    row.append(input, btn);
    wrap.append(row, errEl);

    cleanupInput = (): void => {
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeyDown);
      btn.removeEventListener('click', onSubmit);
    };
  }

  host.appendChild(wrap);
  return cleanupInput;
}
