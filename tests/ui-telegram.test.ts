// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import { ALERT_CATEGORY_REGISTRY } from '../src/shared/alertRegistry.ts';
import type { TelegramMePayload } from '../src/shared/telegram.ts';
import { DEFAULT_THRESHOLDS } from '../src/shared/thresholds.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { createDetailTelegramEditor } from '../src/ui/detailTelegramEditor.ts';
import { createSettingsPanel } from '../src/ui/settingsPanel.ts';

function makePayload(overrides: Partial<TelegramMePayload> = {}): TelegramMePayload {
  return {
    bot: {
      enabled: true,
      configured: true,
      bot_username: 'ops_bot',
      protect_content: false,
      hold_down_sec: 60,
      default_cooldown_sec: 300,
      last_error: null
    },
    can_edit_chat_id: true,
    min_cooldown_sec: 0,
    settings: {
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 300
    },
    subscriptions: {},
    ...overrides
  };
}

describe('Phase 4: Telegram UI detail editor & settings sub-tabs', () => {
  it('mounts collapsed detail Telegram editor, hides on hub, protects dirty drafts from sync()', async () => {
    const onSave = vi
      .fn()
      .mockResolvedValue(
        makePayload({ subscriptions: { n1: { disconnect: 'alert_and_recovery' } } })
      );
    const onLazyLoad = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const node: TopologyNode = { id: 'n1', name: 'NAS', type: 'host', status: 'up' };

    const handle = createDetailTelegramEditor(host, {
      node,
      payload: makePayload(),
      onSave,
      onLazyLoad
    });

    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');

    toggle?.click();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    const discSel = host.querySelector('select[name="tg_node_disconnect"]') as HTMLSelectElement;
    expect(discSel.value).toBe('off');
    discSel.value = 'alert_and_recovery';
    discSel.dispatchEvent(new Event('change'));
    expect(handle.isDirty()).toBe(true);

    // Incoming sync must NOT clobber dirty draft
    handle.sync(node, makePayload({ subscriptions: { n1: { cpu: 'alert' } } }));
    expect(discSel.value).toBe('alert_and_recovery');

    const saveBtn = host.querySelector('.sb-tg-save') as HTMLButtonElement;
    saveBtn.click();
    await Promise.resolve();
    expect(onSave).toHaveBeenCalledWith('n1', { disconnect: 'alert_and_recovery' });
    handle.cleanup();

    // Hidden on hub
    const hubHost = document.createElement('div');
    const hubHandle = createDetailTelegramEditor(hubHost, {
      node: { id: 'hub:1', name: 'Hub', type: 'hub', status: 'up' },
      payload: makePayload(),
      onSave
    });
    expect(hubHost.children).toHaveLength(0);
    hubHandle.cleanup();
  });

  it('shows General + Telegram sub-tabs for admin and Telegram-only for viewer', () => {
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onTelegramSaveSettings: vi.fn().mockResolvedValue(null),
      onTelegramTest: vi.fn().mockResolvedValue({ ok: true }),
      onTelegramBulkSave: vi.fn().mockResolvedValue(null)
    });
    panel.update({
      thresholds: DEFAULT_THRESHOLDS,
      name_order: ['custom', 'router', 'host'],
      defaults: {
        thresholds: DEFAULT_THRESHOLDS,
        name_order: ['custom', 'router', 'host'],
        runtime: {
          site_name: 'Homelab',
          topology_ui_refresh_seconds: 30,
          offline_retention_hours: 336,
          retention_days: 7,
          db_cleanup_hour: 0
        }
      },
      runtime: {
        site_name: 'Homelab',
        topology_ui_refresh_seconds: 30,
        offline_retention_hours: 336,
        retention_days: 7,
        db_cleanup_hour: 0
      },
      runtime_sources: {
        site_name: 'env',
        topology_ui_refresh_seconds: 'env',
        offline_retention_hours: 'env',
        retention_days: 'env',
        db_cleanup_hour: 'env'
      }
    });

    panel.setRole(true);
    const tabs = panel.element.querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(8);
    expect((tabs[0] as HTMLButtonElement).hidden).toBe(false);
    expect((tabs[1] as HTMLButtonElement).hidden).toBe(false);
    expect((tabs[2] as HTMLButtonElement).hidden).toBe(false);
    expect((tabs[3] as HTMLButtonElement).hidden).toBe(false);

    panel.setRole(false);
    expect((tabs[0] as HTMLButtonElement).hidden).toBe(true);
    expect((tabs[1] as HTMLButtonElement).hidden).toBe(true);
    expect((tabs[2] as HTMLButtonElement).hidden).toBe(true);
    expect((tabs[3] as HTMLButtonElement).hidden).toBe(true);
    expect((tabs[4] as HTMLButtonElement).getAttribute('aria-selected')).toBe('true');

    panel.updateTelegram(
      makePayload({ min_cooldown_sec: 60 }),
      [{ id: 'n1', name: 'PC-1', type: 'host', status: 'up' }],
      []
    );
    expect(panel.element.textContent).toContain('PC-1');
    panel.destroy();
  });

  it('shows active alert pills in bulk table and provides state-aware 1-click editing', async () => {
    const onBulkSave = vi.fn().mockResolvedValue(makePayload({ subscriptions: {} }));
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onTelegramSaveSettings: vi.fn().mockResolvedValue(null),
      onTelegramTest: vi.fn().mockResolvedValue({ ok: true }),
      onTelegramBulkSave: onBulkSave
    });
    panel.setRole(true);
    panel.openSubTab('telegram');
    document.body.appendChild(panel.element);
    const nodes: TopologyNode[] = [
      { id: 'r1', name: 'MikroTik-Franco', type: 'router', status: 'up' },
      { id: 'r2', name: 'Router-2', type: 'router', status: 'up' }
    ];
    panel.updateTelegram(
      makePayload({ subscriptions: { r1: { disconnect: 'alert_and_recovery', cpu: 'alert' } } }),
      nodes,
      []
    );

    // Table row shows compact icon-only alert chips with tooltip explanations alongside count
    const firstRow = panel.element.querySelector('.sb-tg-table tbody tr') as HTMLTableRowElement;
    expect(
      firstRow.querySelector(
        'button.sb-tg-row-pill[aria-label="Conexión — Al desconectarse y reconectarse"]'
      )
    ).not.toBeNull();
    expect(
      firstRow.querySelector('button.sb-tg-row-pill[aria-label="CPU crítica — Solo alerta"]')
    ).not.toBeNull();
    expect(firstRow.textContent).toContain('3/8');

    // Select r1 only
    const r1Chk = firstRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
    r1Chk.click();

    const discSel = panel.element.querySelector('#sb-tg-bulk-sel-disconnect') as HTMLSelectElement;
    expect(discSel.value).toBe('inherit');
    const discCov = discSel.closest('.sb-tg-bulk-item')?.querySelector('.sb-tg-bulk-coverage');
    expect(discCov?.textContent).toBe('On');
    expect(discCov?.getAttribute('title')).toBe('Actual: Al desconectarse y reconectarse');

    discSel.value = 'off';
    discSel.dispatchEvent(new Event('change'));

    const memSel = panel.element.querySelector('#sb-tg-bulk-sel-mem') as HTMLSelectElement;
    const memCov = memSel.closest('.sb-tg-bulk-item')?.querySelector('.sb-tg-bulk-coverage');
    expect(memCov?.textContent).toBe('Off');
    expect(memCov?.getAttribute('title')).toBe('Actual: Apagado');
    memSel.value = 'alert_and_recovery';
    memSel.dispatchEvent(new Event('change'));

    // Non-applicable alert on router is disabled and labeled N/A (title: No aplica)
    const printerSel = panel.element.querySelector(
      '#sb-tg-bulk-sel-printer_supply'
    ) as HTMLSelectElement;
    expect(printerSel.disabled).toBe(true);
    const printerCov = printerSel
      .closest('.sb-tg-bulk-item')
      ?.querySelector('.sb-tg-bulk-coverage');
    expect(printerCov?.textContent).toBe('N/A');
    expect(printerCov?.getAttribute('title')).toBe('No aplica');

    // Selecting r2 too -> disconnect is mixed (1/2)
    const r2Chk = panel.element.querySelectorAll(
      'tbody tr input[type="checkbox"]'
    )[1] as HTMLInputElement;
    r2Chk.click();
    const discMixed = panel.element.querySelector(
      '#sb-tg-bulk-sel-disconnect'
    ) as HTMLSelectElement;
    const discMixedCov = discMixed
      .closest('.sb-tg-bulk-item')
      ?.querySelector('.sb-tg-bulk-coverage');
    expect(discMixedCov?.textContent).toBe('Mix');
    expect(discMixedCov?.getAttribute('title')).toBe('Mixto (1/2)');
    // Save button submits r1+r2 payload
    const saveBtn = Array.from(panel.element.querySelectorAll('button')).find(
      (b) => b.textContent === 'Guardar selección'
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();
    await Promise.resolve();
    expect(onBulkSave).toHaveBeenCalledWith({
      node_ids: ['r1', 'r2'],
      set: { disconnect: 'off', mem: 'alert_and_recovery' }
    });
    panel.destroy();
  });

  it('gives viewer read-only assigned chat_id, omits destination keys on save/test, and keeps alert customization enabled', async () => {
    const onTelegramSaveSettings = vi.fn().mockResolvedValue(null);
    const onTelegramTest = vi.fn().mockResolvedValue({ ok: true });
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onTelegramSaveSettings,
      onTelegramTest,
      onTelegramBulkSave: vi.fn().mockResolvedValue(null)
    });
    panel.setRole(false);
    panel.openSubTab('telegram');
    document.body.appendChild(panel.element);

    panel.updateTelegram(
      makePayload({
        bot: {
          enabled: true,
          configured: true,
          bot_username: 'franco_homelab_alerts_bot',
          protect_content: true,
          hold_down_sec: 60,
          default_cooldown_sec: 300,
          last_error: null
        },
        can_edit_chat_id: false,
        settings: {
          enabled: true,
          chat_id: '5549332783',
          thread_id: null,
          notify_new_intruder: false,
          notify_ip_conflict: false,
          notify_topology_move: false,
          notify_security_anomaly: false,
          cooldown_sec: 300
        }
      }),
      [{ id: 'r1', name: 'MikroTik', type: 'router', status: 'up' }],
      []
    );

    const chatInput = panel.element.querySelector('#sb-tg-chat-id') as HTMLInputElement;
    const threadInput = panel.element.querySelector('#sb-tg-thread-id') as HTMLInputElement;
    expect(chatInput.readOnly).toBe(true);
    expect(chatInput.value).toBe('5549332783');
    expect(threadInput.closest<HTMLElement>('.sb-tg-field')?.hidden).toBe(true);

    const enabledChk = panel.element.querySelector('#sb-tg-enabled') as HTMLInputElement;
    expect(enabledChk.disabled).toBe(false);
    enabledChk.checked = false;
    enabledChk.dispatchEvent(new Event('change'));
    const saveBtn = [...panel.element.querySelectorAll('button')].find(
      (b) => b.textContent === 'Guardar cuenta'
    ) as HTMLButtonElement;
    saveBtn.click();
    expect(onTelegramSaveSettings).toHaveBeenCalledTimes(1);
    const sentPatch = onTelegramSaveSettings.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('chat_id' in sentPatch).toBe(false);
    expect('thread_id' in sentPatch).toBe(false);
    expect('use_default_channel' in sentPatch).toBe(false);
    await Promise.resolve();
    await Promise.resolve();

    const testBtn = [...panel.element.querySelectorAll('button')].find(
      (b) => b.textContent === 'Enviar prueba'
    ) as HTMLButtonElement;
    testBtn.click();
    expect(onTelegramTest).toHaveBeenCalledWith({});
    panel.destroy();
  });

  it('sorts bulk device table rows by column header and toggles aria-sort', () => {
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onTelegramSaveSettings: vi.fn().mockResolvedValue(null),
      onTelegramTest: vi.fn().mockResolvedValue({ ok: true }),
      onTelegramBulkSave: vi.fn().mockResolvedValue(null)
    });
    panel.setRole(true);
    panel.openSubTab('telegram');
    panel.updateTelegram(
      makePayload({
        subscriptions: {
          n1: { disconnect: 'alert', cpu: 'alert' },
          n2: {},
          n3: { disconnect: 'alert' }
        }
      }),
      [
        { id: 'n1', name: 'Zeta Server', type: 'switch', status: 'up' },
        { id: 'n2', name: 'Alfa Router', type: 'router', status: 'down' },
        { id: 'n3', name: 'Beta AP', type: 'ap', status: 'up' }
      ],
      []
    );

    const rowNames = (): string[] =>
      [...panel.element.querySelectorAll('.sb-tg-table tbody tr')].map(
        (tr) => tr.querySelectorAll('td')[1]?.textContent ?? ''
      );

    const sortBtn = (label: string): HTMLButtonElement =>
      [...panel.element.querySelectorAll('thead th button.sb-tg-sort-btn')].find(
        (b) => b.textContent?.trim() === label
      ) as HTMLButtonElement;

    // Sort by Dispositivo asc -> desc
    const nameBtn = sortBtn('Dispositivo');
    expect(nameBtn).toBeDefined();
    nameBtn.click();
    expect(nameBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowNames()).toEqual(['Alfa Router', 'Beta AP', 'Zeta Server']);
    nameBtn.click();
    expect(nameBtn.closest('th')?.getAttribute('aria-sort')).toBe('descending');
    expect(rowNames()).toEqual(['Zeta Server', 'Beta AP', 'Alfa Router']);

    // Sort by Alertas activas desc (default first click) -> asc
    const alertsBtn = sortBtn('Alertas activas');
    alertsBtn.click();
    expect(alertsBtn.closest('th')?.getAttribute('aria-sort')).toBe('descending');
    expect(nameBtn.closest('th')?.getAttribute('aria-sort')).toBe('none');
    expect(rowNames()).toEqual(['Zeta Server', 'Alfa Router', 'Beta AP']);
    alertsBtn.click();
    expect(alertsBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowNames()).toEqual(['Alfa Router', 'Beta AP', 'Zeta Server']);

    // Sort by Tipo asc
    const kindBtn = sortBtn('Tipo');
    kindBtn.click();
    expect(kindBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowNames()).toEqual(['Beta AP', 'Alfa Router', 'Zeta Server']);

    // Sort by Estado asc ("Caído..." < "En línea..."), deterministic tie-break by name
    const statusBtn = sortBtn('Estado');
    statusBtn.click();
    expect(statusBtn.closest('th')?.getAttribute('aria-sort')).toBe('ascending');
    expect(rowNames()).toEqual(['Alfa Router', 'Beta AP', 'Zeta Server']);

    panel.destroy();
  });

  it('renders skeleton on initial loading, sync progress on refreshing, and retry card on initial error', () => {
    const onRetry = vi.fn();
    const onNotify = vi.fn();
    const panel = createSettingsPanel({
      onSave: async () => null,
      onNotify,
      onTelegramRetry: onRetry
    });
    document.body.appendChild(panel.element);
    panel.openSubTab('telegram');
    panel.setTelegramLoading('initial');
    expect(panel.element.querySelector('.sb-tg-settings')?.getAttribute('aria-busy')).toBe('true');

    panel.setTelegramError('Sin conexión con Telegram');
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ tone: 'error', title: 'Sin conexión con Telegram' })
    );
    const retryBtn = panel.element.querySelector<HTMLButtonElement>('.sb-retry-card button');
    expect(retryBtn).not.toBeNull();
    retryBtn?.click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    panel.updateTelegram(makePayload(), [], []);
    expect(panel.element.querySelector('.sb-tg-settings')?.getAttribute('aria-busy')).toBe('false');
    panel.setTelegramLoading('refreshing');
    expect(
      panel.element.querySelector<HTMLProgressElement>('.sb-tg-settings .sb-sync-progress')?.hidden
    ).toBe(false);

    panel.destroy();
  });

  it('preserves detailTelegramEditor select DOM node on unchanged sync and defers real update while focused', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const node: TopologyNode = { id: 'n1', name: 'NAS', type: 'host', status: 'up' };
    const handle = createDetailTelegramEditor(host, {
      node,
      payload: makePayload({ subscriptions: { n1: { disconnect: 'alert' } } }),
      onSave: vi.fn().mockResolvedValue(null)
    });

    host.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click();
    const selBefore = host.querySelector<HTMLSelectElement>('select[name="tg_node_disconnect"]');
    expect(selBefore).not.toBeNull();
    expect(selBefore?.value).toBe('alert');

    // Unchanged sync must keep exact same DOM node
    handle.sync({ ...node }, makePayload({ subscriptions: { n1: { disconnect: 'alert' } } }));
    expect(host.querySelector('select[name="tg_node_disconnect"]')).toBe(selBefore);

    // Real change while focused must defer DOM recreation until focusout leaves listEl
    selBefore?.focus();
    handle.sync(
      { ...node },
      makePayload({ subscriptions: { n1: { disconnect: 'alert_and_recovery' } } })
    );
    expect(host.querySelector('select[name="tg_node_disconnect"]')).toBe(selBefore);

    selBefore?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    const selAfter = host.querySelector<HTMLSelectElement>('select[name="tg_node_disconnect"]');
    expect(selAfter?.value).toBe('alert_and_recovery');

    handle.cleanup();
  });

  it('keeps telegramSettingsTab bulk select DOM node alive on change', () => {
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onTelegramSaveSettings: vi.fn().mockResolvedValue(null),
      onTelegramTest: vi.fn().mockResolvedValue({ ok: true }),
      onTelegramBulkSave: vi.fn().mockResolvedValue(null)
    });
    panel.setRole(true);
    panel.openSubTab('telegram');
    document.body.appendChild(panel.element);

    const nodes: TopologyNode[] = [{ id: 'r1', name: 'R1', type: 'router', status: 'up' }];
    const payload = makePayload({ subscriptions: { r1: { disconnect: 'alert' } } });
    panel.updateTelegram(payload, nodes, []);

    const rowChk = panel.element.querySelector(
      '.sb-tg-table tbody input[type="checkbox"]'
    ) as HTMLInputElement;
    rowChk.click();

    const bulkSel = panel.element.querySelector('#sb-tg-bulk-sel-disconnect') as HTMLSelectElement;
    bulkSel.focus();
    bulkSel.value = 'off';
    bulkSel.dispatchEvent(new Event('change'));

    expect(panel.element.querySelector('#sb-tg-bulk-sel-disconnect')).toBe(bulkSel);
    panel.destroy();
  });

  it('guards invalid mid-edit drafts in settingsPanel.update()', () => {
    const panel = createSettingsPanel({ onSave: vi.fn().mockResolvedValue(null) });
    panel.setRole(true);
    panel.openSubTab('general');
    document.body.appendChild(panel.element);

    const baseSettings = {
      thresholds: DEFAULT_THRESHOLDS,
      name_order: ['custom', 'router', 'host'] as const,
      defaults: {
        thresholds: DEFAULT_THRESHOLDS,
        name_order: ['custom', 'router', 'host'] as const,
        runtime: {
          site_name: 'Homelab',
          topology_ui_refresh_seconds: 30,
          offline_retention_hours: 336,
          retention_days: 7,
          db_cleanup_hour: 0
        }
      },
      runtime: {
        site_name: 'Homelab',
        topology_ui_refresh_seconds: 30,
        offline_retention_hours: 336,
        retention_days: 7,
        db_cleanup_hour: 0
      },
      runtime_sources: {
        site_name: 'env' as const,
        topology_ui_refresh_seconds: 'env' as const,
        offline_retention_hours: 'env' as const,
        retention_days: 'env' as const,
        db_cleanup_hour: 'env' as const
      }
    };
    panel.update(baseSettings);
    const numInput = panel.element.querySelector(
      '#sb-settings-general-panel input[type="number"]'
    ) as HTMLInputElement;
    numInput.value = '';
    numInput.dispatchEvent(new Event('input', { bubbles: true }));
    panel.update({
      ...baseSettings,
      runtime: { ...baseSettings.runtime, site_name: 'Other' }
    });
    expect(
      panel.element.querySelector<HTMLInputElement>(
        '#sb-settings-general-panel input[type="number"]'
      )?.value
    ).toBe('');

    panel.destroy();
  });

  it('uses concise telegramLabel "Calidad de enlace" for link_quality', () => {
    const desc = ALERT_CATEGORY_REGISTRY.find((c) => c.id === 'link_quality');
    expect(desc?.telegramLabel).toBe('Calidad de enlace');
  });
});
