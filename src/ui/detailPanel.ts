/**
 * Side detail panel DOM renderer (XSS-safe via textContent).
 */
import {
  DEVICE_KIND_LABELS_ES,
  DEVICE_KINDS,
  type DeviceKind,
  isDeviceKind
} from '../shared/deviceKinds.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { buildNodeFields } from './detailFields.ts';
import {
  appendHypervisorEditor,
  isHypervisorEditing,
  type SaveHypervisorHandler
} from './detailHypervisorEditor.ts';
import { appendDetailSections } from './detailTables.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  FA_UI_ICONS,
  resolveDeviceKind
} from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export type ToggleCriticalHandler = (nodeId: string, critical: boolean) => Promise<boolean>;
export type ToggleIgnoreAlertsHandler = (nodeId: string, ignoreAlerts: boolean) => Promise<boolean>;
export type SaveAliasHandler = (nodeId: string, alias: string | null) => Promise<boolean>;
export type SaveIconKindHandler = (nodeId: string, iconKind: DeviceKind | null) => Promise<boolean>;

const panelCleanups = new WeakMap<HTMLElement, () => void>();
const MAX_ALIAS_LEN = 128;
const PIN_RADIO_ICON_SIZE = 12;

export function destroyDetailPanel(panel: HTMLElement): void {
  panelCleanups.get(panel)?.();
  panelCleanups.delete(panel);
}

export function isDetailAliasEditing(panel: HTMLElement): boolean {
  const input = panel.querySelector<HTMLInputElement>('.sb-dp-alias-input');
  if (input && (globalThis.document.activeElement === input || input.dataset.dirty === '1')) {
    return true;
  }
  const iconMenu = panel.querySelector<HTMLElement>('.sb-dp-icon-menu');
  if (iconMenu && !iconMenu.classList.contains('sb-hidden')) return true;
  return isHypervisorEditing(panel);
}

function appendIdentityChips(headText: HTMLElement, node: TopologyNode): void {
  const custom = node.custom_name?.trim() || '';
  const real = node.real_name?.trim() || '';
  const alias = node.alias?.trim() || '';
  const chips: Array<{ cls: string; text: string }> = [];
  if (custom)
    chips.push({ cls: 'sb-dp-name-chip sb-dp-name-custom', text: `Personalizado: ${custom}` });
  if (real && real !== custom) chips.push({ cls: 'sb-dp-name-chip', text: `Real: ${real}` });
  if (alias && alias !== custom && alias !== real) {
    chips.push({ cls: 'sb-dp-name-chip', text: `Alias: ${alias}` });
  }
  if (chips.length === 0) return;
  const stack = hEl('div', 'sb-dp-names');
  for (const c of chips) stack.appendChild(hEl('span', c.cls, c.text));
  headText.appendChild(stack);
}

