// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { AuthSessionPayload } from '../src/shared/auth.ts';
import { DEFAULT_THRESHOLDS, type SettingsApiPayload } from '../src/shared/thresholds.ts';
import type { TopologyPayload } from '../src/shared/types.ts';
import { mountTopologyWidget } from '../src/ui/plugin.ts';
import { createSettingsPanel } from '../src/ui/settingsPanel.ts';

const ADMIN_SESSION: AuthSessionPayload = {
  authenticated: true,
  username: 'admin',
  role: 'admin',
  expires_at: 9_999_999_999,
  public_viewer_enabled: false
};

const adminSessionResponse = (): Response =>
  new Response(JSON.stringify(ADMIN_SESSION), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });

describe('ui/plugin interactions', () => {
  it('handles pan, zoom, tab switching, fit, expand toggle, refresh cooldown, and 304 responses', async () => {
    const payload: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'Router', type: 'router', ip: '192.168.88.1', status: 'up' },
        { id: 'h1', name: 'Host1', type: 'host', ip: '192.168.88.10', status: 'up' }
      ],
      links: [{ source: 'r1', target: 'h1', status: 'up' }]
    };

    let dataCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) {
        return adminSessionResponse();
      }
      if (url.includes('/topology/history')) {
        return new Response('{"router":[]}', { status: 200 });
      }
      if (url.includes('/topology/refresh')) {
        return new Response(JSON.stringify({ triggered: false, cooldown_seconds: 0 }), {
          status: 200
        });
      }
      dataCalls += 1;
      if (dataCalls >= 2) {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: '"etag1"' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'TestSite',
      refreshIntervalMs: 60_000,
      theme: 'auto',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();
    await handle.refresh();

    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    if (svg) {
      svg.setPointerCapture = vi.fn();
      svg.releasePointerCapture = vi.fn();
    }
    svg?.dispatchEvent(new MouseEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true }));
    svg?.dispatchEvent(new MouseEvent('pointermove', { clientX: 30, clientY: 30, bubbles: true }));
    svg?.dispatchEvent(new MouseEvent('pointerup', { clientX: 30, clientY: 30, bubbles: true }));
    svg?.dispatchEvent(
      new WheelEvent('wheel', { deltaY: 100, clientX: 50, clientY: 50, bubbles: true })
    );

    const buttons = [...container.querySelectorAll('button')];
    const histBtn = buttons.find((b) => b.textContent?.includes('Historico'));
    const topoBtn = buttons.find((b) => b.textContent?.includes('Topologia'));
    const fitBtn = buttons.find((b) => b.textContent?.includes('Centrar'));
    const refreshBtn = buttons.find((b) => b.textContent?.includes('Refrescar'));
    const expandChk = container.querySelector<HTMLInputElement>('input[type="checkbox"]');

    histBtn?.click();
    fitBtn?.click();
    topoBtn?.click();
    if (expandChk) {
      expandChk.checked = true;
      expandChk.dispatchEvent(new Event('change'));
    }
    refreshBtn?.click();

    await new Promise((r) => setTimeout(r, 20));
    handle.destroy();
    container.remove();
    expect(mockFetch).toHaveBeenCalled();
  });

  it('keeps detail panel fieldset and history charts intact across unchanged poll refreshes', async () => {
    const payload: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'Router', type: 'router', ip: '192.168.88.1', status: 'up', cpu_pct: 10 }
      ],
      links: []
    };
    const historyPayload = {
      router: [
        { ts: 1700000000, cpu_pct_avg: 10, cpu_pct_max: 15 },
        { ts: 1700000300, cpu_pct_avg: 12, cpu_pct_max: 18 }
      ]
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) {
        return adminSessionResponse();
      }
      if (url.includes('/topology/history')) {
        return new Response(JSON.stringify(historyPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/topology/settings')) {
        return new Response('{}', { status: 404 });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'TestSite',
      refreshIntervalMs: 60_000,
      theme: 'dark',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();
    await new Promise((r) => setTimeout(r, 20));

    const routerNodeEl = container.querySelector<SVGGElement>('g[data-node-id="r1"]');
    expect(routerNodeEl).not.toBeNull();
    routerNodeEl?.dispatchEvent(
      new MouseEvent('pointerdown', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    routerNodeEl?.dispatchEvent(
      new MouseEvent('pointerup', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    routerNodeEl?.dispatchEvent(
      new MouseEvent('click', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    await new Promise((r) => setTimeout(r, 20));

    const detailPanel = container.querySelector<HTMLElement>('.sb-detail-panel');
    expect(detailPanel).not.toBeNull();
    const fs = detailPanel?.querySelector('fieldset');
    const charts = detailPanel?.querySelector('.sb-detail-charts');
    expect(fs).not.toBeNull();
    expect(charts).not.toBeNull();
    if (detailPanel) detailPanel.scrollTop = 80;

    await handle.refresh();
    expect(detailPanel?.querySelector('fieldset')).toBe(fs);
    expect(detailPanel?.querySelector('.sb-detail-charts')).toBe(charts);
    expect(detailPanel?.scrollTop).toBe(80);

    handle.destroy();
    container.remove();
  });

  it('moves selection aura in place without rebuilding SVG layer on select, switch, or close', async () => {
    const payload: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'Router', type: 'router', ip: '192.168.88.1', status: 'up', cpu_pct: 10 },
        { id: 'h1', name: 'Host1', type: 'host', ip: '192.168.88.10', status: 'up' }
      ],
      links: [{ source: 'r1', target: 'h1', status: 'up' }]
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) {
        return adminSessionResponse();
      }
      if (url.includes('/topology/history')) {
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/topology/settings')) {
        return new Response('{}', { status: 404 });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'TestSite',
      refreshIntervalMs: 60_000,
      theme: 'dark',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();
    await new Promise((r) => setTimeout(r, 20));

    const nodeLayer = container.querySelector('.sb-layer-nodes');
    const card1 = container.querySelector<SVGGElement>('g[data-node-id="r1"]');
    const card2 = container.querySelector<SVGGElement>('g[data-node-id="h1"]');
    expect(nodeLayer).not.toBeNull();
    expect(card1).not.toBeNull();
    expect(card2).not.toBeNull();

    const clickCard = (el: SVGGElement | null): void => {
      el?.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 10, clientY: 10, button: 0, bubbles: true })
      );
      el?.dispatchEvent(
        new MouseEvent('pointerup', { clientX: 10, clientY: 10, button: 0, bubbles: true })
      );
      el?.dispatchEvent(
        new MouseEvent('click', { clientX: 10, clientY: 10, button: 0, bubbles: true })
      );
    };

    // Select card 1
    clickCard(card1);
    expect(container.querySelector('.sb-layer-nodes')).toBe(nodeLayer);
    expect(container.querySelector('g[data-node-id="r1"]')).toBe(card1);
    expect(card1?.classList.contains('sb-node-selected')).toBe(true);
    expect(card1?.querySelector('.sb-selection-aura')).not.toBeNull();

    // Switch to card 2
    clickCard(card2);
    expect(container.querySelector('.sb-layer-nodes')).toBe(nodeLayer);
    expect(container.querySelector('g[data-node-id="h1"]')).toBe(card2);
    expect(card1?.classList.contains('sb-node-selected')).toBe(false);
    expect(card1?.querySelector('.sb-selection-aura')).toBeNull();
    expect(card2?.classList.contains('sb-node-selected')).toBe(true);
    expect(card2?.querySelector('.sb-selection-aura')).not.toBeNull();

    // Close detail panel
    const closeBtn = container.querySelector<HTMLButtonElement>('.sb-dp-close');
    closeBtn?.click();
    expect(container.querySelector('.sb-layer-nodes')).toBe(nodeLayer);
    expect(container.querySelector('.sb-selection-aura')).toBeNull();
    expect(card2?.classList.contains('sb-node-selected')).toBe(false);

    // Every input/select inside alertsPanel & detailPanel has id or name
    const missingNames = [...container.querySelectorAll('input, select')].filter(
      (el) => !el.getAttribute('id')?.trim() && !el.getAttribute('name')?.trim()
    );
    expect(missingNames).toHaveLength(0);

    // Every input/select inside settingsPanel has id or name
    const settingsPanel = createSettingsPanel({ onSave: vi.fn(async () => null) });
    const sampleRuntime: SettingsApiPayload['runtime'] = {
      site_name: 'Homelab',
      topology_ui_refresh_seconds: 30,
      offline_retention_hours: 72,
      db_cleanup_hour: 3,
      retention_days: 30
    };
    const settingsPayload: SettingsApiPayload = {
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
    };
    settingsPanel.update(settingsPayload, true);
    const missingSettingsNames = [
      ...settingsPanel.element.querySelectorAll('input, select')
    ].filter((el) => !el.getAttribute('id')?.trim() && !el.getAttribute('name')?.trim());
    expect(missingSettingsNames).toHaveLength(0);

    settingsPanel.destroy();
    handle.destroy();
    container.remove();
  });

  it('closes detail panel when switching to settings or history tabs', async () => {
    const payload: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'Router', type: 'router', ip: '192.168.88.1', status: 'up', cpu_pct: 10 }
      ],
      links: []
    };
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) {
        return adminSessionResponse();
      }
      if (url.includes('/topology/history')) {
        return new Response('{"router":[]}', { status: 200 });
      }
      if (url.includes('/topology/settings')) {
        return new Response('{}', { status: 404 });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'TestSite',
      refreshIntervalMs: 60_000,
      theme: 'dark',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();
    await new Promise((r) => setTimeout(r, 20));

    const openRouterDetail = (): void => {
      const nodeEl = container.querySelector<SVGGElement>('g[data-node-id="r1"]');
      expect(nodeEl).not.toBeNull();
      nodeEl?.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 10, clientY: 10, button: 0, bubbles: true })
      );
      nodeEl?.dispatchEvent(
        new MouseEvent('pointerup', { clientX: 10, clientY: 10, button: 0, bubbles: true })
      );
      nodeEl?.dispatchEvent(
        new MouseEvent('click', { clientX: 10, clientY: 10, button: 0, bubbles: true })
      );
    };

    const main = container.querySelector('.sb-main') as HTMLElement;
    const detailPanel = container.querySelector('.sb-detail-panel') as HTMLElement;
    const topoBtn = container.querySelector<HTMLButtonElement>('#sb-tab-topo');
    const histBtn = container.querySelector<HTMLButtonElement>('#sb-tab-hist');
    const settingsBtn = container.querySelector<HTMLButtonElement>('#sb-tab-settings');

    openRouterDetail();
    expect(detailPanel.style.display).not.toBe('none');
    expect(main.classList.contains('sb-detail-open')).toBe(true);

    settingsBtn?.click();
    expect(detailPanel.style.display).toBe('none');
    expect(main.classList.contains('sb-detail-open')).toBe(false);

    topoBtn?.click();
    openRouterDetail();
    expect(detailPanel.style.display).not.toBe('none');
    expect(main.classList.contains('sb-detail-open')).toBe(true);

    histBtn?.click();
    expect(detailPanel.style.display).toBe('none');
    expect(main.classList.contains('sb-detail-open')).toBe(false);

    handle.destroy();
    container.remove();
  });

  it('keeps merged MAC-link topology when an older in-flight GET /topology/data resolves later', async () => {
    const primaryId = 'dev:08:B3:39:19:27:89';
    const secondaryId = 'dev:08:B3:39:9C:27:89';
    const apNode: TopologyPayload['nodes'][number] = {
      id: 'ap1',
      name: 'AP1',
      type: 'ap',
      status: 'up',
      ip: '192.168.0.1',
      mac: '40:3F:8C:A1:08:94'
    };
    const primaryNode: TopologyPayload['nodes'][number] = {
      id: primaryId,
      name: 'POCO-F8-Ultra Franco',
      type: 'wifi_client',
      status: 'up',
      ip: '192.168.0.127',
      mac: '08:B3:39:19:27:89',
      band: '5G',
      saved: true
    };
    const secondaryNode: TopologyPayload['nodes'][number] = {
      id: secondaryId,
      name: 'POCO-F8-Ultra',
      type: 'wifi_client',
      status: 'up',
      ip: '192.168.0.232',
      mac: '08:B3:39:9C:27:89',
      band: '2.4G',
      saved: false,
      is_intruder: true
    };
    const primaryLink: TopologyPayload['links'][number] = {
      source: 'ap1',
      target: primaryId,
      status: 'up',
      label: '5G'
    };
    const secondaryLink: TopologyPayload['links'][number] = {
      source: 'ap1',
      target: secondaryId,
      status: 'up',
      label: '2.4G'
    };
    const stalePayload: TopologyPayload = {
      generated_at: 1000,
      collectors: {
        router: { online: true },
        switch: { online: false },
        wifi: { online: true },
        nvr: { online: false }
      },
      nodes: [apNode, primaryNode, secondaryNode],
      links: [primaryLink, secondaryLink]
    };
    const mergedPayload: TopologyPayload = {
      ...stalePayload,
      generated_at: 1005,
      nodes: [
        apNode,
        {
          ...primaryNode,
          linked_macs: ['08:B3:39:9C:27:89'],
          manual_linked_macs: ['08:B3:39:9C:27:89']
        }
      ],
      links: [primaryLink]
    };

    let dataCallCount = 0;
    let releaseSlowGet: () => void = () => {};
    let hasSlowGet = false;
    const seenIfNoneMatch: Array<string | null> = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) return adminSessionResponse();
      if (url.includes('/topology/history')) return new Response('{}', { status: 200 });
      if (url.includes('/topology/activity')) {
        return new Response(
          JSON.stringify({
            node_id: primaryId,
            from_ts: 0,
            to_ts: 1,
            retention_days: 30,
            uptime_pct: null,
            online_sec: 0,
            transitions: 0,
            intervals: []
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/topology/settings')) return new Response('{}', { status: 404 });
      if (url.includes('/topology/admin/device-profiles')) {
        return new Response(JSON.stringify({ profiles: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/topology/admin/vault/node/')) {
        return new Response(
          JSON.stringify({
            node_id: primaryId,
            device_profile_id: null,
            device_profile_protocols: [],
            bindings: []
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (url.includes('/topology/locations')) {
        return new Response(JSON.stringify({ locations: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/topology/node-identity')) {
        return new Response(JSON.stringify({ topology: mergedPayload, etag: '"merged-v2"' }), {
          status: 200,
          headers: { 'content-type': 'application/json', ETag: '"merged-v2"' }
        });
      }
      dataCallCount += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get('If-None-Match'));
      if (dataCallCount === 2) {
        await new Promise<void>((resolve) => {
          hasSlowGet = true;
          releaseSlowGet = resolve;
        });
        return new Response(JSON.stringify(stalePayload), {
          status: 200,
          headers: { 'content-type': 'application/json', ETag: '"stale-v1"' }
        });
      }
      if (dataCallCount === 3) {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(stalePayload), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: '"stale-v1"' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'TestSite',
      refreshIntervalMs: 60_000,
      theme: 'dark',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));

    const nodeEl = container.querySelector<SVGGElement>(`g[data-node-id="${primaryId}"]`);
    expect(nodeEl).not.toBeNull();
    nodeEl?.dispatchEvent(
      new MouseEvent('pointerdown', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    nodeEl?.dispatchEvent(
      new MouseEvent('pointerup', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    nodeEl?.dispatchEvent(
      new MouseEvent('click', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );

    const slowGetPromise = handle.refresh();
    await new Promise((r) => setTimeout(r, 10));
    expect(hasSlowGet).toBe(true);

    const macInput = container.querySelector<HTMLInputElement>('.sb-dp-maclink-input');
    const macBtn = container.querySelector<HTMLButtonElement>('.sb-dp-maclink-btn');
    expect(macInput).not.toBeNull();
    expect(macBtn).not.toBeNull();
    if (macInput) {
      macInput.value = '08:B3:39:9C:27:89';
      macInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    macBtn?.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector(`g[data-node-id="${secondaryId}"]`)).toBeNull();

    releaseSlowGet();
    await slowGetPromise;
    await new Promise((r) => setTimeout(r, 10));

    expect(container.querySelector(`g[data-node-id="${secondaryId}"]`)).toBeNull();
    expect(container.querySelector('.sb-dp-maclink-val')?.textContent).toBe('08:B3:39:9C:27:89');

    await handle.refresh();
    expect(seenIfNoneMatch[2]).toBe('"merged-v2"');

    handle.destroy();
    container.remove();
  });

  it('keeps histSwitchSelect option DOM nodes stable across 304 Not Modified revalidation', async () => {
    const historyPayload = {
      hours: 24,
      router: [{ ts: 1000, cpu_pct: 10, mem_used_pct: 20, uptime_sec: 100, temp_c: 40 }],
      devices: {},
      interfaces: {}
    };
    const topologyPayload: TopologyPayload = {
      nodes: [{ id: 'r1', name: 'CoreRouter', type: 'router', status: 'up', ip: '192.168.88.1' }],
      links: []
    };
    let histCalls = 0;
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/topology/auth/session')) {
        return adminSessionResponse();
      }
      if (url.includes('/topology/history')) {
        histCalls += 1;
        if (histCalls === 1) {
          return new Response(JSON.stringify(historyPayload), {
            status: 200,
            headers: { 'content-type': 'application/json', ETag: '"hist-v1"' }
          });
        }
        return new Response(null, { status: 304, headers: { ETag: '"hist-v1"' } });
      }
      if (url.includes('/topology/settings')) {
        return new Response('{}', { status: 404 });
      }
      return new Response(JSON.stringify(topologyPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'TestSite',
      refreshIntervalMs: 60_000,
      theme: 'dark',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    container.querySelector<HTMLButtonElement>('#sb-tab-hist')?.click();
    await new Promise((r) => setTimeout(r, 30));

    const swSelect = container.querySelector<HTMLSelectElement>('#sb-hist-switch-select');
    expect(swSelect).not.toBeNull();
    const firstOpt = swSelect?.options[0] ?? null;

    // Trigger tab switch back to hist -> hits cache + 304 Not Modified
    container.querySelector<HTMLButtonElement>('#sb-tab-topo')?.click();
    container.querySelector<HTMLButtonElement>('#sb-tab-hist')?.click();
    await new Promise((r) => setTimeout(r, 30));

    expect(histCalls).toBeGreaterThanOrEqual(2);
    expect(swSelect?.options[0]).toBe(firstOpt);

    handle.destroy();
    container.remove();
  });

  it('stabilizes camera viewBox by anchor on refresh without resetting zoom and resets on fitAll', async () => {
    const parseVb = (svg: SVGSVGElement | null): number[] =>
      (svg?.getAttribute('viewBox') ?? '')
        .trim()
        .split(/\s+/)
        .map((n) => Number.parseFloat(n));

    let payload: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'Core', type: 'router', status: 'up', ip: '192.168.88.1' },
        { id: 'sw1', name: 'SW1', type: 'switch', status: 'up', ip: '192.168.88.2' }
      ],
      links: [{ source: 'r1', target: 'sw1', status: 'up', label: 'ether2' }]
    };

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/auth/session')) return adminSessionResponse();
      if (url.includes('/topology/history')) return new Response('{"router":[]}', { status: 200 });
      if (url.includes('/topology/settings')) return new Response('{}', { status: 404 });
      if (url.includes('/topology/admin/vault/node/')) {
        return new Response(JSON.stringify({ node_id: 'node', bindings: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/topology/locations')) {
        return new Response(JSON.stringify({ locations: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, {
      siteName: 'AnchorSite',
      refreshIntervalMs: 60_000,
      theme: 'dark',
      embed: true,
      fetcher: mockFetch
    });
    await new Promise((r) => setTimeout(r, 20));
    await handle.refresh();
    await new Promise((r) => setTimeout(r, 20));

    const svg = container.querySelector<SVGSVGElement>('svg.sb-svg');
    const initialVb = parseVb(svg);
    expect(initialVb).toHaveLength(4);

    // Add a wide branch on refresh -> zoom (w, h) MUST stay preserved when !userMoved
    payload = {
      nodes: [
        ...payload.nodes,
        { id: 'sw2', name: 'SW2', type: 'switch', status: 'up', ip: '192.168.88.3' },
        { id: 'sw3', name: 'SW3', type: 'switch', status: 'up', ip: '192.168.88.4' }
      ],
      links: [
        ...payload.links,
        { source: 'r1', target: 'sw2', status: 'up', label: 'ether3' },
        { source: 'r1', target: 'sw3', status: 'up', label: 'ether4' }
      ]
    };
    await handle.refresh();
    await new Promise((r) => setTimeout(r, 20));

    const afterRefreshVb = parseVb(svg);
    expect(afterRefreshVb[2]).toBeCloseTo(initialVb[2] ?? 0, 2);
    expect(afterRefreshVb[3]).toBeCloseTo(initialVb[3] ?? 0, 2);

    // Explicit fitAll resets viewBox to fit all nodes (wider than initialVb)
    container.querySelector<HTMLButtonElement>('#sb-btn-fit')?.click();
    const fittedVb = parseVb(svg);
    expect(fittedVb[2] ?? 0).toBeGreaterThan(initialVb[2] ?? 0);

    handle.destroy();
    container.remove();
  });
});

describe('ui/index bootstrap', () => {
  it('mounts onto #app when present', async () => {
    const app = document.createElement('div');
    app.id = 'app';
    app.dataset.siteName = 'Homelab';
    app.dataset.refreshSeconds = '30';
    document.body.appendChild(app);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"nodes":[],"links":[]}', { status: 200 }))
    );
    await import('../src/ui/index.ts');
    expect(app.querySelector('.sb-topo-root')).not.toBeNull();
    app.remove();
    vi.unstubAllGlobals();
  });
});
