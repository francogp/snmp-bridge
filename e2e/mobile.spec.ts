import { expect, test } from '@playwright/test';

import { startTopologyFixtureServer, type FixtureServerHandle } from './fixtureServer.ts';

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

let fixture: FixtureServerHandle;

test.beforeAll(async () => {
  fixture = await startTopologyFixtureServer(FIXTURE_TOPOLOGY);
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

test('360px mobile viewport: settings subtabs scroll horizontally without text overlap', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 844 }, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto(`${fixture.url}/topology`);
  await page.locator('.sb-svg .sb-layer-nodes > g').first().waitFor();
  await page.click('#sb-tab-settings');
  const bar = page.locator('.sb-settings-subtabs');
  await bar.waitFor();
  const metrics = await bar.evaluate((el) => {
    const btns = [...el.querySelectorAll<HTMLButtonElement>('.sb-settings-subtab')].filter(
      (b) => !b.hidden
    );
    const rects = btns.map((b) => b.getBoundingClientRect());
    let hasOverlap = false;
    for (let i = 0; i < rects.length - 1; i += 1) {
      const prev = rects[i];
      const next = rects[i + 1];
      if (prev && next && prev.right > next.left + 1) hasOverlap = true;
    }
    return {
      count: btns.length,
      hasOverlap,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth
    };
  });
  expect(metrics.count).toBeGreaterThanOrEqual(3);
  expect(metrics.hasOverlap).toBe(false);
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);

  // Clicking the last visible tab scrolls it into view inside the bar
  const lastTab = bar.locator('.sb-settings-subtab:visible').last();
  await lastTab.click();
  const lastVisible = await bar.evaluate((el) => {
    const btns = [...el.querySelectorAll<HTMLButtonElement>('.sb-settings-subtab')].filter(
      (b) => !b.hidden
    );
    const last = btns.at(-1);
    if (!last) return false;
    const barRect = el.getBoundingClientRect();
    const lastRect = last.getBoundingClientRect();
    return lastRect.left >= barRect.left - 1 && lastRect.right <= barRect.right + 1;
  });
  expect(lastVisible).toBe(true);
  await ctx.close();
});
