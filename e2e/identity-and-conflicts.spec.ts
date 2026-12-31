import { expect, test } from '@playwright/test';

import { startTopologyFixtureServer } from './fixtureServer.ts';

const IDENTITY_TOPOLOGY = {
  generated_at: 1700000000,
  collectors: {
    router: { online: true, online_count: 1, total_count: 1 }
  },
  nodes: [
    {
      id: 'router',
      name: 'Router Core',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      saved: true,
      alert_mode: 'normal'
    },
    {
      id: 'dev:AA:AA:AA:AA:AA:01',
      name: 'Intruder PC',
      type: 'host',
      ip: '192.168.88.50',
      mac: 'AA:AA:AA:AA:AA:01',
      status: 'up',
      saved: false,
      alert_mode: 'normal',
      is_intruder: true
    },
    {
      id: 'dev:BA:BB:BB:BB:BB:02',
      name: 'Conflict Server',
      type: 'host',
      ip: '192.168.88.60',
      all_ips: ['192.168.88.60', '192.168.88.61'],
      mac: 'BA:BB:BB:BB:BB:02',
      manual_linked_macs: ['08:B3:39:9C:27:89'],
      status: 'up',
      saved: true,
      alert_mode: 'normal',
      ip_conflicts: [
        {
          ip: '192.168.88.60',
          peer_id: 'dev:CC:CC:CC:CC:CC:03',
          peer_name: 'Peer Box',
          peer_mac: 'CC:CC:CC:CC:CC:03',
          reason: 'active_arp_clash'
        }
      ]
    },
    {
      id: 'dev:CC:CC:CC:CC:CC:03',
      name: 'Hot NAS',
      type: 'host',
      ip: '192.168.88.200',
      mac: 'CC:CC:CC:CC:CC:03',
      status: 'up',
      saved: true,
      alert_mode: 'normal',
      cpu_pct: 99
    }
  ],
  links: [
    { source: 'router', target: 'dev:AA:AA:AA:AA:AA:01', status: 'up' },
    { source: 'router', target: 'dev:BA:BB:BB:BB:BB:02', status: 'up' },
    { source: 'router', target: 'dev:CC:CC:CC:CC:CC:03', status: 'up' }
  ]
};

test('groups multi-IP chips, sorts IP conflicts after intruders, and links/unlinks secondary MACs', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(IDENTITY_TOPOLOGY);
  const calls: string[] = [];
  try {
    await page.addInitScript(() => {
      window.localStorage.setItem('sb_pref_expand_all:', '1');
    });
    await page.route('**/topology/node-identity', async (route) => {
      calls.push(route.request().method());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { ETag: '"id-e2e-2"' },
        body: JSON.stringify({ topology: IDENTITY_TOPOLOGY, etag: '"id-e2e-2"' })
      });
    });

    await page.goto(`${srv.url}/topology`);
    const conflictCard = page.locator('g[data-node-id="dev:BA:BB:BB:BB:BB:02"]');
    await expect(conflictCard).toBeVisible();
    await expect(conflictCard.locator('.sb-multi-ip-chips')).toContainText('192.168.88.60');
    await expect(conflictCard.locator('.sb-multi-ip-chips')).toContainText('192.168.88.61');

    // Alerts order: Intruder -> IP Conflict -> ordinary critical (CPU)
    const alertTexts = await page.locator('.sb-alert-item').allTextContents();
    expect(alertTexts.length).toBeGreaterThanOrEqual(3);
    expect(alertTexts[0]).toContain('Intruder PC');
    expect(alertTexts[1]).toContain('Conflict Server');
    expect(alertTexts[2]).toContain('Hot NAS');

    // Open detail panel and exercise link + unlink secondary MAC
    await page.locator('.sb-alert-item').nth(1).click();
    await page.locator('.sb-detail-panel [data-dp-tab="config"]').click();
    const macInput = page.locator('input[name="sb-dp-maclink"]');
    await expect(macInput).toBeVisible();
    await macInput.fill('DE:AD:BE:EF:00:01');
    await page.locator('.sb-dp-maclink-btn').click();
    await page.locator('.sb-dp-maclink-rm').click();
    await expect.poll(() => calls).toContain('PUT');
    await expect.poll(() => calls).toContain('DELETE');
  } finally {
    await srv.close();
  }
});
