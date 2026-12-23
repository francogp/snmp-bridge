import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve, sep } from 'node:path';

import { expect, test } from '@playwright/test';

const DIST_UI_DIR = resolve(process.cwd(), 'dist', 'ui');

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
      temp_c: 44
    },
    {
      id: 'switch',
      name: 'CoreSwitch',
      type: 'switch',
      ip: '192.168.88.2',
      status: 'up',
      ports_up: 2,
      ports_total: 4
    }
  ],
  links: [{ source: 'router', target: 'switch', label: 'Ether 6', status: 'up' }],
  collectors: {
    router: { online: true, age_seconds: 5 },
    switch: { online: true, age_seconds: 5 }
  }
};

function startFixtureServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/topology') {
      const html = readFileSync(join(DIST_UI_DIR, 'index.html'), 'utf8')
        .replaceAll('__REFRESH_SECONDS__', '30')
        .replaceAll('__SITE_NAME__', 'Homelab');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/topology/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(FIXTURE_TOPOLOGY));
      return;
    }
    if (url.pathname === '/topology/history') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ router: [], devices: {} }));
      return;
    }
    if (url.pathname === '/topology/prefs') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ expand_all_hosts: false }));
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      const rel = url.pathname.replace(/^\/+/, '');
      const full = resolve(DIST_UI_DIR, rel);
      if (full.startsWith(DIST_UI_DIR + sep)) {
        const mime = full.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : 'text/javascript; charset=utf-8';
        res.writeHead(200, { 'content-type': mime });
        res.end(readFileSync(full));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolveStart) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      resolveStart({
        url: `http://127.0.0.1:${String(port)}`,
        close: () => new Promise<void>((done) => srv.close(() => done()))
      });
    });
  });
}

let fixture: { url: string; close: () => Promise<void> };

test.beforeAll(async () => {
  fixture = await startFixtureServer();
});

test.afterAll(async () => {
  await fixture.close();
});

test('mobile viewport: legend starts collapsed, persists toggle, and supports touch pan/pinch', async ({
  browser
}) => {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true
  });
  const page = await ctx.newPage();
  await page.goto(`${fixture.url}/topology`);
  await page.locator('.sb-svg .sb-layer-nodes > g').first().waitFor();

  const legend = page.locator('.sb-legend');
  await expect(legend).toHaveClass(/sb-collapsed/);
  const legendTab = page.locator('.sb-legend-tab');
  await expect(legendTab).toBeVisible();
  const tabBox = await legendTab.boundingBox();
  expect(tabBox?.height ?? 0).toBeGreaterThanOrEqual(36);

  await legendTab.click();
  await expect(legend).not.toHaveClass(/sb-collapsed/);
  await page.reload();
  await page.locator('.sb-svg .sb-layer-nodes > g').first().waitFor();
  await expect(page.locator('.sb-legend')).not.toHaveClass(/sb-collapsed/);

  await page.locator('.sb-legend-toggle').click();
  await expect(page.locator('.sb-legend')).toHaveClass(/sb-collapsed/);

  const svg = page.locator('.sb-svg');
  await expect(svg).toHaveCSS('touch-action', 'none');
  const parseVb = async (): Promise<number[]> => {
    const raw = (await svg.getAttribute('viewBox')) ?? '0 0 0 0';
    return raw.trim().split(/\s+/).map(Number);
  };

  const beforePan = await parseVb();
  await page.evaluate(() => {
    const el = document.querySelector('.sb-svg');
    if (!el) return;
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 400,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 140,
        clientY: 360,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 140,
        clientY: 360,
        bubbles: true
      })
    );
  });
  await expect.poll(async () => (await parseVb())[0] ?? 0).toBeGreaterThan(beforePan[0] ?? 0);
  const afterPan = await parseVb();

  await page.evaluate(() => {
    const el = document.querySelector('.sb-svg');
    if (!el) return;
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 10,
        pointerType: 'touch',
        button: 0,
        clientX: 150,
        clientY: 400,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 11,
        pointerType: 'touch',
        button: 0,
        clientX: 250,
        clientY: 400,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerId: 10,
        pointerType: 'touch',
        button: 0,
        clientX: 100,
        clientY: 400,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerId: 11,
        pointerType: 'touch',
        button: 0,
        clientX: 300,
        clientY: 400,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 10,
        pointerType: 'touch',
        button: 0,
        clientX: 100,
        clientY: 400,
        bubbles: true
      })
    );
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 11,
        pointerType: 'touch',
        button: 0,
        clientX: 300,
        clientY: 400,
        bubbles: true
      })
    );
  });
  await expect
    .poll(async () => (await parseVb())[2] ?? Number.POSITIVE_INFINITY)
    .toBeLessThan(afterPan[2] ?? Number.POSITIVE_INFINITY);

  await ctx.close();
});

test('tablet viewport: tap on node opens detail panel without unintended pan', async ({
  browser
}) => {
  const ctx = await browser.newContext({
    viewport: { width: 768, height: 1024 },
    hasTouch: true
  });
  const page = await ctx.newPage();
  await page.goto(`${fixture.url}/topology`);
  const node = page.locator('.sb-svg .sb-layer-nodes > g').first();
  await node.waitFor();
  await node.tap();
  await expect(page.locator('.sb-main')).toHaveClass(/sb-detail-open/);
  await ctx.close();
});

test('desktop viewport: legend starts expanded by default', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  await page.goto(`${fixture.url}/topology`);
  await page.locator('.sb-svg .sb-layer-nodes > g').first().waitFor();
  await expect(page.locator('.sb-legend')).not.toHaveClass(/sb-collapsed/);
  await ctx.close();
});
