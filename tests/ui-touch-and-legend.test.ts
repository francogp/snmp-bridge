// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { createLegendPanel, DEFAULT_LEGEND_ITEMS, type LegendItem } from '../src/ui/legendPanel.ts';
import { attachSvgCamera, type ViewBox } from '../src/ui/svgCamera.ts';

const SAMPLE_ITEMS: readonly LegendItem[] = [
  { label: 'WAN / ISP', border: '#0ea5e9' },
  { label: 'Router', border: '#2563eb' },
  { label: 'Switch no administrable', border: '#94a3b8', style: 'sb-dashed' }
];

function mockMatchMedia(matches: boolean): void {
  Object.defineProperty(globalThis, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  });
}

function makePointerEvent(
  type: string,
  init: {
    pointerId: number;
    clientX: number;
    clientY: number;
    button?: number;
    pointerType?: string;
  }
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(ev, {
    pointerId: { value: init.pointerId },
    clientX: { value: init.clientX },
    clientY: { value: init.clientY },
    button: { value: init.button ?? 0 },
    pointerType: { value: init.pointerType ?? 'touch' }
  });
  return ev;
}

describe('createLegendPanel', () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
  });

  afterEach(() => {
    document.body.textContent = '';
    vi.restoreAllMocks();
  });

  it('starts collapsed on mobile/coarse viewports and persists toggle state', () => {
    mockMatchMedia(true);
    const panel = createLegendPanel(SAMPLE_ITEMS, { storageKey: 'sb_legend_test' });
    document.body.appendChild(panel.element);

    expect(panel.isCollapsed()).toBe(true);
    expect(panel.element.classList.contains('sb-collapsed')).toBe(true);

    const tab = panel.element.querySelector<HTMLButtonElement>('.sb-legend-tab');
    expect(tab?.getAttribute('aria-expanded')).toBe('false');
    tab?.click();
    expect(panel.isCollapsed()).toBe(false);
    expect(panel.element.classList.contains('sb-collapsed')).toBe(false);
    expect(globalThis.localStorage.getItem('sb_legend_test')).toBe('0');

    const closeBtn = panel.element.querySelector<HTMLButtonElement>('.sb-legend-toggle');
    closeBtn?.click();
    expect(panel.isCollapsed()).toBe(true);
    expect(globalThis.localStorage.getItem('sb_legend_test')).toBe('1');
    panel.destroy();
  });

  it('starts expanded on desktop viewports when no preference is stored', () => {
    mockMatchMedia(false);
    const panel = createLegendPanel(SAMPLE_ITEMS, { storageKey: 'sb_legend_desktop' });
    document.body.appendChild(panel.element);

    expect(panel.isCollapsed()).toBe(false);
    expect(panel.element.querySelectorAll('.sb-lg-item')).toHaveLength(3);
    panel.destroy();
  });

  it('respects persisted preference over viewport default', () => {
    mockMatchMedia(true);
    globalThis.localStorage.setItem('sb_legend_saved', '0');
    const panel = createLegendPanel(SAMPLE_ITEMS, { storageKey: 'sb_legend_saved' });
    document.body.appendChild(panel.element);

    expect(panel.isCollapsed()).toBe(false);
    panel.destroy();
  });

  it('includes Intruder, Standby WoL, Hypervisor, and ARP/offline labels in DEFAULT_LEGEND_ITEMS', () => {
    const byLabel = new Map(DEFAULT_LEGEND_ITEMS.map((item) => [item.label, item]));

    expect(byLabel.get('NVR / Hipervisor')).toMatchObject({ group: 'Equipos', border: '#06b6d4' });
    expect(byLabel.get('AP EasyMesh')).toMatchObject({ group: 'Equipos', border: '#ec4899' });
    expect(byLabel.get('Standby (Wake-on-LAN)')).toMatchObject({
      group: 'Cableado y estado',
      border: '#06b6d4',
      style: 'sb-dashed'
    });
    expect(byLabel.get('Caché ARP / Retenido offline')).toMatchObject({
      group: 'Cableado y estado',
      border: '#64748b',
      style: 'sb-dotted'
    });
    expect(byLabel.get('Advertencia')).toMatchObject({
      group: 'Alertas',
      border: '#f59e0b',
      style: 'sb-warn'
    });
    expect(byLabel.get('Alerta crítica')).toMatchObject({
      group: 'Alertas',
      border: '#ef4444',
      style: 'sb-crit'
    });
    expect(byLabel.get('Intruso (no guardado)')).toMatchObject({
      group: 'Alertas',
      border: '#ef4444',
      style: 'sb-hazard'
    });

    const panel = createLegendPanel(DEFAULT_LEGEND_ITEMS, { storageKey: 'sb_legend_default' });
    document.body.appendChild(panel.element);
    const hazardSwatch = panel.element.querySelector('.sb-lg-swatch.sb-hazard');
    expect(hazardSwatch).not.toBeNull();
    expect(hazardSwatch?.parentElement?.textContent?.trim()).toBe('Intruso (no guardado)');
    panel.destroy();
  });
});