function appendAliasEditor(
  panel: HTMLElement,
  node: TopologyNode,
  onSaveAlias: SaveAliasHandler
): () => void {
  const form = globalThis.document.createElement('form');
  form.className = 'sb-dp-alias';
  const label = hEl('label', 'sb-dp-alias-label', 'Nombre personalizado');
  const row = hEl('div', 'sb-dp-alias-row');
  const input = globalThis.document.createElement('input');
  input.type = 'text';
  input.className = 'sb-dp-alias-input';
  input.maxLength = MAX_ALIAS_LEN;
  const initialVal = node.custom_name?.trim() ?? '';
  input.value = initialVal;
  input.placeholder = node.real_name?.trim() || node.alias?.trim() || node.name;
  label.appendChild(input);

  const saveBtn = hEl('button', 'sb-dp-alias-btn sb-dp-alias-save', 'Guardar');
  saveBtn.type = 'submit';
  const clearBtn = node.custom_name?.trim()
    ? hEl('button', 'sb-dp-alias-btn sb-dp-alias-clear', 'Limpiar')
    : null;
  if (clearBtn) clearBtn.type = 'button';

  const errEl = hEl('div', 'sb-dp-error');
  errEl.setAttribute('role', 'alert');
  errEl.setAttribute('aria-live', 'polite');

  const setBusy = (busy: boolean): void => {
    input.disabled = busy;
    saveBtn.disabled = busy;
    if (clearBtn) clearBtn.disabled = busy;
  };

  const runSave = (nextVal: string | null): void => {
    errEl.textContent = '';
    setBusy(true);
    void onSaveAlias(node.id, nextVal)
      .then((ok) => {
        if (ok) {
          input.dataset.dirty = '0';
        } else {
          errEl.textContent = 'No se pudo guardar el nombre personalizado.';
        }
      })
      .catch(() => {
        errEl.textContent = 'Error de conexión al guardar el nombre personalizado.';
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const onInput = (): void => {
    input.dataset.dirty = input.value.trim() !== initialVal ? '1' : '0';
  };
  const onSubmit = (ev: Event): void => {
    ev.preventDefault();
    const trimmed = input.value.trim();
    runSave(trimmed.length > 0 ? trimmed : null);
  };
  const onClear = (): void => {
    runSave(null);
  };

  input.addEventListener('input', onInput);
  form.addEventListener('submit', onSubmit);
  clearBtn?.addEventListener('click', onClear);

  row.append(input, saveBtn);
  if (clearBtn) row.appendChild(clearBtn);
  form.append(label, row, errEl);
  panel.appendChild(form);

  return () => {
    input.removeEventListener('input', onInput);
    form.removeEventListener('submit', onSubmit);
    clearBtn?.removeEventListener('click', onClear);
  };
}

type AlertMode = 'normal' | 'critical' | 'ignore';

let alertModeSeq = 0;

function resolveInitialAlertMode(node: TopologyNode): AlertMode {
  if (node.ignore_alerts) return 'ignore';
  if (node.critical) return 'critical';
  return 'normal';
}

function appendAlertModeSelector(
  panel: HTMLElement,
  node: TopologyNode,
  onToggleCritical?: ToggleCriticalHandler,
  onToggleIgnoreAlerts?: ToggleIgnoreAlertsHandler
): () => void {
  alertModeSeq += 1;
  const groupName = `sb-alert-mode-${String(alertModeSeq)}`;

  const fieldset = globalThis.document.createElement('fieldset');
  fieldset.className = 'sb-dp-alert-mode';
  const legend = globalThis.document.createElement('legend');
  legend.className = 'sb-dp-alert-mode-legend';
  legend.textContent = 'Modo de alertas';
  fieldset.appendChild(legend);

  const list = hEl('div', 'sb-dp-alert-mode-list');
  const options: Array<{ value: AlertMode; label: string; enabled: boolean }> = [
    { value: 'normal', label: 'Normal', enabled: true },
    {
      value: 'critical',
      label: ' Crítico (alertar si queda offline)',
      enabled: Boolean(onToggleCritical)
    },
    {
      value: 'ignore',
      label: 'Ignorar alarmas (sin alertas)',
      enabled: Boolean(onToggleIgnoreAlerts)
    }
  ];

  let currentMode: AlertMode = resolveInitialAlertMode(node);
  const radios: HTMLInputElement[] = [];

  const setCheckedMode = (mode: AlertMode): void => {
    for (const r of radios) r.checked = r.value === mode;
  };
  const setDisabledAll = (busy: boolean): void => {
    for (const r of radios) {
      const opt = options.find((o) => o.value === r.value);
      r.disabled = busy || !opt?.enabled;
    }
  };

  for (const opt of options) {
    if (!opt.enabled && opt.value !== 'normal') continue;
    const label = hEl('label', 'sb-dp-alert-mode-opt');
    const radio = globalThis.document.createElement('input');
    radio.type = 'radio';
    radio.name = groupName;
    radio.value = opt.value;
    radio.checked = opt.value === currentMode;
    radio.disabled = !opt.enabled;
    radios.push(radio);
    if (opt.value === 'critical') {
      label.append(
        radio,
        createFaIconSvg(FA_ALERT_ICONS.pin, { size: PIN_RADIO_ICON_SIZE, fill: '#f59e0b' }),
        globalThis.document.createTextNode(opt.label)
      );
    } else {
      label.append(radio, globalThis.document.createTextNode(opt.label));
    }
    list.appendChild(label);
  }
  fieldset.appendChild(list);

  if (node.type === 'hub' || node.type === 'wan') {
    fieldset.appendChild(
      hEl(
        'div',
        'sb-dp-alert-mode-hint',
        node.type === 'hub'
          ? 'Nota: los hubs posicionales desaparecen si queda ≤ 1 MAC en el puerto.'
          : 'Nota: las interfaces WAN backup en reposo reportan estado down.'
      )
    );
  }

  const errEl = hEl('div', 'sb-dp-error');
  errEl.setAttribute('role', 'alert');
  errEl.setAttribute('aria-live', 'polite');
  fieldset.appendChild(errEl);

  const runTransition = async (next: AlertMode): Promise<boolean> => {
    if (next === 'critical') return onToggleCritical ? onToggleCritical(node.id, true) : false;
    if (next === 'ignore')
      return onToggleIgnoreAlerts ? onToggleIgnoreAlerts(node.id, true) : false;
    if (currentMode === 'critical' && onToggleCritical) {
      return onToggleCritical(node.id, false);
    }
    if (currentMode === 'ignore' && onToggleIgnoreAlerts) {
      return onToggleIgnoreAlerts(node.id, false);
    }
    return true;
  };

  const onChange = (ev: Event): void => {
    const target = ev.target;
    if (!(target instanceof globalThis.HTMLInputElement) || target.type !== 'radio') return;
    const next = target.value as AlertMode;
    if (next === currentMode) return;
    const prevMode = currentMode;
    errEl.textContent = '';
    setDisabledAll(true);
    void runTransition(next)
      .then((ok) => {
        if (ok) {
          currentMode = next;
        } else {
          setCheckedMode(prevMode);
          errEl.textContent = 'No se pudo guardar el modo de alertas.';
        }
      })
      .catch(() => {
        setCheckedMode(prevMode);
        errEl.textContent = 'Error de conexión al guardar el modo de alertas.';
      })
      .finally(() => {
        setDisabledAll(false);
      });
  };
  fieldset.addEventListener('change', onChange);
  panel.appendChild(fieldset);
  return () => fieldset.removeEventListener('change', onChange);
}

const ICON_PICKER_SIZE = 14;
const ICON_PICKER_CARET_SIZE = 10;

function appendIconKindSelector(
  panel: HTMLElement,
  node: TopologyNode,
  onSaveIconKind: SaveIconKindHandler
): () => void {
  const wrap = hEl('div', 'sb-dp-icon-wrap');
  const label = hEl('div', 'sb-dp-alias-label', 'Tipo de ícono');
  const autoKind = resolveDeviceKind({ ...node, icon_kind: null });

  const trigger = hEl('button', 'sb-dp-icon-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', 'Tipo de ícono');

  const menu = hEl('div', 'sb-dp-icon-menu sb-hidden');
  const searchInput = hEl('input', 'sb-dp-icon-search');
  searchInput.type = 'search';
  searchInput.placeholder = 'Buscar tipo...';
  searchInput.setAttribute('aria-label', 'Filtrar tipos de ícono');
  searchInput.autocomplete = 'off';

  const list = hEl('div', 'sb-dp-icon-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Opciones de tipo de ícono');

  const emptyEl = hEl('div', 'sb-dp-icon-empty sb-hidden', 'Sin coincidencias');
  emptyEl.setAttribute('role', 'status');
  emptyEl.setAttribute('aria-live', 'polite');
  menu.append(searchInput, list, emptyEl);

  let currentValue = node.icon_kind && isDeviceKind(node.icon_kind) ? node.icon_kind : '';
  const optionButtons: HTMLButtonElement[] = [];

  const normalizeSearch = (text: string): string =>
    text
      .toLowerCase()
      .normalize('NFD')
      .replaceAll(/\p{Diacritic}/gu, '');

  const applyFilter = (rawQuery: string): void => {
    const query = normalizeSearch(rawQuery.trim());
    let visibleCount = 0;
    for (const btn of optionButtons) {
      const haystack = normalizeSearch(btn.textContent ?? '');
      const match = query === '' || haystack.includes(query);
      btn.classList.toggle('sb-hidden', !match);
      if (match) visibleCount += 1;
    }
    emptyEl.classList.toggle('sb-hidden', visibleCount > 0);
  };

  const renderTriggerContent = (): void => {
    const activeKind: DeviceKind = isDeviceKind(currentValue) ? currentValue : autoKind;
    const text = isDeviceKind(currentValue)
      ? DEVICE_KIND_LABELS_ES[currentValue]
      : `Automático (${DEVICE_KIND_LABELS_ES[autoKind]})`;
    trigger.textContent = '';
    const left = hEl('span', 'sb-dp-icon-trigger-left');
    left.append(
      createFaIconSvg(FA_DEVICE_ICONS[activeKind], { size: ICON_PICKER_SIZE }),
      globalThis.document.createTextNode(text)
    );
    trigger.append(left, createFaIconSvg(FA_UI_ICONS.caretDown, { size: ICON_PICKER_CARET_SIZE }));
  };

  const syncOptionStates = (): void => {
    for (const btn of optionButtons) {
      const selected = (btn.dataset.value ?? '') === currentValue;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.classList.toggle('sb-selected', selected);
    }
  };

  const setOpen = (open: boolean, initialChar = ''): void => {
    menu.classList.toggle('sb-hidden', !open);
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    searchInput.value = open ? initialChar : '';
    applyFilter(searchInput.value);
    if (open) searchInput.focus();
  };

  const makeOption = (value: string, kind: DeviceKind, text: string): HTMLButtonElement => {
    const btn = hEl('button', 'sb-dp-icon-opt');
    btn.type = 'button';
    btn.dataset.value = value;
    btn.setAttribute('role', 'option');
    btn.append(
      createFaIconSvg(FA_DEVICE_ICONS[kind], { size: ICON_PICKER_SIZE }),
      globalThis.document.createTextNode(text)
    );
    optionButtons.push(btn);
    list.appendChild(btn);
    return btn;
  };

  makeOption('', autoKind, `Automático (${DEVICE_KIND_LABELS_ES[autoKind]})`);
  for (const kind of DEVICE_KINDS) {
    makeOption(kind, kind, DEVICE_KIND_LABELS_ES[kind]);
  }
  renderTriggerContent();
  syncOptionStates();

  const errEl = hEl('div', 'sb-dp-error');
  errEl.setAttribute('role', 'alert');
  errEl.setAttribute('aria-live', 'polite');

  const onTriggerClick = (): void => {
    setOpen(menu.classList.contains('sb-hidden'));
  };

  const onMenuClick = (ev: Event): void => {
    const target = ev.target instanceof globalThis.Element ? ev.target.closest('button') : null;
    if (!target || !menu.contains(target)) return;
    const nextRaw = target.dataset.value ?? '';
    setOpen(false);
    if (nextRaw === currentValue) return;
    const nextKind: DeviceKind | null =
      nextRaw === '' ? null : isDeviceKind(nextRaw) ? nextRaw : null;
    const prevValue = currentValue;
    errEl.textContent = '';
    trigger.disabled = true;
    currentValue = nextRaw;
    renderTriggerContent();
    syncOptionStates();
    void onSaveIconKind(node.id, nextKind)
      .then((ok) => {
        if (!ok) {
          currentValue = prevValue;
          renderTriggerContent();
          syncOptionStates();
          errEl.textContent = 'No se pudo guardar el tipo de ícono.';
        }
      })
      .catch(() => {
        currentValue = prevValue;
        renderTriggerContent();
        syncOptionStates();
        errEl.textContent = 'Error de conexión al guardar el tipo de ícono.';
      })
      .finally(() => {
        trigger.disabled = false;
      });
  };

  const onDocClick = (ev: Event): void => {
    if (ev.target instanceof globalThis.Node && !wrap.contains(ev.target)) {
      setOpen(false);
    }
  };

  const onSearchInput = (): void => {
    applyFilter(searchInput.value);
  };

  const onTriggerKeyDown = (ev: Event): void => {
    if (!('key' in ev) || typeof ev.key !== 'string') return;
    if ('ctrlKey' in ev && ev.ctrlKey) return;
    if ('metaKey' in ev && ev.metaKey) return;
    if ('altKey' in ev && ev.altKey) return;
    if (ev.key.length === 1 && ev.key.trim().length > 0 && menu.classList.contains('sb-hidden')) {
      ev.preventDefault();
      setOpen(true, ev.key);
    }
  };

  const onKeyDown = (ev: Event): void => {
    if (!('key' in ev) || typeof ev.key !== 'string') return;
    if (ev.key === 'Escape') {
      setOpen(false);
      trigger.focus();
      return;
    }
    if (ev.key === 'Enter' && ev.target === searchInput) {
      ev.preventDefault();
      const firstVisible = optionButtons.find((b) => !b.classList.contains('sb-hidden'));
      firstVisible?.click();
    }
  };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeyDown);
  searchInput.addEventListener('input', onSearchInput);
  menu.addEventListener('click', onMenuClick);
  wrap.addEventListener('keydown', onKeyDown);
  globalThis.document.addEventListener('click', onDocClick);

  wrap.append(label, trigger, menu, errEl);
  panel.appendChild(wrap);
  return () => {
    trigger.removeEventListener('click', onTriggerClick);
    trigger.removeEventListener('keydown', onTriggerKeyDown);
    searchInput.removeEventListener('input', onSearchInput);
    menu.removeEventListener('click', onMenuClick);
    wrap.removeEventListener('keydown', onKeyDown);
    globalThis.document.removeEventListener('click', onDocClick);
  };
}

export type DeleteNodeHandler = (nodeId: string) => Promise<boolean>;

function appendDeleteSection(
  panel: HTMLElement,
  node: TopologyNode,
  onDeleteNode: DeleteNodeHandler,
  onClose: () => void,
  runCleanups: () => void
): () => void {
  const wrap = hEl('div', 'sb-dp-delete-wrap');
  const triggerBtn = hEl('button', 'sb-dp-danger', 'Eliminar nodo');
  triggerBtn.type = 'button';
  const errEl = hEl('div', 'sb-dp-error');
  errEl.setAttribute('role', 'alert');

  let disposed = false;
  let activeDialog: HTMLElement | null = null;
  const closeDialog = (): void => {
    if (activeDialog) {
      activeDialog.remove();
      activeDialog = null;
      if (!disposed) triggerBtn.focus();
    }
  };

  const onTriggerClick = (): void => {
    if (activeDialog || disposed) return;
    const dialog = hEl('div', 'sb-confirm-dialog');
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.appendChild(
      hEl(
        'div',
        'sb-confirm-msg',
        `¿Seguro que querés eliminar "${node.name}"? Si el equipo sigue conectado, volverá a aparecer en el próximo escaneo.`
      )
    );
    const actions = hEl('div', 'sb-confirm-actions');
    const cancelBtn = hEl('button', 'sb-confirm-cancel', 'Cancelar');
    cancelBtn.type = 'button';
    const confirmBtn = hEl('button', 'sb-confirm-delete', 'Eliminar');
    confirmBtn.type = 'button';
    cancelBtn.addEventListener('click', closeDialog);
    confirmBtn.addEventListener('click', () => {
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      errEl.textContent = '';
      void onDeleteNode(node.id)
        .then((ok) => {
          if (disposed) return;
          if (ok) {
            closeDialog();
            runCleanups();
            onClose();
          } else {
            errEl.textContent = 'No se pudo eliminar el nodo.';
            closeDialog();
          }
        })
        .catch(() => {
          if (disposed) return;
          errEl.textContent = 'Error de conexión al eliminar el nodo.';
          closeDialog();
        });
    });
    dialog.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closeDialog();
      }
    });
    actions.append(cancelBtn, confirmBtn);
    dialog.appendChild(actions);
    wrap.appendChild(dialog);
    activeDialog = dialog;
    cancelBtn.focus();
  };

  triggerBtn.addEventListener('click', onTriggerClick);
  wrap.append(triggerBtn, errEl);
  panel.appendChild(wrap);
  return () => {
    disposed = true;
    triggerBtn.removeEventListener('click', onTriggerClick);
    if (activeDialog) activeDialog.remove();
  };
}

