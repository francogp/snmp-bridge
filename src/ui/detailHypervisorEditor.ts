/**
 * Inline hypervisor and VM notes editor section for the topology detail panel.
 */
import type { TopologyNode } from '../shared/types.ts';
import { hEl } from './svgDom.ts';

export type SaveHypervisorHandler = (
  nodeId: string,
  hypervisorName: string | null,
  notes: string | null
) => Promise<boolean>;

const MAX_HV_LEN = 128;

export function isHypervisorEditing(panel: HTMLElement): boolean {
  const inputs = panel.querySelectorAll<HTMLInputElement>('.sb-dp-hv-input');
  for (const input of inputs) {
    if (globalThis.document.activeElement === input || input.dataset.dirty === '1') {
      return true;
    }
  }
  return false;
}

export function appendHypervisorEditor(
  panel: HTMLElement,
  node: TopologyNode,
  onSave: SaveHypervisorHandler
): () => void {
  const wrap = hEl('div', 'sb-dp-alias sb-dp-hv');
  const heading = hEl('div', 'sb-dp-k', 'Hipervisor / Notas VM');
  const hvInput = globalThis.document.createElement('input');
  hvInput.type = 'text';
  hvInput.name = 'sb-dp-hv-name';
  hvInput.className = 'sb-dp-alias-input sb-dp-hv-input';
  hvInput.placeholder = 'Host físico (ej. ESXi-DC-01)';
  hvInput.maxLength = MAX_HV_LEN;
  hvInput.value = node.hypervisor_name ?? '';
  hvInput.setAttribute('aria-label', 'Hipervisor o host físico');

  const notesInput = globalThis.document.createElement('input');
  notesInput.type = 'text';
  notesInput.name = 'sb-dp-hv-notes';
  notesInput.className = 'sb-dp-alias-input sb-dp-hv-input';
  notesInput.placeholder = 'Notas VM (ej. vDS / vmnic1)';
  notesInput.maxLength = MAX_HV_LEN;
  notesInput.value = node.vm_notes ?? '';
  notesInput.setAttribute('aria-label', 'Notas de virtualización');

  const row = hEl('div', 'sb-dp-alias-row sb-dp-hv-actions');
  const saveBtn = hEl('button', 'sb-dp-alias-btn', 'Guardar');
  saveBtn.type = 'button';
  saveBtn.disabled = true;

  const markDirty = (): void => {
    const hvChanged = hvInput.value.trim() !== (node.hypervisor_name ?? '');
    const notesChanged = notesInput.value.trim() !== (node.vm_notes ?? '');
    const dirty = hvChanged || notesChanged;
    hvInput.dataset.dirty = dirty ? '1' : '0';
    notesInput.dataset.dirty = dirty ? '1' : '0';
    saveBtn.disabled = !dirty;
  };

  const handleSave = async (): Promise<void> => {
    const hv = hvInput.value.trim() || null;
    const notes = notesInput.value.trim() || null;
    saveBtn.disabled = true;
    const ok = await onSave(node.id, hv, notes);
    if (ok) {
      hvInput.dataset.dirty = '0';
      notesInput.dataset.dirty = '0';
    } else {
      saveBtn.disabled = false;
    }
  };

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (saveBtn.disabled) return;
      void handleSave();
    }
  };

  const onSaveClick = (): void => {
    void handleSave();
  };

  hvInput.addEventListener('input', markDirty);
  notesInput.addEventListener('input', markDirty);
  hvInput.addEventListener('keydown', onKey);
  notesInput.addEventListener('keydown', onKey);
  saveBtn.addEventListener('click', onSaveClick);

  row.appendChild(saveBtn);
  wrap.appendChild(heading);
  wrap.appendChild(hvInput);
  wrap.appendChild(notesInput);
  wrap.appendChild(row);
  panel.appendChild(wrap);

  return () => {
    hvInput.removeEventListener('input', markDirty);
    notesInput.removeEventListener('input', markDirty);
    hvInput.removeEventListener('keydown', onKey);
    notesInput.removeEventListener('keydown', onKey);
    saveBtn.removeEventListener('click', onSaveClick);
  };
}