describe('attachSvgCamera', () => {
  afterEach(() => {
    document.body.textContent = '';
    vi.restoreAllMocks();
  });

  function setupSvg(initialVb: ViewBox = { x: 0, y: 0, w: 1000, h: 600 }) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    Object.defineProperty(svg, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 500, height: 300, right: 500, bottom: 300 })
    });
    document.body.appendChild(svg);
    let vb = { ...initialVb };
    const onFitAll = vi.fn();
    const cam = attachSvgCamera({
      svg,
      getVb: () => vb,
      setVb: (next) => {
        vb = next;
      },
      onUserMove: vi.fn(),
      onFitAll,
      onClickBackground: vi.fn()
    });
    return { svg, cam, getVb: () => vb, onFitAll };
  }

  it('pans with 1-finger touch drag past threshold and flags wasDrag', () => {
    const { svg, cam, getVb } = setupSvg();

    svg.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
    );
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 130 })
    );
    // 50px right on 500px viewport (vb.w=1000) -> vb.x shifts -100; 30px down on 300px (vb.h=600) -> vb.y shifts -60
    expect(getVb().x).toBeCloseTo(-100, 1);
    expect(getVb().y).toBeCloseTo(-60, 1);
    expect(cam.shouldSelect(150, 130)).toBe(false);

    svg.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 150, clientY: 130 }));
    cam.destroy();
  });

  it('allows selection on short touch tap (< 5px) without panning', () => {
    const { svg, cam, getVb } = setupSvg();

    svg.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
    );
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 1, clientX: 102, clientY: 101 })
    );
    expect(getVb().x).toBe(0);
    expect(getVb().y).toBe(0);
    expect(cam.shouldSelect(102, 101)).toBe(true);

    svg.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 102, clientY: 101 }));
    cam.destroy();
  });

  it('zooms smoothly with 2-finger pinch and clamps bounds', () => {
    const { svg, cam, getVb } = setupSvg({ x: 0, y: 0, w: 1000, h: 600 });

    svg.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 1, clientX: 200, clientY: 150 })
    );
    svg.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 2, clientX: 300, clientY: 150 })
    );
    // Double the finger distance (100 -> 200) -> zoom in ~2x (vb.w 1000 -> 500)
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 150 })
    );
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 2, clientX: 350, clientY: 150 })
    );
    expect(getVb().w).toBeLessThan(650);
    expect(getVb().h).toBeLessThan(400);

    // Extreme pinch-in clamps at minimum 240x160
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 1, clientX: -1000, clientY: 150 })
    );
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 2, clientX: 1500, clientY: 150 })
    );
    expect(getVb().w).toBeGreaterThanOrEqual(240);
    expect(getVb().h).toBeGreaterThanOrEqual(160);

    // Releasing one finger keeps remaining pointer active without jumping NaN
    svg.dispatchEvent(makePointerEvent('pointerup', { pointerId: 2, clientX: 1500, clientY: 150 }));
    expect(Number.isFinite(getVb().x)).toBe(true);
    expect(Number.isFinite(getVb().y)).toBe(true);
    cam.destroy();
  });

  it('ignores pointerdown inside [data-no-pan] elements', () => {
    const { svg, cam, getVb } = setupSvg();
    const pill = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    pill.setAttribute('data-no-pan', '1');
    svg.appendChild(pill);

    pill.dispatchEvent(
      makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
    );
    svg.dispatchEvent(
      makePointerEvent('pointermove', { pointerId: 1, clientX: 200, clientY: 200 })
    );
    expect(getVb().x).toBe(0);
    expect(getVb().y).toBe(0);
    cam.destroy();
  });

  it('toggles zoom/fitAll on double-tap on empty background', () => {
    vi.useFakeTimers();
    try {
      const { svg, cam, getVb, onFitAll } = setupSvg({ x: 0, y: 0, w: 1000, h: 600 });

      // First tap
      svg.dispatchEvent(
        makePointerEvent('pointerdown', { pointerId: 1, clientX: 250, clientY: 150 })
      );
      svg.dispatchEvent(
        makePointerEvent('pointerup', { pointerId: 1, clientX: 250, clientY: 150 })
      );
      vi.advanceTimersByTime(120);
      // Second tap -> zoom in
      svg.dispatchEvent(
        makePointerEvent('pointerdown', { pointerId: 2, clientX: 252, clientY: 151 })
      );
      svg.dispatchEvent(
        makePointerEvent('pointerup', { pointerId: 2, clientX: 252, clientY: 151 })
      );
      expect(getVb().w).toBeLessThan(700);
      expect(onFitAll).not.toHaveBeenCalled();

      // Another double tap resets via onFitAll
      vi.advanceTimersByTime(400);
      svg.dispatchEvent(
        makePointerEvent('pointerdown', { pointerId: 3, clientX: 250, clientY: 150 })
      );
      svg.dispatchEvent(
        makePointerEvent('pointerup', { pointerId: 3, clientX: 250, clientY: 150 })
      );
      vi.advanceTimersByTime(120);
      svg.dispatchEvent(
        makePointerEvent('pointerdown', { pointerId: 4, clientX: 250, clientY: 150 })
      );
      svg.dispatchEvent(
        makePointerEvent('pointerup', { pointerId: 4, clientX: 250, clientY: 150 })
      );
      expect(onFitAll).toHaveBeenCalledTimes(1);
      cam.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears residual text selection once when crossing drag threshold and not on short taps', () => {
    const removeAllRanges = vi.fn();
    vi.stubGlobal('getSelection', () => ({ removeAllRanges }));
    try {
      const { svg, cam } = setupSvg();
      svg.dispatchEvent(
        makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100 })
      );
      svg.dispatchEvent(
        makePointerEvent('pointermove', { pointerId: 1, clientX: 102, clientY: 101 })
      );
      expect(removeAllRanges).toHaveBeenCalledTimes(0);

      svg.dispatchEvent(
        makePointerEvent('pointermove', { pointerId: 1, clientX: 120, clientY: 110 })
      );
      svg.dispatchEvent(
        makePointerEvent('pointermove', { pointerId: 1, clientX: 140, clientY: 120 })
      );
      expect(removeAllRanges).toHaveBeenCalledTimes(1);

      svg.dispatchEvent(
        makePointerEvent('pointerup', { pointerId: 1, clientX: 140, clientY: 120 })
      );
      cam.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