export function renderDetailPanel(
  panel: HTMLElement,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  onClose: () => void,
  onToggleCritical?: ToggleCriticalHandler,
  onSaveAlias?: SaveAliasHandler,
  onToggleIgnoreAlerts?: ToggleIgnoreAlertsHandler,
  onSaveIconKind?: SaveIconKindHandler,
  onDeleteNode?: DeleteNodeHandler,
  onSaveHypervisor?: SaveHypervisorHandler
): void {
  panelCleanups.get(panel)?.();
  panelCleanups.delete(panel);
  panel.textContent = '';
  const head = hEl('div', 'sb-dp-head');
  const headText = hEl('div', 'sb-dp-head-text');
  const titleText = node.name.trim().length > 0 ? node.name : node.id;
  if (titleText.trim().length === 0) {
    throw new Error('Topology node is missing required identifier');
  }
  headText.appendChild(hEl('div', 'sb-dp-title', titleText));
  appendIdentityChips(headText, node);
  head.appendChild(headText);
  const closeBtn = hEl('button', 'sb-dp-close');
  closeBtn.type = 'button';
  closeBtn.appendChild(createFaIconSvg(FA_UI_ICONS.xmark, { size: PIN_RADIO_ICON_SIZE }));
  closeBtn.setAttribute('aria-label', 'Cerrar detalle');
  head.appendChild(closeBtn);
  panel.appendChild(head);

  const cleanups: Array<() => void> = [];
  if (onToggleCritical || onToggleIgnoreAlerts) {
    cleanups.push(appendAlertModeSelector(panel, node, onToggleCritical, onToggleIgnoreAlerts));
  }
  if (onSaveAlias) cleanups.push(appendAliasEditor(panel, node, onSaveAlias));
  if (onSaveHypervisor && node.type === 'host') {
    cleanups.push(appendHypervisorEditor(panel, node, onSaveHypervisor));
  }
  if (onSaveIconKind) cleanups.push(appendIconKindSelector(panel, node, onSaveIconKind));
  const runCleanups = (): void => {
    for (const fn of cleanups) fn();
    panelCleanups.delete(panel);
  };
  panelCleanups.set(panel, runCleanups);

  closeBtn.addEventListener(
    'click',
    () => {
      runCleanups();
      onClose();
    },
    { once: true }
  );

  const kv = hEl('div', 'sb-dp-kv');
  for (const f of buildNodeFields(node, linkInfo)) {
    if (f.k === 'Nombre') continue;
    kv.appendChild(hEl('div', 'sb-dp-k', f.k));
    kv.appendChild(hEl('div', 'sb-dp-v', f.v));
  }
  panel.appendChild(kv);
  appendDetailSections(panel, node);
  if (onDeleteNode) {
    cleanups.push(appendDeleteSection(panel, node, onDeleteNode, onClose, runCleanups));
  }
  panel.style.display = 'block';
}
