import { expect, test } from '@playwright/test';

import { startTopologyFixtureServer, type FixtureServerHandle } from './fixtureServer.ts';

const SAMPLE_TOPOLOGY = {
  nodes: [
    {
      id: 'router',
      name: 'MikroTik-Core',
      type: 'router',
      ip: '192.168.88.1',
      mac: '08:55:31:14:13:46',
      status: 'up',
      source: 'snmp',
      cpu_pct: 10,
      mem_used_pct: 32
    },
    {
      id: 'ap:main',
      name: 'AP WiFi 7 BE400',
      type: 'ap',
      ip: '192.168.88.3',
      mac: '68:7F:F0:88:2B:9E',
      status: 'up',
      source: 'tplink'
    },
    {
      id: 'switch:core',
      name: 'CoreSwitch',
      type: 'switch',
      ip: '192.168.88.2',
      mac: '48:8F:5A:F6:AB:F4',
      status: 'up',
      source: 'snmp',
      ports_up: 2,
      ports_total: 8
    },
    {
      id: 'wifi:phone',
      name: 'Poco F8 Ultra',
      type: 'wifi_client',
      ip: '192.168.88.245',
      mac: '08:B3:39:19:27:89',
      linked_macs: ['0A:B3:39:19:27:09'],
      band: '5G',
      rssi: -52,
      status: 'up',
      source: 'tplink'
    },
    {
      id: 'wifi:ac',
      name: 'Aire Sala PC',
      type: 'wifi_client',
      ip: '192.168.88.6',
      mac: 'B0:78:39:D2:A6:9A',
      band: '2.4G',
      rssi: -46,
      status: 'up',
      source: 'tplink'
    },
    {
      id: 'host:nas',
      name: 'NAS Franco',
      type: 'host',
      ip: '192.168.88.200',
      mac: '24:5E:BE:41:1C:DE',
      status: 'up',
      source: 'snmp'
    },
    {
      id: 'arp:offline-wiz',
      name: 'Luz WiZ Dormitorio',
      type: 'host',
      ip: '192.168.88.7',
      mac: 'CC:40:85:AB:01:90',
      vendor: 'WiZ',
      status: 'arp',
      source: 'arp'
    }
  ],
  links: [
    { source: 'router', target: 'ap:main', label: 'Ether 4', status: 'up' },
    { source: 'router', target: 'switch:core', label: 'Ether 6', status: 'up' },
    { source: 'ap:main', target: 'wifi:phone', band: '5G', rssi: -52, status: 'up' },
    { source: 'ap:main', target: 'wifi:ac', band: '2.4G', rssi: -46, status: 'up' },
    { source: 'switch:core', target: 'host:nas', label: 'Ether 2', status: 'up' },
    { source: 'switch:core', target: 'arp:offline-wiz', label: 'Caché ARP', status: 'arp' }
  ],
  collectors: {
    router: { online: true, age_seconds: 5 },
    switch: { online: true, age_seconds: 5 },
    wifi: { online: true, stale: false, age_seconds: 5 }
  }
};

function parseViewBox(raw: string | null): { x: number; y: number; w: number; h: number } {
  const [x = 0, y = 0, w = 0, h = 0] = (raw ?? '').trim().split(/\s+/).map(Number);
  return { x, y, w, h };
}

function parseTranslate(raw: string | null): { x: number; y: number } {
  const m = /translate\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/.exec(raw ?? '');
  return { x: Number(m?.[1] ?? 0), y: Number(m?.[2] ?? 0) };
}

let fixture: FixtureServerHandle;

test.beforeAll(async () => {
  fixture = await startTopologyFixtureServer(SAMPLE_TOPOLOGY);
});

test.afterAll(async () => {
  await fixture.close();
});

