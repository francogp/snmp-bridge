// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyPayload } from '../src/shared/types.ts';
import { mountTopologyWidget } from '../src/ui/plugin.ts';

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
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/topology/prefs')) {
        if (init?.method === 'PUT')
          return new Response('{"expand_all_hosts":true}', { status: 200 });
        return new Response('{"expand_all_hosts":false}', { status: 200 });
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
