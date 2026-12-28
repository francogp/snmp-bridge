// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vite-plus/test';

import { installGlobalTitleTooltips } from '../src/ui/globalTooltip.ts';
import { createHelpTooltip } from '../src/ui/helpTooltip.ts';

describe('createHelpTooltip', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('renders an accessible toggletip trigger and sibling popover with summary and example', () => {
    const tip = createHelpTooltip({
      id: 'sb-help-thread-id',
      label: 'Thread ID (tema)',
      summary: 'Identificador opcional de un tema dentro de un supergrupo de Telegram.',
      example: '42'
    });
    document.body.appendChild(tip);

    expect(tip.classList.contains('sb-help-tip')).toBe(true);

    const trigger = tip.querySelector('button');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('type')).toBe('button');
    expect(trigger?.classList.contains('sb-btn')).toBe(true);
    expect(trigger?.classList.contains('sb-btn-xs')).toBe(true);
    expect(trigger?.classList.contains('sb-btn-icon')).toBe(true);
    expect(trigger?.classList.contains('sb-help-tip-trigger')).toBe(true);
    expect(trigger?.getAttribute('aria-label')).toBe('Ayuda sobre Thread ID (tema)');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.getAttribute('interestfor')).toBe('sb-help-thread-id');
    expect(trigger?.getAttribute('popovertarget')).toBe('sb-help-thread-id');
    expect(trigger?.getAttribute('popovertargetaction')).toBe('show');

    const svg = trigger?.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('aria-hidden')).toBe('true');

    const popover = tip.querySelector('[role="tooltip"]');
    expect(popover).not.toBeNull();
    expect(popover?.id).toBe('sb-help-thread-id');
    expect(popover?.getAttribute('popover')).toBe('hint');

    const card = popover?.querySelector('.sb-help-tip-card');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('Thread ID (tema)');
    expect(card?.textContent).toContain('Identificador opcional de un tema');
    expect(card?.textContent).toContain('Ej.: 42');
  });

  it('omits the example element when example is not provided', () => {
    const tip = createHelpTooltip({
      label: 'Cooldown (segundos)',
      summary: 'Tiempo mínimo entre envíos repetidos de la misma alerta.'
    });
    document.body.appendChild(tip);

    const card = tip.querySelector('.sb-help-tip-card');
    expect(card?.textContent).toContain('Tiempo mínimo entre envíos');
    expect(card?.querySelector('.sb-help-tip-example')).toBeNull();
  });

  it('generates unique IDs automatically when id is omitted', () => {
    const first = createHelpTooltip({ label: 'Campo A', summary: 'Descripción A.' });
    const second = createHelpTooltip({ label: 'Campo B', summary: 'Descripción B.' });
    document.body.append(first, second);

    const firstPopover = first.querySelector('[role="tooltip"]');
    const secondPopover = second.querySelector('[role="tooltip"]');
    expect(firstPopover?.id).toBeTruthy();
    expect(secondPopover?.id).toBeTruthy();
    expect(firstPopover?.id).not.toBe(secondPopover?.id);
    expect(first.querySelector('button')?.getAttribute('popovertarget')).toBe(firstPopover?.id);
    expect(second.querySelector('button')?.getAttribute('interestfor')).toBe(secondPopover?.id);
  });

  it('syncs aria-expanded on the trigger when the popover emits a toggle event', () => {
    const tip = createHelpTooltip({
      id: 'sb-help-toggle-sync',
      label: 'Cooldown',
      summary: 'Tiempo mínimo entre envíos repetidos.'
    });
    document.body.appendChild(tip);

    const trigger = tip.querySelector('button');
    const popover = tip.querySelector('[role="tooltip"]');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');

    const openEvent = new Event('toggle');
    Object.defineProperty(openEvent, 'newState', { value: 'open' });
    popover?.dispatchEvent(openEvent);
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');

    const closeEvent = new Event('toggle');
    Object.defineProperty(closeEvent, 'newState', { value: 'closed' });
    popover?.dispatchEvent(closeEvent);
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('installGlobalTitleTooltips', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('migrates title to data-sb-title, supports dynamic title updates, and clears on empty title', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const handle = installGlobalTitleTooltips(root);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Refrescar');
    btn.setAttribute('title', 'Última lectura hace 10s');
    root.appendChild(btn);

    btn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    const pop = root.querySelector<HTMLElement>('.sb-global-tip-popover');
    expect(pop).not.toBeNull();
    expect(pop?.getAttribute('data-open')).toBe('true');
    expect(pop?.textContent).toBe('Última lectura hace 10s');
    expect(btn.getAttribute('title')).toBeNull();
    expect(btn.getAttribute('data-sb-title')).toBe('Última lectura hace 10s');
    expect(btn.getAttribute('aria-describedby')).toBe(pop?.id ?? null);

    // Dynamic update after first hover
    btn.setAttribute('title', 'Última lectura hace 250s');
    btn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    expect(pop?.textContent).toBe('Última lectura hace 250s');
    expect(btn.getAttribute('data-sb-title')).toBe('Última lectura hace 250s');
    expect(btn.getAttribute('title')).toBeNull();

    // Empty title hides open tooltip and clears data-sb-title
    btn.setAttribute('title', '');
    btn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    expect(pop?.getAttribute('data-open')).toBeNull();
    expect(btn.getAttribute('data-sb-title')).toBeNull();
    expect(btn.getAttribute('aria-describedby')).toBeNull();

    handle.destroy();
  });

  it('creates unique IDs across mounts, preserves aria-describedby tokens, and skips duplicates', () => {
    const rootA = document.createElement('div');
    const rootB = document.createElement('div');
    document.body.append(rootA, rootB);
    const hA = installGlobalTitleTooltips(rootA);
    const hB = installGlobalTitleTooltips(rootB);

    const popA = rootA.querySelector<HTMLElement>('.sb-global-tip-popover');
    const popB = rootB.querySelector<HTMLElement>('.sb-global-tip-popover');
    expect(popA?.id).toBeTruthy();
    expect(popB?.id).toBeTruthy();
    expect(popA?.id).not.toBe(popB?.id);

    // Same as aria-label -> no aria-describedby added
    const iconBtn = document.createElement('button');
    iconBtn.setAttribute('aria-label', 'Topología');
    iconBtn.setAttribute('title', 'Topología');
    rootA.appendChild(iconBtn);
    iconBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    expect(iconBtn.getAttribute('aria-describedby')).toBeNull();

    // Extra description with pre-existing token -> preserves token and removes only popA.id on Escape
    const field = document.createElement('button');
    field.setAttribute('aria-label', 'Impresora');
    field.setAttribute('aria-describedby', 'existing-desc');
    field.setAttribute('title', 'Última lectura hace 212s');
    rootA.appendChild(field);
    field.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    expect(field.getAttribute('aria-describedby')).toBe(`existing-desc ${popA?.id ?? ''}`);

    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(escEv);
    expect(escEv.defaultPrevented).toBe(true);
    expect(popA?.getAttribute('data-open')).toBeNull();
    expect(field.getAttribute('aria-describedby')).toBe('existing-desc');

    hA.destroy();
    hB.destroy();
    expect(rootA.querySelector('.sb-global-tip-popover')).toBeNull();
    expect(rootB.querySelector('.sb-global-tip-popover')).toBeNull();
  });

  it('ignores pointerout onto child SVG and cleans up on destroy while open', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const handle = installGlobalTitleTooltips(root);

    const btn = document.createElement('button');
    btn.setAttribute('title', 'Centrar todo');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    btn.appendChild(svg);
    root.appendChild(btn);

    btn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    const pop = root.querySelector<HTMLElement>('.sb-global-tip-popover');
    expect(pop?.getAttribute('data-open')).toBe('true');

    btn.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: svg }));
    expect(pop?.getAttribute('data-open')).toBe('true');

    handle.destroy();
    expect(root.querySelector('.sb-global-tip-popover')).toBeNull();
  });
});