test('topology search highlights matches, navigates prev/next preserving zoom, and expands hidden ARP nodes', async ({
  page
}) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('sb_pref_expand_all:', '1');
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${fixture.url}/topology`);
  await page.locator('.sb-svg .sb-layer-nodes > g[data-node-id="router"]').waitFor();

  // Verify search bar is positioned above the legend.
  const searchBox = await page.locator('.sb-search').boundingBox();
  const legendBox = await page.locator('.sb-legend').boundingBox();
  expect(searchBox).not.toBeNull();
  expect(legendBox).not.toBeNull();
  expect((searchBox?.y ?? 0) + (searchBox?.height ?? 0)).toBeLessThanOrEqual(legendBox?.y ?? 0);

  // Zoom in first so we verify the camera keeps the exact zoom level while navigating.
  const svg = page.locator('.sb-svg');
  const initialVbRaw = (await svg.getAttribute('viewBox')) ?? '';
  const svgBox = await svg.boundingBox();
  await page.mouse.move((svgBox?.x ?? 0) + 640, (svgBox?.y ?? 0) + 400);
  await page.mouse.wheel(0, -120);
  await page.mouse.wheel(0, -120);
  await expect(svg).not.toHaveAttribute('viewBox', initialVbRaw);
  const zoomedVb = parseViewBox(await svg.getAttribute('viewBox'));

  // Search for "wifi" -> matches ap:main, wifi:phone, wifi:ac (3 nodes).
  const input = page.locator('.sb-search-input');
  await input.fill('wifi');

  const count = page.locator('.sb-search-count');
  await expect(count).toHaveText('1/3');
  await expect(page.locator('g[data-node-id="ap:main"]')).toHaveClass(/sb-search-active/);
  await expect(page.locator('g[data-node-id="wifi:phone"]')).toHaveClass(/sb-search-match/);
  await expect(page.locator('g[data-node-id="wifi:ac"]')).toHaveClass(/sb-search-match/);
  await expect(page.locator('g[data-node-id="host:nas"]')).toHaveClass(/sb-search-dim/);

  // Navigate Next -> wifi:phone centered while preserving zoom (w, h unchanged).
  await page.locator('.sb-search-next').click();
  await expect(count).toHaveText('2/3');
  await expect(page.locator('g[data-node-id="wifi:phone"]')).toHaveClass(/sb-search-active/);

  const phoneVb = parseViewBox(await svg.getAttribute('viewBox'));
  const phonePos = parseTranslate(
    await page.locator('g[data-node-id="wifi:phone"]').getAttribute('transform')
  );
  expect(phoneVb.w).toBeCloseTo(zoomedVb.w, 3);
  expect(phoneVb.h).toBeCloseTo(zoomedVb.h, 3);
  expect(phoneVb.x + phoneVb.w / 2).toBeCloseTo(phonePos.x, 2);
  expect(phoneVb.y + phoneVb.h / 2).toBeCloseTo(phonePos.y, 2);

  // Navigate Next -> wifi:ac centered while preserving zoom.
  await page.locator('.sb-search-next').click();
  await expect(count).toHaveText('3/3');
  await expect(page.locator('g[data-node-id="wifi:ac"]')).toHaveClass(/sb-search-active/);

  const acVb = parseViewBox(await svg.getAttribute('viewBox'));
  const acPos = parseTranslate(
    await page.locator('g[data-node-id="wifi:ac"]').getAttribute('transform')
  );
  expect(acVb.w).toBeCloseTo(zoomedVb.w, 3);
  expect(acVb.h).toBeCloseTo(zoomedVb.h, 3);
  expect(acVb.x + acVb.w / 2).toBeCloseTo(acPos.x, 2);
  expect(acVb.y + acVb.h / 2).toBeCloseTo(acPos.y, 2);

  // Navigate Prev -> back to wifi:phone (2/3) preserving zoom.
  await page.locator('.sb-search-prev').click();
  await expect(count).toHaveText('2/3');
  await expect(page.locator('g[data-node-id="wifi:phone"]')).toHaveClass(/sb-search-active/);

  // Collapse the ARP section on switch:core, then search for "wiz" and navigate -> auto-expands and centers.
  const arpToggle = page.locator('.sb-arp-section-hdr').first();
  await expect(arpToggle).toBeVisible();
  await arpToggle.click();
  await expect(page.locator('g[data-node-id="arp:offline-wiz"]')).toHaveCount(0);
  await input.fill('wiz');
  await expect(count).toHaveText('1/1');
  await page.locator('.sb-search-next').click();
  await expect(page.locator('g[data-node-id="arp:offline-wiz"]')).toHaveClass(/sb-search-active/);
  const wizVb = parseViewBox(await svg.getAttribute('viewBox'));
  const wizPos = parseTranslate(
    await page.locator('g[data-node-id="arp:offline-wiz"]').getAttribute('transform')
  );
  expect(wizVb.w).toBeCloseTo(zoomedVb.w, 3);
  expect(wizVb.h).toBeCloseTo(zoomedVb.h, 3);
  expect(wizVb.x + wizVb.w / 2).toBeCloseTo(wizPos.x, 2);
  expect(wizVb.y + wizVb.h / 2).toBeCloseTo(wizPos.y, 2);

  // Clear search with Escape -> removes highlight/dim classes.
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await expect(count).toHaveText('');
  await expect(page.locator('.sb-search-dim')).toHaveCount(0);
  await expect(page.locator('.sb-search-match')).toHaveCount(0);
  await expect(page.locator('.sb-search-active')).toHaveCount(0);
});
