// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vite-plus/test';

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
