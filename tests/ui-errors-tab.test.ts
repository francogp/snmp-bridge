// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { ErrorLogListPayload } from '../src/shared/errorLog.ts';
import { DEFAULT_THRESHOLDS, type SettingsApiPayload } from '../src/shared/thresholds.ts';
import { createErrorsSettingsTab } from '../src/ui/errorsSettingsTab.ts';
import { createSettingsPanel } from '../src/ui/settingsPanel.ts';
import { createDomEventBinder } from '../src/ui/svgDom.ts';
import { createSortableHeaders } from '../src/ui/tableSort.ts';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const SAMPLE_PAYLOAD: ErrorLogListPayload = {
  errors: [
    {
      id: 42,
      ts: 1798386000000,
      source: 'server',
      level: 'error',
      scope: 'wol',
      message: 'Failed UDP broadcast',
      stack: 'Error: EACCES\n  at sendWol',
      context: '{"node":"nas"}'
    }
  ],
  total: 1,
  counts: { server: 1, client: 0 }
};

describe('Opciones -> Errores tab', () => {
  it('shows Errores sub-tab only for admin and resets state on downgrade/logout', () => {
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onErrorsOpen: vi.fn()
    });
    document.body.appendChild(panel.element);

    const errTabBtn = panel.element.querySelector<HTMLButtonElement>('#sb-settings-subtab-errors');
    expect(errTabBtn?.hidden).toBe(false);
    panel.openSubTab('errors');
    panel.updateErrors(SAMPLE_PAYLOAD);
    expect(panel.element.querySelector('.sb-errors-pre')?.textContent).toContain('Failed UDP');

    panel.setRole(false);
    expect(errTabBtn?.hidden).toBe(true);
    panel.resetErrorsState();
    expect(panel.element.querySelector('.sb-errors-pre')?.textContent).toBe('');
    panel.destroy();
  });

  it('copies selected error as Markdown using synchronous execCommand fallback over HTTP LAN and confirms clear', async () => {
    const onNotify = vi.fn();
    const onClear = vi.fn().mockResolvedValue(true);
    const execSpy = vi.fn().mockReturnValue(true);
    const prevExec = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const prevSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execSpy });
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: false });

    try {
      const tab = createErrorsSettingsTab({ onNotify, onClear });
      document.body.appendChild(tab.element);
      tab.update(SAMPLE_PAYLOAD);

      const buttons = Array.from(tab.element.querySelectorAll('button'));
      const copyMdBtn = buttons.find((b) => b.textContent?.includes('Copiar error'));
      copyMdBtn?.click();
      expect(execSpy).toHaveBeenCalledWith('copy');
      expect(onNotify).toHaveBeenCalledWith(
        expect.objectContaining({ tone: 'ok', title: 'Error copiado al portapapeles' })
      );

      const clearBtn = buttons.find((b) => b.textContent?.includes('Limpiar registro'));
      clearBtn?.click();
      expect(onClear).not.toHaveBeenCalled();
      const confirmBtn = Array.from(tab.element.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Sí, limpiar')
      );
      confirmBtn?.click();
      await Promise.resolve();
      expect(onClear).toHaveBeenCalledTimes(1);
      tab.destroy();
    } finally {
      if (prevExec) Object.defineProperty(document, 'execCommand', prevExec);
      else Reflect.deleteProperty(document, 'execCommand');
      if (prevSecure) Object.defineProperty(globalThis, 'isSecureContext', prevSecure);
      else Reflect.deleteProperty(globalThis, 'isSecureContext');
    }
  });

  it('sorts errors by Fecha descending by default and toggles column sorting on header click', () => {
    const unsortedPayload: ErrorLogListPayload = {
      errors: [
        {
          id: 1,
          ts: 1798386000000,
          source: 'server',
          level: 'warn',
          scope: 'snmp',
          message: 'Zebra timeout',
          stack: null,
          context: null
        },
        {
          id: 2,
          ts: 1798389000000,
          source: 'client',
          level: 'error',
          scope: 'api',
          message: 'Alpha failed',
          stack: null,
          context: null
        },
        {
          id: 3,
          ts: 1798387000000,
          source: 'server',
          level: 'error',
          scope: 'wol',
          message: 'Middle packet error',
          stack: null,
          context: null
        }
      ],
      total: 3,
      counts: { server: 2, client: 1 }
    };

    const tab = createErrorsSettingsTab({});
    document.body.appendChild(tab.element);
    tab.update(unsortedPayload);

    const rowScopes = (): string[] =>
      Array.from(tab.element.querySelectorAll('tbody tr.sb-errors-row td.sb-errors-scope')).map(
        (td) => td.textContent ?? ''
      );
    const headerByText = (label: string): HTMLTableCellElement | undefined =>
      Array.from(tab.element.querySelectorAll<HTMLTableCellElement>('thead th')).find((th) =>
        th.textContent?.includes(label)
      );

    // Default: Fecha descending (newest first: id 2 -> 3 -> 1)
    expect(headerByText('Fecha')?.getAttribute('aria-sort')).toBe('descending');
    expect(rowScopes()).toEqual(['api', 'wol', 'snmp']);

    // Click Fecha -> ascending (oldest first)
    headerByText('Fecha')?.querySelector('button')?.click();
    expect(headerByText('Fecha')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowScopes()).toEqual(['snmp', 'wol', 'api']);

    // Click Módulo -> ascending alphabetically
    headerByText('Módulo')?.querySelector('button')?.click();
    expect(headerByText('Módulo')?.getAttribute('aria-sort')).toBe('ascending');
    expect(headerByText('Fecha')?.getAttribute('aria-sort')).toBe('none');
    expect(rowScopes()).toEqual(['api', 'snmp', 'wol']);

    // Click Mensaje -> ascending alphabetically
    headerByText('Mensaje')?.querySelector('button')?.click();
    expect(headerByText('Mensaje')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowScopes()).toEqual(['api', 'wol', 'snmp']);

    // Click Fuente -> client before server
    headerByText('Fuente')?.querySelector('button')?.click();
    expect(headerByText('Fuente')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowScopes()[0]).toBe('api');

    // Click Nivel -> error before warn
    headerByText('Nivel')?.querySelector('button')?.click();
    expect(headerByText('Nivel')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowScopes()[2]).toBe('snmp');

    tab.destroy();
  });

  it('routes settings validation errors to Toast with no inline red banner', () => {
    const onNotify = vi.fn();
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onNotify
    });
    document.body.appendChild(panel.element);
    const sampleRuntime: SettingsApiPayload['runtime'] = {
      site_name: 'Homelab',
      topology_ui_refresh_seconds: 30,
      offline_retention_hours: 72,
      db_cleanup_hour: 3,
      retention_days: 30
    };
    panel.update({
      thresholds: DEFAULT_THRESHOLDS,
      name_order: ['custom', 'router', 'host'],
      defaults: {
        thresholds: DEFAULT_THRESHOLDS,
        runtime: sampleRuntime,
        name_order: ['custom', 'router', 'host']
      },
      runtime: sampleRuntime,
      runtime_sources: {
        site_name: 'env',
        topology_ui_refresh_seconds: 'env',
        offline_retention_hours: 'env',
        db_cleanup_hour: 'env',
        retention_days: 'env'
      }
    });

    expect(panel.element.querySelector('.sb-settings-banner')).toBeNull();
    const critInput = panel.element.querySelector<HTMLInputElement>(
      'input[aria-label="Global CPU crítico"]'
    );
    expect(critInput).not.toBeNull();
    if (critInput) {
      critInput.value = '50';
      critInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        title: expect.stringContaining('CPU')
      })
    );
    expect(panel.element.querySelector('.sb-settings-banner')).toBeNull();
    panel.destroy();
  });

  it('createSortableHeaders toggles aria-sort and applies defaultDirFor per column', () => {
    const cleanups: Array<() => void> = [];
    const bind = createDomEventBinder(cleanups);
    const onChange = vi.fn();
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    thead.appendChild(headRow);
    table.appendChild(thead);
    document.body.appendChild(table);

    const handle = createSortableHeaders<'ts' | 'name'>({
      headRow,
      columns: [
        { key: 'ts', label: 'Fecha' },
        { key: 'name', label: 'Nombre' }
      ],
      bind,
      buttonClass: 'sb-test-sort-btn',
      iconClass: 'sb-test-sort-ico',
      iconSize: 10,
      initialKey: 'ts',
      initialDir: 'desc',
      defaultDirFor: (key) => (key === 'ts' ? 'desc' : 'asc'),
      onChange
    });

    const [tsTh, nameTh] = Array.from(headRow.querySelectorAll('th'));
    expect(tsTh?.getAttribute('aria-sort')).toBe('descending');
    expect(nameTh?.getAttribute('aria-sort')).toBe('none');
    expect(handle.getKey()).toBe('ts');
    expect(handle.getDir()).toBe('desc');

    tsTh?.querySelector('button')?.click();
    expect(tsTh?.getAttribute('aria-sort')).toBe('ascending');
    expect(onChange).toHaveBeenLastCalledWith('ts', 'asc');

    nameTh?.querySelector('button')?.click();
    expect(tsTh?.getAttribute('aria-sort')).toBe('none');
    expect(nameTh?.getAttribute('aria-sort')).toBe('ascending');
    expect(onChange).toHaveBeenLastCalledWith('name', 'asc');

    for (const fn of cleanups) fn();
  });
});
