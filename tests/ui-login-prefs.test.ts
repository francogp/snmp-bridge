// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { type AuthSessionPayload, isAuthSessionPayload } from '../src/shared/auth.ts';
import { DEFAULT_THRESHOLDS, type SettingsApiPayload } from '../src/shared/thresholds.ts';
import type { HistoryPayload, TopologyNode, TopologyPayload } from '../src/shared/types.ts';
import { destroyDetailPanel, renderDetailPanel } from '../src/ui/detailPanel.ts';
import { renderNodeHistoryCharts } from '../src/ui/historyView.ts';
import {
  MAX_EXPANDED_PARENTS,
  readLocalTopologyPrefs,
  writeLocalTopologyPrefs
} from '../src/ui/localPrefs.ts';
import { createLoginView } from '../src/ui/loginView.ts';
import { mountTopologyWidget } from '../src/ui/plugin.ts';
import { renderTopologyNode } from '../src/ui/rendererCards.ts';

const SAMPLE_TOPO: TopologyPayload = {
  nodes: [
    { id: 'r1', name: 'Router', type: 'router', ip: '192.168.88.1', status: 'up', cpu_pct: 12 },
    {
      id: 'dev:aa:bb:cc:dd:ee:ff',
      name: 'Workstation',
      type: 'host',
      ip: '192.168.88.50',
      mac: 'aa:bb:cc:dd:ee:ff',
      status: 'down',
      wol_enabled: true
    }
  ],
  links: [{ source: 'r1', target: 'dev:aa:bb:cc:dd:ee:ff', status: 'down' }]
};

const SAMPLE_HISTORY: HistoryPayload = {
  hours: 24,
  bucket_seconds: 300,
  router: [
    { ts: 1_700_000_000, cpu_pct_avg: 10, cpu_pct_max: 20 },
    { ts: 1_700_003_600, cpu_pct_avg: 15, cpu_pct_max: 25 }
  ]
};

const makeJson = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });

const reqUrl = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

const flushMicrotasks = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 25));
};

describe('localPrefs', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('persists prefs, caps expanded_parents at 256, and recovers from corrupt JSON', () => {
    const base = 'http://prefs-test.local';
    expect(readLocalTopologyPrefs(base)).toEqual({
      expand_all_hosts: false,
      show_status_ear: true,
      expanded_parents: [],
      history_hours: 24
    });

    const many = Array.from({ length: MAX_EXPANDED_PARENTS + 40 }, (_, i) => `p${String(i)}`);
    writeLocalTopologyPrefs(base, {
      expand_all_hosts: true,
      show_status_ear: false,
      expanded_parents: many,
      history_hours: 168
    });

    const loaded = readLocalTopologyPrefs(base);
    expect(loaded.expand_all_hosts).toBe(true);
    expect(loaded.show_status_ear).toBe(false);
    expect(loaded.expanded_parents).toHaveLength(MAX_EXPANDED_PARENTS);
    expect(loaded.expanded_parents[0]).toBe('p0');
    expect(loaded.history_hours).toBe(168);

    window.localStorage.setItem(`sb_expanded_parents:${base}`, '{not-json');
    window.localStorage.setItem(`sb_pref_history_hours:${base}`, '9999');
    const recovered = readLocalTopologyPrefs(base);
    expect(recovered.expanded_parents).toEqual([]);
    expect(recovered.history_hours).toBe(24);
  });
});

