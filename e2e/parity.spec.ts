import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';

const SITE_NAME = 'Homelab';
const REFRESH_SEC = '30';
const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');
const LEGACY_HTML_PATH = resolve(process.cwd(), 'app', 'static', 'topology.html');
const PARITY_ETAG = '"parity-etag-1"';

const FIXTURE_TOPOLOGY = {
  nodes: [
    {
      id: 'router',
      name: 'MikroTik-Core',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      cpu_pct: 12,
      mem_used_pct: 38,
      temp_c: 44,
      uptime_sec: 86_400,
      details: {
        interfaces: [{ name: 'ether1-WAN', status: 'up', rx_mbps: 120, tx_mbps: 45 }]
      }
    },
    { id: 'wan:router:ether1-WAN', name: 'ether1-WAN', type: 'wan', status: 'up' },
    {
      id: 'switch',
      name: 'CoreSwitch',
      type: 'switch',
      ip: '192.168.88.2',
      status: 'up',
      ports_up: 2,
      ports_total: 4,
      details: {
        ports: [
          {
            port: 'Port1',
            display: 'Port1 (Uplink)',
            status: 'up',
            speed_mbps: 1000,
            rx_mbps: 100,
            tx_mbps: 30,
            is_uplink: true
          },
          { port: 'Port2', display: 'Port2 (LAN)', status: 'up', speed_mbps: 1000 }
        ]
      }
    },
    {
      id: 'nvr:main',
      name: 'NVR Pellegrini',
      type: 'nvr',
      ip: '192.168.88.34',
      status: 'up',
      mem_used_pct: 60,
      hdd_temp_c: 41,
      cameras_online: 1,
      cameras_total: 1,
      hdd: {
        status: 'ok',
        temp_c: 41,
        disks: [{ id: '1', status: 'ok', smart_status: 'ok', temp_c: 41 }]
      },
      details: {
        drives: [{ id: '1', status: 'ok', smart_status: 'ok', temp_c: 41, capacity_mb: 4_096_000 }],
        cameras: [{ id: '1', label: 'D1', name: 'Frente', ip: '192.168.88.50', online: true }]
      }
    },
    { id: 'cam:1', name: 'D1 Frente', type: 'camera', ip: '192.168.88.50', status: 'up' },
    {
      id: 'ap:main',
      name: 'Archer-AX55',
      type: 'ap',
      ip: '192.168.88.3',
      status: 'up',
      cpu_pct: 15,
      mem_used_pct: 42,
      details: {
        ports: [{ port: 'LAN1', status: 'up', speed_mbps: 1000, duplex: 'full' }]
      }
    },
    {
      id: 'wifi:phone',
      name: 'MyPhone',
      type: 'wifi_client',
      ip: '192.168.88.99',
      mac: 'AA:BB:CC:00:00:99',
      status: 'up',
      band: '5G',
      rssi: -60,
      tx_rate_mbps: 866
    }
  ],
  links: [
    {
      source: 'wan:router:ether1-WAN',
      target: 'router',
      label: 'ether1-WAN',
      status: 'up',
      rx_mbps: 120,
      tx_mbps: 45
    },
    { source: 'router', target: 'switch', label: 'Port1', status: 'up', rx_mbps: 100, tx_mbps: 30 },
    { source: 'switch', target: 'nvr:main', label: 'NVR', status: 'up' },
    { source: 'nvr:main', target: 'cam:1', status: 'up' },
    { source: 'router', target: 'ap:main', label: 'LAN AP', status: 'up' },
    { source: 'ap:main', target: 'wifi:phone', band: '5G', rssi: -60, status: 'up' }
  ],
  collectors: {
    router: { online: true, age_seconds: 5, online_count: 1, total_count: 1 },
    switch: { online: true, age_seconds: 6, online_count: 1, total_count: 1 },
    wifi: { online: true, stale: false, age_seconds: 10 },
    nvr: { online: true, stale: false, age_seconds: 12 }
  },
  generated_at: 1_700_000_000
};

const FIXTURE_HISTORY = {
  bucket_seconds: 300,
  hours: 24,
  router: [
    { ts: 100, cpu_pct_avg: 12, cpu_pct_max: 24, mem_used_pct_avg: 38 },
    { ts: 200, cpu_pct_avg: 16, cpu_pct_max: 28, mem_used_pct_avg: 40 }
  ],
  wans: {
    'ether1-WAN': [
      { ts: 100, rx_mbps_avg: 120, tx_mbps_avg: 45 },
      { ts: 200, rx_mbps_avg: 100, tx_mbps_avg: 35 }
    ]
  },
  devices: {
    'MikroTik-Core': [
      { ts: 100, cpu_pct_avg: 12, cpu_pct_max: 24, mem_used_pct_avg: 38 },
      { ts: 200, cpu_pct_avg: 16, cpu_pct_max: 28, mem_used_pct_avg: 40 }
    ]
  },
  switch_ports: {
    'Port1 (Uplink)': [
      { ts: 100, rx_mbps_avg: 100, tx_mbps_avg: 30 },
      { ts: 200, rx_mbps_avg: 95, tx_mbps_avg: 28 }
    ]
  }
};

