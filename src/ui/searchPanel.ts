/**
 * Floating topology node search/filter bar placed above the color legend (Option A).
 */
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export interface SearchPanelOptions {
  readonly onQueryChange: (query: string) => void;
  readonly onNavigate: (delta: -1 | 1) => void;
}

export interface SearchPanelHandle {
  readonly element: HTMLElement;
  readonly getQuery: () => string;
  readonly setMatchState: (activeIndex: number, total: number) => void;
  readonly clear: () => void;
  readonly destroy: () => void;
}

const ICON_SIZE = 11;

export function createSearchPanel(options: SearchPanelOptions): SearchPanelHandle {
  const wrapper = hEl('div', 'sb-search');
  wrapper.setAttribute('role', 'search');
  wrapper.setAttribute('aria-label', 'Buscar nodos en la topología');
  wrapper.setAttribute('data-no-pan', '1');

  const icon = hEl('span', 'sb-search-icon');
  icon.setAttribute('aria-hidden', 'true');
  icon.appendChild(createFaIconSvg(FA_UI_ICONS.search, { size: ICON_SIZE }));

  const input = hEl('input', 'sb-search-input');
  input.name = 'sb-node-search';
  input.type = 'search';
  input.placeholder = 'Buscar IP, MAC, nombre...';
  input.autocomplete = 'off';
  input.setAttribute('aria-label', 'Buscar por IP, MAC o nombre');

  const count = hEl('span', 'sb-search-count');
  count.setAttribute('aria-live', 'polite');

  const prevBtn = hEl('button', 'sb-search-btn sb-search-prev');
  prevBtn.type = 'button';
  prevBtn.disabled = true;
  prevBtn.title = 'Coincidencia anterior (Shift+Enter)';
  prevBtn.setAttribute('aria-label', 'Coincidencia anterior');
  prevBtn.appendChild(createFaIconSvg(FA_UI_ICONS.chevronLeft, { size: ICON_SIZE }));

  const nextBtn = hEl('button', 'sb-search-btn sb-search-next');
  nextBtn.type = 'button';
  nextBtn.disabled = true;
  nextBtn.title = 'Coincidencia siguiente (Enter)';
  nextBtn.setAttribute('aria-label', 'Coincidencia siguiente');
  nextBtn.appendChild(createFaIconSvg(FA_UI_ICONS.chevronRight, { size: ICON_SIZE }));

  const clearBtn = hEl('button', 'sb-search-btn sb-search-clear');
  clearBtn.type = 'button';
  clearBtn.hidden = true;
  clearBtn.title = 'Limpiar búsqueda (Esc)';
  clearBtn.setAttribute('aria-label', 'Limpiar búsqueda');
  clearBtn.appendChild(createFaIconSvg(FA_UI_ICONS.xmark, { size: ICON_SIZE }));

  wrapper.append(icon, input, count, prevBtn, nextBtn, clearBtn);

  const syncClearVisibility = (): void => {
    clearBtn.hidden = input.value.length === 0;
  };

  const setMatchState = (activeIndex: number, total: number): void => {
    const hasQuery = input.value.trim().length > 0;
    if (!hasQuery) {
      count.textContent = '';
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    count.textContent = total > 0 && activeIndex >= 0 ? `${activeIndex + 1}/${total}` : '0/0';
    prevBtn.disabled = total === 0;
    nextBtn.disabled = total === 0;
  };

  const clear = (): void => {
    if (input.value === '') return;
    input.value = '';
    syncClearVisibility();
    setMatchState(-1, 0);
    options.onQueryChange('');
  };

  const onInput = (): void => {
    syncClearVisibility();
    options.onQueryChange(input.value);
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (!prevBtn.disabled) options.onNavigate(ev.shiftKey ? -1 : 1);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      clear();
    }
  };
  const onPrev = (): void => options.onNavigate(-1);
  const onNext = (): void => options.onNavigate(1);
  const onClear = (): void => {
    clear();
    input.focus();
  };

  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKeyDown);
  prevBtn.addEventListener('click', onPrev);
  nextBtn.addEventListener('click', onNext);
  clearBtn.addEventListener('click', onClear);

  return {
    element: wrapper,
    getQuery: () => input.value,
    setMatchState,
    clear,
    destroy: () => {
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeyDown);
      prevBtn.removeEventListener('click', onPrev);
      nextBtn.removeEventListener('click', onNext);
      clearBtn.removeEventListener('click', onClear);
    }
  };
}