describe('loginView (Option B)', () => {
  it('renders generic placeholder, toggles password, validates errors, and supports viewer cancel', async () => {
    const onSubmit = vi.fn(async () => {});
    const onCancel = vi.fn();
    const view = createLoginView({
      siteName: 'Homelab',
      embed: false,
      publicViewerEnabled: true,
      initialNotice: 'Sesión expirada',
      onSubmit,
      onCancelToViewer: onCancel
    });
    document.body.appendChild(view.element);

    const userInput = view.element.querySelector<HTMLInputElement>('#sb-login-username');
    const passInput = view.element.querySelector<HTMLInputElement>('#sb-login-password');
    const toggleBtn = view.element.querySelector<HTMLButtonElement>('.sb-login-toggle-pass');
    const cancelBtn = view.element.querySelector<HTMLButtonElement>('.sb-login-cancel');
    const form = view.element.querySelector<HTMLFormElement>('form');

    expect(userInput?.placeholder).toBe('Tu usuario');
    expect(view.element.textContent).toContain('Sesión expirada');
    expect(cancelBtn?.textContent).toBe('Volver a solo lectura');

    toggleBtn?.click();
    expect(passInput?.type).toBe('text');
    toggleBtn?.click();
    expect(passInput?.type).toBe('password');

    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(userInput?.getAttribute('aria-invalid')).toBe('true');
    expect(onSubmit).not.toHaveBeenCalled();

    if (userInput && passInput) {
      userInput.value = 'admin';
      passInput.value = 'secret-pass';
    }
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();
    expect(onSubmit).toHaveBeenCalledWith('admin', 'secret-pass');

    cancelBtn?.click();
    expect(onCancel).toHaveBeenCalledOnce();

    view.destroy();
  });

  it('collapses to single column when embed=true', () => {
    const view = createLoginView({
      siteName: 'CEVT',
      embed: true,
      publicViewerEnabled: false,
      onSubmit: async () => {}
    });
    expect(view.element.classList.contains('sb-login-embed')).toBe(true);
    expect(view.element.querySelector('.sb-login-brand')).toBeNull();
    view.destroy();
  });
});

describe('detailPanel & rendererCards viewer gating', () => {
  it('rebuilds detailPanel when readOnly flips from false to true', () => {
    const panel = document.createElement('aside');
    const node = SAMPLE_TOPO.nodes[0] as TopologyNode;

    renderDetailPanel(
      panel,
      node,
      undefined,
      () => {},
      vi.fn(async () => true),
      vi.fn(async () => true)
    );
    expect(panel.querySelector('.sb-dp-alias-input')).not.toBeNull();
    expect(panel.querySelector('fieldset.sb-dp-alert-mode')).not.toBeNull();

    renderDetailPanel(
      panel,
      node,
      undefined,
      () => {},
      vi.fn(async () => true),
      vi.fn(async () => true),
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      { readOnly: true }
    );
    expect(panel.querySelector('.sb-dp-alias-input')).toBeNull();
    expect(panel.querySelector('fieldset.sb-dp-alert-mode')).toBeNull();
    destroyDetailPanel(panel);
  });

  it('omits interactive WoL anchor tab on canvas when onWakeNode is omitted', () => {
    const wolNode = SAMPLE_TOPO.nodes[1] as TopologyNode;
    const layerViewer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const layerAdmin = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const baseCb = {
      expandedParents: new Set<string>(),
      expandAllHosts: true,
      isDragging: () => false,
      shouldSelect: () => false,
      onSelectNode: () => {},
      onToggleExpand: () => {},
      onHoverNode: () => {},
      onLeaveNode: () => {}
    };

    renderTopologyNode(layerViewer, wolNode, { x: 0, y: 0 }, undefined, 0, 0, baseCb);
    expect(layerViewer.querySelector('.sb-anchor-tab-interactive')).toBeNull();

    renderTopologyNode(layerAdmin, wolNode, { x: 0, y: 0 }, undefined, 0, 0, {
      ...baseCb,
      onWakeNode: () => {}
    });
    expect(layerAdmin.querySelector('.sb-anchor-tab-interactive')).not.toBeNull();
  });

  it('renders X-axis timestamps and dynamic range heading on history charts', () => {
    const host = document.createElement('div');
    renderNodeHistoryCharts(host, SAMPLE_TOPO.nodes[0] as TopologyNode, {
      ...SAMPLE_HISTORY,
      hours: 168
    });
    expect(host.querySelector('.sb-detail-charts-heading')?.textContent).toBe('Histórico (7d)');
    const svg = host.querySelector('.sb-chart-svg');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 400 136');
    expect(svg?.querySelectorAll('text').length).toBeGreaterThanOrEqual(4);
  });
});