function startParityServer(
  htmlPath: string,
  serveAssets: boolean
): Promise<{
  url: string;
  close: () => Promise<void>;
  getPrefs: () => boolean;
  getRefreshCount: () => number;
}> {
  let expandAllHosts = false;
  let refreshCount = 0;

  const srv: Server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (url.pathname === '/topology' && method === 'GET') {
      const html = readFileSync(htmlPath, 'utf8')
        .replaceAll('__UI_REFRESH_SECONDS__', REFRESH_SEC)
        .replaceAll('__REFRESH_SECONDS__', REFRESH_SEC)
        .replaceAll('__SITE_NAME__', SITE_NAME);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "frame-ancestors 'self' http://127.0.0.1:8080"
      });
      res.end(html);
      return;
    }
    if (url.pathname === '/topology/data' && method === 'GET') {
      if (req.headers['if-none-match'] === PARITY_ETAG) {
        res.writeHead(304, { ETag: PARITY_ETAG });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', ETag: PARITY_ETAG });
      res.end(JSON.stringify(FIXTURE_TOPOLOGY));
      return;
    }
    if (url.pathname === '/topology/history' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(FIXTURE_HISTORY));
      return;
    }
    if (url.pathname === '/topology/prefs' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ expand_all_hosts: expandAllHosts }));
      return;
    }
    if (url.pathname === '/topology/prefs' && method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          expand_all_hosts?: boolean;
        };
        expandAllHosts = Boolean(parsed.expand_all_hosts);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ expand_all_hosts: expandAllHosts }));
      });
      return;
    }
    if (url.pathname === '/topology/refresh' && method === 'POST') {
      refreshCount += 1;
      res.writeHead(200, { 'content-type': 'application/json', ETag: PARITY_ETAG });
      res.end(JSON.stringify({ triggered: true, refreshed: true, topology: FIXTURE_TOPOLOGY }));
      return;
    }
    if (serveAssets && url.pathname.startsWith('/assets/')) {
      const rel = url.pathname.replace(/^\/+/, '');
      const full = resolve(DIST_UI_DIR, rel);
      if (full === DIST_UI_DIR || full.startsWith(DIST_UI_DIR + sep)) {
        const mime = full.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : full.endsWith('.js')
            ? 'text/javascript; charset=utf-8'
            : 'application/octet-stream';
        res.writeHead(200, { 'content-type': mime });
        res.end(readFileSync(full));
        return;
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not Found' }));
  });

  return new Promise((resolveStart) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      resolveStart({
        url: `http://127.0.0.1:${String(port)}`,
        close: () => new Promise<void>((resolveClose) => srv.close(() => resolveClose())),
        getPrefs: () => expandAllHosts,
        getRefreshCount: () => refreshCount
      });
    });
  });
}

