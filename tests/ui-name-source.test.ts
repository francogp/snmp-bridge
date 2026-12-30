// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { OuiResolver } from '../src/server/portClassifier.ts';
import { createNodePusher } from '../src/server/topologyNodeMerge.ts';
import { DEFAULT_THRESHOLDS, type SettingsApiPayload } from '../src/shared/thresholds.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { appendNameSourceSelector } from '../src/ui/detailNameSource.ts';
import { createSettingsPanel } from '../src/ui/settingsPanel.ts';

const BASE_NODE: TopologyNode = {
  id: 'dev:B0:78:39:D2:A6:9A',
  type: 'wifi_client',
  name: 'Aire - Sala PC',
  ip: '192.168.88.6',
  mac: 'B0:78:39:D2:A6:9A',
  router_comment: 'Aire - Sala PC',
  host_name: 'net_ac_A69A'
};

describe('Option A name source selector, settings priority card, and pusher merge', () => {
  it('renders 4 radios, disables empty options, and disables all in readOnly mode', () => {
    const host = document.createElement('div');
    const cleanup = appendNameSourceSelector(
      host,
      { ...BASE_NODE, custom_name: null, name_source: 'auto' },
      ['custom', 'router', 'host'],
      undefined,
      true
    );
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(4);
    expect(radios[0]?.checked).toBe(true);
    expect(radios.every((r) => r.disabled)).toBe(true);
    expect(host.textContent).toContain('Automático (Router)');
    cleanup();
  });

  it('calls onSaveNameSource on change and reverts radio check on failed save', async () => {
    const host = document.createElement('div');
    const onSave = vi.fn().mockResolvedValue(false);
    const cleanup = appendNameSourceSelector(
      host,
      { ...BASE_NODE, custom_name: null, name_source: 'auto' },
      ['custom', 'router', 'host'],
      onSave,
      false
    );
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    const customRadio = radios.find((r) => r.value === 'custom');
    const hostRadio = radios.find((r) => r.value === 'host');
    const autoRadio = radios.find((r) => r.value === 'auto');
    expect(customRadio?.disabled).toBe(true);
    expect(hostRadio?.disabled).toBe(false);

    if (hostRadio) {
      hostRadio.checked = true;
      hostRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(onSave).toHaveBeenCalledWith('dev:B0:78:39:D2:A6:9A', 'host');
    expect(autoRadio?.checked).toBe(true);
    expect(hostRadio?.checked).toBe(false);
    cleanup();
  });

  it('emits name_order patch from settingsPanel priority card presets', async () => {
    const onSave = vi.fn().mockResolvedValue(null);
    const panel = createSettingsPanel({ onSave });
    const runtime = {
      site_name: 'Homelab',
      topology_ui_refresh_seconds: 30,
      offline_retention_hours: 72,
      retention_days: 30,
      db_cleanup_hour: 3
    };
    const payload: SettingsApiPayload = {
      thresholds: DEFAULT_THRESHOLDS,
      name_order: ['custom', 'router', 'host'],
      defaults: {
        thresholds: DEFAULT_THRESHOLDS,
        runtime,
        name_order: ['custom', 'router', 'host']
      },
      runtime,
      runtime_sources: {
        site_name: 'env',
        topology_ui_refresh_seconds: 'env',
        offline_retention_hours: 'env',
        retention_days: 'env',
        db_cleanup_hour: 'env'
      }
    };
    panel.update(payload, true);
    const presets = [...panel.element.querySelectorAll<HTMLButtonElement>('.sb-name-order-preset')];
    expect(presets).toHaveLength(3);
    presets[2]?.click(); // Router -> Equipo -> Local
    const saveBtn = panel.element.querySelector<HTMLButtonElement>('#sb-settings-save');
    expect(saveBtn?.disabled).toBe(false);
    saveBtn?.click();
    expect(onSave).toHaveBeenCalledWith({ name_order: ['router', 'host', 'custom'] });
    panel.destroy();
  });

  it('never copies router_comment into host_name and recomputes name on mergeNodes', () => {
    const seen = new Set<string>();
    const nodes: TopologyNode[] = [];
    const oui = { lookup: () => null } as unknown as OuiResolver;
    const push = createNodePusher(seen, nodes, undefined, oui, undefined, [
      'custom',
      'router',
      'host'
    ]);
    push({
      ...BASE_NODE,
      name: 'Aire - Sala PC',
      router_comment: 'Aire - Sala PC',
      host_name: undefined,
      source: 'anchored+arp'
    });
    expect(nodes[0]?.host_name).toBeUndefined();
    push({
      ...BASE_NODE,
      name: 'net_ac_A69A',
      router_comment: undefined,
      host_name: 'net_ac_A69A',
      name_source: 'host',
      source: 'fdb'
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.router_comment).toBe('Aire - Sala PC');
    expect(nodes[0]?.host_name).toBe('net_ac_A69A');
    expect(nodes[0]?.name).toBe('net_ac_A69A');
  });
});
