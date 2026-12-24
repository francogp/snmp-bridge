/**
 * Collapsible top-left color legend mirroring alertsPanel.ts UX.
 * Defaults collapsed on compact/touch viewports (<= 720px or coarse pointer).
 */
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export interface LegendItem {
  readonly label: string;
  readonly border: string;
  readonly style?: string;
  readonly group?: string;
}

export interface LegendPanelOptions {
  readonly storageKey?: string;
}

export interface LegendPanelHandle {
  readonly element: HTMLElement;
  readonly isCollapsed: () => boolean;
  readonly setCollapsed: (collapsed: boolean) => void;
  readonly destroy: () => void;
}

const COMPACT_MEDIA_QUERY = '(max-width: 720px), (pointer: coarse)';
const DEFAULT_STORAGE_KEY = 'sb_legend_collapsed';
const ICON_SIZE = 11;

function detectCompactViewport(): boolean {
  if (typeof globalThis.matchMedia !== 'function') return false;
  return globalThis.matchMedia(COMPACT_MEDIA_QUERY).matches;
}

function loadCollapsed(storageKey: string): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // Ignore storage quota/privacy errors
  }
  return detectCompactViewport();
}

function saveCollapsed(storageKey: string, collapsed: boolean): void {
  try {
    globalThis.localStorage?.setItem(storageKey, collapsed ? '1' : '0');
  } catch {
    // Ignore storage quota/privacy errors
  }
}

export function createLegendPanel(
  items: readonly LegendItem[],
  options: LegendPanelOptions = {}
): LegendPanelHandle {
  const storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
  let collapsed = loadCollapsed(storageKey);

  const aside = hEl('aside', 'sb-legend');
  aside.setAttribute('aria-label', 'Leyenda de colores');

  const tabBtn = hEl('button', 'sb-legend-tab');
  tabBtn.type = 'button';
  tabBtn.setAttribute('aria-label', 'Mostrar leyenda');
  tabBtn.append(
    createFaIconSvg(FA_UI_ICONS.caretRight, { size: ICON_SIZE }),
    globalThis.document.createTextNode(' Leyenda')
  );

  const inner = hEl('div', 'sb-legend-inner');
  const head = hEl('div', 'sb-legend-head');
  const title = hEl('span', 'sb-legend-title', 'Leyenda');
  const closeBtn = hEl('button', 'sb-legend-toggle');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Minimizar leyenda');
  closeBtn.appendChild(createFaIconSvg(FA_UI_ICONS.xmark, { size: ICON_SIZE }));
  head.append(title, closeBtn);

  const body = hEl('div', 'sb-legend-body');
  let activeGroupKey: string | null = null;
  let activeGroupEl: HTMLElement | null = null;
  for (const li of items) {
    const groupKey = li.group ?? '';
    if (!activeGroupEl || activeGroupKey !== groupKey) {
      activeGroupKey = groupKey;
      activeGroupEl = hEl('div', 'sb-lg-group');
      if (li.group) {
        activeGroupEl.appendChild(hEl('div', 'sb-lg-group-title', li.group));
      }
      body.appendChild(activeGroupEl);
    }
    const row = hEl('div', 'sb-lg-item');
    const sw = hEl('span', `sb-lg-swatch${li.style ? ` ${li.style}` : ''}`);
    sw.style.borderColor = li.border;
    row.append(sw, globalThis.document.createTextNode(li.label));
    activeGroupEl.appendChild(row);
  }
  inner.append(head, body);
  aside.append(tabBtn, inner);

  const syncDom = (): void => {
    aside.classList.toggle('sb-collapsed', collapsed);
    tabBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    closeBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  };

  const setCollapsed = (next: boolean): void => {
    collapsed = next;
    saveCollapsed(storageKey, collapsed);
    syncDom();
  };

  const onTabClick = (): void => {
    setCollapsed(false);
    closeBtn.focus();
  };
  const onCloseClick = (): void => {
    setCollapsed(true);
    tabBtn.focus();
  };

  tabBtn.addEventListener('click', onTabClick);
  closeBtn.addEventListener('click', onCloseClick);
  syncDom();

  return {
    element: aside,
    isCollapsed: () => collapsed,
    setCollapsed,
    destroy: () => {
      tabBtn.removeEventListener('click', onTabClick);
      closeBtn.removeEventListener('click', onCloseClick);
    }
  };
}