async function waitForTopology(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/topology`);
  await expect(page.locator('svg').first()).toBeVisible();
  await expect(page.locator('svg path').first()).toBeAttached();
}

test.describe('Playwright parity: main (legacy HTML) vs migracion (TS/Vite UI)', () => {
  test('header controls, legend, SVG nodes/links, detail panel, history, prefs, and refresh match', async ({
    browser
  }) => {
    const mainUrl = process.env.PARITY_MAIN_URL;
    const tsUrl = process.env.PARITY_TS_URL;

    const mainSrv = mainUrl ? null : await startParityServer(LEGACY_HTML_PATH, false);
    const tsSrv = tsUrl ? null : await startParityServer(join(DIST_UI_DIR, 'index.html'), true);
    const effectiveMainUrl = mainUrl ?? mainSrv?.url ?? '';
    const effectiveTsUrl = tsUrl ?? tsSrv?.url ?? '';

    const mainCtx = await browser.newContext();
    const tsCtx = await browser.newContext();
    const mainPage = await mainCtx.newPage();
    const tsPage = await tsCtx.newPage();

    try {
      await waitForTopology(mainPage, effectiveMainUrl);
      await waitForTopology(tsPage, effectiveTsUrl);
      if (tsSrv) {
        await expect(tsPage.locator('#app')).toHaveAttribute('data-refresh-seconds', REFRESH_SEC);
      }

      // 1. Header controls & button labels parity (normalize diacritics for Topología / Histórico 24h)
      const stripDiacritics = (text: string): string =>
        text
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase();
      const mainHeaderText = stripDiacritics(
        (await mainPage.locator('header').textContent()) ?? ''
      );
      const tsHeaderText = stripDiacritics((await tsPage.locator('header').textContent()) ?? '');
      for (const label of [
        'Refrescar',
        'Centrar todo',
        'Topologia',
        'Historico 24h',
        'Expandir hosts'
      ]) {
        expect(mainHeaderText).toContain(stripDiacritics(label));
        expect(tsHeaderText).toContain(stripDiacritics(label));
      }

      // 2. Legend item count and exact text parity
      const mainLegendTexts = await mainPage.locator('.lg-item').allTextContents();
      const tsLegendTexts = await tsPage.locator('.sb-lg-item').allTextContents();
      const normalizeLegend = (arr: string[]): string[] =>
        arr
          .map((t) =>
            t
              .trim()
              .normalize('NFD')
              .replaceAll(/\p{Diacritic}/gu, '')
          )
          .sort((a, b) => a.localeCompare(b));
      expect(normalizeLegend(tsLegendTexts)).toEqual(normalizeLegend(mainLegendTexts));
      const tsLegendGroups = await tsPage.locator('.sb-lg-group-title').allTextContents();
      expect(tsLegendGroups.map((t) => t.trim())).toEqual([
        'Equipos',
        'Cableado y estado',
        'Inalámbrico',
        'Alertas'
      ]);

      // 3. SVG topology node labels & links parity
      for (const nodeLabel of [
        'MikroTik-Core',
        'ether1-WAN',
        'CoreSwitch',
        'NVR Pellegrini',
        'D1 Frente',
        'Archer-AX55',
        'MyPhone'
      ]) {
        await expect(mainPage.locator('svg')).toContainText(nodeLabel);
        await expect(tsPage.locator('svg.sb-svg')).toContainText(nodeLabel);
      }

      const mainLinkCount = await mainPage.locator('svg path').count();
      const tsLinkCount = await tsPage.locator('svg.sb-svg .sb-layer-links path').count();
      expect(tsLinkCount).toBe(mainLinkCount);

      // 3b. Detail panel parity (click MikroTik-Core, verify drawer opens and closes)
      await mainPage
        .locator('svg g')
        .filter({ hasText: 'MikroTik-Core' })
        .locator('rect')
        .first()
        .click({ position: { x: 12, y: 12 } });
      await tsPage
        .locator('svg.sb-svg .sb-layer-nodes > g')
        .filter({ hasText: 'MikroTik-Core' })
        .locator('text')
        .first()
        .click();
      await expect(mainPage.locator('#detail-panel')).toBeVisible();
      await expect(tsPage.locator('.sb-detail-panel')).toBeVisible();
      await expect(mainPage.locator('#detail-panel')).toContainText('192.168.88.1');
      await expect(tsPage.locator('.sb-detail-panel')).toContainText('192.168.88.1');
      await mainPage.locator('#detail-panel .dp-close').click();
      await tsPage.locator('.sb-detail-panel .sb-dp-close').click();
      await expect(mainPage.locator('#detail-panel')).toBeHidden();
      await expect(tsPage.locator('.sb-detail-panel')).toBeHidden();

      // 4. Status bar collectors parity
      for (const collector of ['Router', 'Switch', 'Wi-Fi', 'NVR']) {
        await expect(mainPage.locator('#status-bar')).toContainText(collector);
        await expect(tsPage.locator('.sb-status-row')).toContainText(collector);
      }

      // 5. History 24h view parity
      await mainPage.locator('#tab-hist').click();
      await tsPage.locator('#sb-tab-hist').click();
      await expect(mainPage.locator('.chart-card').first()).toBeVisible();
      await expect(tsPage.locator('.sb-chart-card').first()).toBeVisible();
      const mainChartCount = await mainPage.locator('.chart-card').count();
      const tsChartCount = await tsPage.locator('.sb-chart-card').count();
      // migracion adds extra history charts (e.g., per-port/NVR), so require at least main parity
      expect(tsChartCount).toBeGreaterThanOrEqual(mainChartCount);

      // Return to topology and verify expand_all_hosts + refresh persistence
      await mainPage.locator('#tab-topo').click();
      await tsPage.locator('#sb-tab-topo').click();

      await mainPage.locator('#chk-expand-all').check();
      await tsPage.locator('#sb-chk-expand-all').check();
      await mainPage.locator('#btn-refresh').click();
      await tsPage.locator('#sb-btn-refresh').click();

      if (mainSrv && tsSrv) {
        await expect.poll(() => mainSrv.getPrefs()).toBe(true);
        await expect.poll(() => tsSrv.getPrefs()).toBe(true);
        await expect.poll(() => mainSrv.getRefreshCount()).toBeGreaterThanOrEqual(1);
        await expect.poll(() => tsSrv.getRefreshCount()).toBeGreaterThanOrEqual(1);
      }

      // 6. ETag 304 parity on /topology/data
      const tsData = await tsPage.request.get(`${effectiveTsUrl}/topology/data`);
      expect(tsData.status()).toBe(200);
      const etag = tsData.headers().etag ?? '';
      expect(etag.length).toBeGreaterThan(0);
      const tsNotMod = await tsPage.request.get(`${effectiveTsUrl}/topology/data`, {
        headers: { 'If-None-Match': etag }
      });
      expect(tsNotMod.status()).toBe(304);
    } finally {
      await mainCtx.close();
      await tsCtx.close();
      if (mainSrv) await mainSrv.close();
      if (tsSrv) await tsSrv.close();
    }
  });

  test('server serves /health, /topology, real ETag 304, SQLite prefs, and history', async ({
    request
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-real-srv-'));
    const dbPath = join(dir, 'metrics.db');
    const settings = loadSettings({
      BRIDGE_API_KEY: 'e2e-test-api-key-super-long-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TOPOLOGY_ALLOWED_CIDRS: '127.0.0.1/32,::1/128'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();
    const state = new BridgeState(
      settings,
      db,
      new SnmpClient(settings),
      new TplinkClient(settings)
    );
    state.rebuildTopology();
    const server = createAppServer(settings, state);
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${String(port)}`;
    try {
      const health = await request.get(`${base}/health`);
      expect(health.status()).toBe(200);

      const html = await request.get(`${base}/topology`);
      expect(html.status()).toBe(200);
      const htmlText = await html.text();
      expect(htmlText).toContain('data-site-name="Homelab"');
      expect(htmlText).toContain('data-refresh-seconds="30"');
      expect(htmlText).not.toContain('__REFRESH_SECONDS__');

      const dataRes = await request.get(`${base}/topology/data`);
      expect(dataRes.status()).toBe(200);
      const etag = dataRes.headers().etag ?? '';
      expect(etag.length).toBeGreaterThan(2);
      const notMod = await request.get(`${base}/topology/data`, {
        headers: { 'If-None-Match': etag }
      });
      expect(notMod.status()).toBe(304);

      const putPrefs = await request.put(`${base}/topology/prefs`, {
        data: { expand_all_hosts: true }
      });
      expect(putPrefs.status()).toBe(200);
      const getPrefs = await request.get(`${base}/topology/prefs`);
      expect(await getPrefs.json()).toEqual({ expand_all_hosts: true, show_status_ear: true });

      const hist = await request.get(`${base}/topology/history?hours=24`);
      expect(hist.status()).toBe(200);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('topology viewport excludes open alerts sidebar on desktop and stays full width when collapsed or mobile', async ({
    page
  }) => {
    const server = await startParityServer(resolve(DIST_UI_DIR, 'index.html'), true);
    try {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`${server.url}/topology`);
      await page.waitForSelector('.sb-topo-view');
      await page.waitForSelector('.sb-alerts-panel');

      const openMetrics = await page.evaluate(() => {
        const main = document.querySelector('.sb-main')?.getBoundingClientRect();
        const topo = document.querySelector('.sb-topo-view')?.getBoundingClientRect();
        const alerts = document.querySelector('.sb-alerts-panel')?.getBoundingClientRect();
        return { mainW: main?.width ?? 0, topoW: topo?.width ?? 0, alertsW: alerts?.width ?? 0 };
      });
      expect(openMetrics.alertsW).toBeGreaterThan(200);
      expect(Math.abs(openMetrics.topoW - (openMetrics.mainW - openMetrics.alertsW))).toBeLessThan(
        2
      );

      const collapseBtn = page.locator('.sb-alerts-toggle').first();
      await expect(collapseBtn).toBeVisible();
      await collapseBtn.click();
      await page.waitForSelector('.sb-main.sb-alerts-collapsed');
      const collapsedMetrics = await page.evaluate(() => {
        const main = document.querySelector('.sb-main')?.getBoundingClientRect();
        const topo = document.querySelector('.sb-topo-view')?.getBoundingClientRect();
        return { mainW: main?.width ?? 0, topoW: topo?.width ?? 0 };
      });
      expect(Math.abs(collapsedMetrics.topoW - collapsedMetrics.mainW)).toBeLessThan(2);

      await page.setViewportSize({ width: 600, height: 800 });
      const mobileMetrics = await page.evaluate(() => {
        const main = document.querySelector('.sb-main')?.getBoundingClientRect();
        const topo = document.querySelector('.sb-topo-view')?.getBoundingClientRect();
        return { mainW: main?.width ?? 0, topoW: topo?.width ?? 0 };
      });
      expect(Math.abs(mobileMetrics.topoW - mobileMetrics.mainW)).toBeLessThan(2);
    } finally {
      await server.close();
    }
  });
});
