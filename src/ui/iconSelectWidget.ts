/**
 * Reusable searchable icon-aware dropdown widget matching `detailPanel.ts`'s
 * canonical `.sb-dp-icon-trigger` / `.sb-dp-icon-menu` / `.sb-dp-icon-opt` styles.
 * Zero `dom-event-leak`: caller MUST call `destroy()`.
 */
import type { DeviceKind } from '../shared/deviceKinds.ts';
import { createFaIconSvg, FA_DEVICE_ICONS, FA_UI_ICONS } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

const ICON_SIZE = 14;
const CARET_SIZE = 10;

export interface IconSelectItem {
  readonly value: string;
  readonly label: string;
  readonly iconKind: DeviceKind | null;
}

export interface IconSelectWidgetOptions {
  readonly items: readonly IconSelectItem[];
  readonly initialValue: string;
  readonly ariaLabel: string;
  readonly searchName: string;
  readonly searchPlaceholder?: string;
  readonly onSelect: (value: string) => void;
}

export interface IconSelectWidgetHandle {
  readonly el: HTMLElement;
  readonly getValue: () => string;
  readonly setValue: (next: string) => void;
  readonly setDisabled: (disabled: boolean) => void;
  readonly destroy: () => void;
}

function normalizeSearch(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replaceAll(/\p{Diacritic}/gu, '');
}

function renderItemIcon(iconKind: DeviceKind | null): SVGElement {
  return iconKind
    ? createFaIconSvg(FA_DEVICE_ICONS[iconKind], { size: ICON_SIZE, ariaHidden: true })
    : createFaIconSvg(FA_UI_ICONS.gear, { size: ICON_SIZE, ariaHidden: true });
}

export function createIconSelectWidget(opts: IconSelectWidgetOptions): IconSelectWidgetHandle {
  const host = hEl('div', 'sb-dp-picker-host');
  const trigger = hEl('button', 'sb-dp-icon-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', opts.ariaLabel);

  const menu = hEl('div', 'sb-dp-icon-menu sb-dp-picker-menu sb-hidden');
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.name = opts.searchName;
  searchInput.className = 'sb-dp-icon-search';
  searchInput.placeholder = opts.searchPlaceholder ?? 'Buscar…';
  searchInput.setAttribute('aria-label', `Filtrar ${opts.ariaLabel.toLowerCase()}`);
  searchInput.autocomplete = 'off';

  const list = hEl('div', 'sb-dp-icon-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', opts.ariaLabel);

  const emptyEl = hEl('div', 'sb-dp-icon-empty sb-hidden', 'Sin coincidencias');
  emptyEl.setAttribute('role', 'status');
  emptyEl.setAttribute('aria-live', 'polite');
  menu.append(searchInput, list, emptyEl);

  const itemByValue = new Map<string, IconSelectItem>();
  const optionButtons: HTMLButtonElement[] = [];
  for (const item of opts.items) {
    itemByValue.set(item.value, item);
    const btn = hEl('button', 'sb-dp-icon-opt');
    btn.type = 'button';
    btn.dataset.value = item.value;
    btn.setAttribute('role', 'option');
    btn.append(renderItemIcon(item.iconKind), globalThis.document.createTextNode(item.label));
    optionButtons.push(btn);
    list.appendChild(btn);
  }

  let currentValue = opts.initialValue;
  const fallbackItem = opts.items[0] ?? { value: '', label: '—', iconKind: null };

  const renderTrigger = (): void => {
    const active = itemByValue.get(currentValue) ?? fallbackItem;
    trigger.replaceChildren();
    const left = hEl('span', 'sb-dp-icon-trigger-left');
    left.append(renderItemIcon(active.iconKind), globalThis.document.createTextNode(active.label));
    trigger.append(left, createFaIconSvg(FA_UI_ICONS.caretDown, { size: CARET_SIZE }));
  };

  const syncSelected = (): void => {
    for (const btn of optionButtons) {
      const selected = (btn.dataset.value ?? '') === currentValue;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.classList.toggle('sb-selected', selected);
    }
  };

  const applyFilter = (raw: string): void => {
    const q = normalizeSearch(raw.trim());
    let count = 0;
    for (const btn of optionButtons) {
      const match = q === '' || normalizeSearch(btn.textContent ?? '').includes(q);
      btn.classList.toggle('sb-hidden', !match);
      if (match) count += 1;
    }
    emptyEl.classList.toggle('sb-hidden', count > 0);
  };

  const setOpen = (open: boolean): void => {
    menu.classList.toggle('sb-hidden', !open);
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      searchInput.value = '';
      applyFilter('');
      searchInput.focus();
    }
  };

  const onTriggerClick: EventListener = () => {
    if (trigger.disabled) return;
    setOpen(menu.classList.contains('sb-hidden'));
  };
  const onSearchInput: EventListener = () => {
    applyFilter(searchInput.value);
  };
  const onMenuClick: EventListener = (ev) => {
    const target = ev.target instanceof globalThis.Element ? ev.target.closest('button') : null;
    if (!target || !menu.contains(target)) return;
    const next = target.dataset.value ?? '';
    setOpen(false);
    if (next === currentValue) return;
    currentValue = next;
    renderTrigger();
    syncSelected();
    opts.onSelect(next);
  };
  const onKeyDown: EventListener = (ev) => {
    if (!('key' in ev) || typeof ev.key !== 'string') return;
    if (ev.key === 'Escape' && !menu.classList.contains('sb-hidden')) {
      ev.stopPropagation();
      setOpen(false);
      trigger.focus();
    } else if (ev.key === 'Enter' && ev.target === searchInput) {
      ev.preventDefault();
      const firstVisible = optionButtons.find((b) => !b.classList.contains('sb-hidden'));
      firstVisible?.click();
    }
  };
  const onDocClick: EventListener = (ev) => {
    if (menu.classList.contains('sb-hidden')) return;
    const target = ev.target instanceof globalThis.Node ? ev.target : null;
    if (target && !host.contains(target)) setOpen(false);
  };

  trigger.addEventListener('click', onTriggerClick);
  searchInput.addEventListener('input', onSearchInput);
  menu.addEventListener('click', onMenuClick);
  host.addEventListener('keydown', onKeyDown);
  globalThis.document.addEventListener('click', onDocClick);

  renderTrigger();
  syncSelected();
  host.append(trigger, menu);

  return {
    el: host,
    getValue: () => currentValue,
    setValue: (next: string) => {
      currentValue = next;
      renderTrigger();
      syncSelected();
    },
    setDisabled: (disabled: boolean) => {
      trigger.disabled = disabled;
      if (disabled) setOpen(false);
    },
    destroy: () => {
      trigger.removeEventListener('click', onTriggerClick);
      searchInput.removeEventListener('input', onSearchInput);
      menu.removeEventListener('click', onMenuClick);
      host.removeEventListener('keydown', onKeyDown);
      globalThis.document.removeEventListener('click', onDocClick);
      host.remove();
    }
  };
}