describe('plugin auth lifecycle & history caching', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows fail-closed retry UI on auth bootstrap 500 and recovers on retry', async () => {
    let attempts = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = reqUrl(input);
      if (url.includes('/topology/auth/session')) {
        attempts += 1;
        if (attempts === 1) return makeJson({ detail: 'boom' }, 500);
        return makeJson({
          authenticated: false,
          username: null,
          role: null,
          expires_at: null,
          public_viewer_enabled: false
        } satisfies AuthSessionPayload);
      }
      return makeJson(SAMPLE_TOPO);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, { fetcher: mockFetch });
    await flushMicrotasks();

    const retryBtn = container.querySelector<HTMLButtonElement>('#sb-auth-retry');
    expect(retryBtn).not.toBeNull();
    expect(mockFetch.mock.calls.some(([u]) => reqUrl(u).includes('/topology/data'))).toBe(false);

    retryBtn?.click();
    await flushMicrotasks();
    expect(container.querySelector('.sb-login-root')).not.toBeNull();
    expect(container.querySelector('#sb-login-username')).not.toBeNull();

    // visibilitychange must not fetch while login view is active
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(mockFetch.mock.calls.some(([u]) => reqUrl(u).includes('/topology/data'))).toBe(false);

    handle.destroy();
  });

  it('preserves localStorage panel & layout prefs across logout and handles 401 expiry', async () => {
    const baseUrl = 'http://auth-preserve.local';
    window.localStorage.setItem(`sb_legend_collapsed:${baseUrl}`, '1');
    window.localStorage.setItem(`sb_pref_expand_all:${baseUrl}`, '1');

    let return401 = false;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = reqUrl(input);
      if (url.includes('/topology/auth/session')) {
        return makeJson({
          authenticated: true,
          username: 'admin',
          role: 'admin',
          expires_at: 9_999_999_999,
          public_viewer_enabled: false
        } satisfies AuthSessionPayload);
      }
      if (url.includes('/topology/auth/logout')) {
        return makeJson({
          authenticated: false,
          username: null,
          role: null,
          expires_at: null,
          public_viewer_enabled: false
        } satisfies AuthSessionPayload);
      }
      if (return401 && url.includes('/topology/data')) {
        return makeJson({ detail: 'expired' }, 401);
      }
      if (url.includes('/topology/history')) {
        return makeJson(SAMPLE_HISTORY, 200, { ETag: '"hist-24"' });
      }
      return makeJson(SAMPLE_TOPO);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, { baseUrl, fetcher: mockFetch });
    await flushMicrotasks();

    return401 = true;
    await handle.refresh();
    await flushMicrotasks();

    expect(container.querySelector('.sb-login-notice')?.textContent).toContain('sesión caducó');
    expect(window.localStorage.getItem(`sb_legend_collapsed:${baseUrl}`)).toBe('1');
    expect(window.localStorage.getItem(`sb_pref_expand_all:${baseUrl}`)).toBe('1');
    handle.destroy();
  });

  it('sends If-None-Match per history range, handles 304, and downgrades on 403 in public viewer mode', async () => {
    const historyHeaders: string[] = [];
    let sessionRole: 'admin' | 'viewer' = 'admin';
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = reqUrl(input);
      if (url.includes('/topology/auth/session')) {
        return makeJson({
          authenticated: sessionRole === 'admin',
          username: sessionRole === 'admin' ? 'admin' : null,
          role: sessionRole === 'admin' ? 'admin' : null,
          expires_at: null,
          public_viewer_enabled: true
        } satisfies AuthSessionPayload);
      }
      if (url.includes('/topology/history')) {
        const hdr = new Headers(init?.headers).get('If-None-Match') ?? '';
        historyHeaders.push(`${url}|${hdr}`);
        if (hdr === '"hist-24"') return new Response(null, { status: 304 });
        return makeJson(SAMPLE_HISTORY, 200, { ETag: '"hist-24"' });
      }
      if (url.includes('/topology/refresh')) {
        sessionRole = 'viewer';
        return makeJson({ detail: 'Admin required' }, 403);
      }
      return makeJson(SAMPLE_TOPO);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, { fetcher: mockFetch });
    await flushMicrotasks();

    // First click loads history and caches ETag; second click sends If-None-Match: "hist-24"
    container.querySelector<HTMLButtonElement>('#sb-tab-hist')?.click();
    await flushMicrotasks();
    container.querySelector<HTMLButtonElement>('#sb-tab-hist')?.click();
    await flushMicrotasks();
    expect(historyHeaders.some((h) => h.includes('hours=24|"hist-24"'))).toBe(true);

    // Trigger refresh returning 403 -> downgrades to viewer read-only UI
    container.querySelector<HTMLButtonElement>('#sb-btn-refresh')?.click();
    await flushMicrotasks();
    expect(container.querySelector<HTMLButtonElement>('#sb-tab-settings')?.hidden).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('#sb-btn-login')?.hidden).toBe(false);

    handle.destroy();
  });

  it('validates AuthSessionPayload strictly via isAuthSessionPayload()', () => {
    expect(
      isAuthSessionPayload({
        authenticated: true,
        username: 'francogp',
        role: 'admin',
        expires_at: 1_800_000_000,
        public_viewer_enabled: false
      })
    ).toBe(true);
    expect(
      isAuthSessionPayload({
        authenticated: false,
        username: null,
        role: null,
        expires_at: null,
        public_viewer_enabled: true
      })
    ).toBe(true);
    expect(isAuthSessionPayload(null)).toBe(false);
    expect(isAuthSessionPayload({ authenticated: true, role: 'superadmin' })).toBe(false);
    expect(
      isAuthSessionPayload({
        authenticated: false,
        username: null,
        role: null,
        expires_at: Number.NaN,
        public_viewer_enabled: false
      })
    ).toBe(false);
  });

  it('skips /topology/auth/session with initialSession and lazily hydrates hidden tabs on click', async () => {
    const requestedUrls: string[] = [];
    const runtime = {
      site_name: 'Homelab',
      topology_ui_refresh_seconds: 30,
      offline_retention_hours: 168,
      retention_days: 30,
      db_cleanup_hour: 4
    };
    const settingsPayload: SettingsApiPayload = {
      thresholds: DEFAULT_THRESHOLDS,
      name_order: ['custom', 'router', 'host'],
      defaults: {
        thresholds: DEFAULT_THRESHOLDS,
        name_order: ['custom', 'router', 'host'],
        runtime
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
    const initialSession: AuthSessionPayload = {
      authenticated: true,
      username: 'admin',
      role: 'admin',
      expires_at: 1_900_000_000,
      public_viewer_enabled: false
    };
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = reqUrl(input);
      requestedUrls.push(url);
      if (url.includes('/topology/settings')) return makeJson(settingsPayload);
      if (url.includes('/topology/history')) return makeJson(SAMPLE_HISTORY);
      return makeJson(SAMPLE_TOPO);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const handle = mountTopologyWidget(container, { initialSession, fetcher: mockFetch });
    await flushMicrotasks();

    // Zero-RTT: auth/session endpoint was not fetched.
    expect(requestedUrls.some((u) => u.includes('/topology/auth/session'))).toBe(false);
    // Topology rendered while hidden settings and history views stay unpopulated.
    expect(container.querySelectorAll('.sb-layer-nodes > g').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.sb-settings-row')).toHaveLength(0);
    expect(container.querySelector('.sb-chart-grid')?.children.length ?? 0).toBe(0);

    // Opening Settings tab hydrates settingsPanel DOM on demand.
    container.querySelector<HTMLButtonElement>('#sb-tab-settings')?.click();
    await flushMicrotasks();
    expect(container.querySelectorAll('.sb-settings-row').length).toBeGreaterThan(0);

    // Even if a node detail panel is opened while on topo tab, hidden chart grid stays empty.
    container.querySelector<HTMLButtonElement>('#sb-tab-topo')?.click();
    const routerEl = container.querySelector<SVGGElement>('g[data-node-id="r1"]');
    routerEl?.dispatchEvent(
      new MouseEvent('pointerdown', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    routerEl?.dispatchEvent(
      new MouseEvent('pointerup', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    routerEl?.dispatchEvent(
      new MouseEvent('click', { clientX: 10, clientY: 10, button: 0, bubbles: true })
    );
    await flushMicrotasks();
    expect(container.querySelector('.sb-chart-grid')?.children.length ?? 0).toBe(0);

    // Opening History tab renders chart cards on demand.
    container.querySelector<HTMLButtonElement>('#sb-tab-hist')?.click();
    await flushMicrotasks();
    expect(container.querySelectorAll('.sb-chart-card').length).toBeGreaterThan(0);

    handle.destroy();
  });
});
