import { expect, test } from '@playwright/test';

import { startTopologyFixtureServer } from './fixtureServer.ts';

const SETTINGS_TOPOLOGY = {
  generated_at: 1700000000,
  collectors: {
    router: { online: true, age_seconds: 1 }
  },
  nodes: [
    {
      id: 'router:main',
      name: 'Router Principal',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      saved: true
    },
    {
      id: 'host:srv-hot',
      name: 'Server Minisforum',
      type: 'host',
      icon_kind: 'server',
      ip: '192.168.88.210',
      status: 'up',
      saved: true,
      temp_c: 77
    }
  ],
  links: [{ source: 'router:main', target: 'host:srv-hot', label: 'Ether 8' }]
};

test('settings gear tab edits server temp threshold and persists across reload', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(SETTINGS_TOPOLOGY);
  try {
    await page.addInitScript(() => {
      window.localStorage.setItem('sb_pref_expand_all:', '1');
    });
    await page.goto(`${srv.url}/topology`);
    await page.waitForSelector('.sb-layer-nodes g[data-node-id="host:srv-hot"]');

    // Open gear settings tab
    await page.click('#sb-tab-settings');
    await expect(page.locator('#sb-settings-view')).toBeVisible();
    await expect(page.locator('#sb-settings-kind-select')).toBeVisible();

    // Verify server preset allows 77C without critical alert
    await page.selectOption('#sb-settings-kind-select', 'server');
    const warnInput = page.locator('input[aria-label="Servidor Temperatura alerta"]');
    const critInput = page.locator('input[aria-label="Servidor Temperatura crítico"]');
    await expect(warnInput).toHaveValue('78');
    await expect(critInput).toHaveValue('90');

    // Lower server temp thresholds below 77C -> triggers red alert on topology
    await warnInput.fill('70');
    await critInput.fill('76');
    await page.click('#sb-settings-save');
    await expect(page.locator('.sb-toast[data-tone="ok"]').last()).toContainText('guardada');

    await page.click('#sb-tab-topo');
    await expect(page.locator('.sb-alerts-panel .sb-alert-crit')).toHaveCount(1);

    // Raise back to 78/90C -> persists after reload and clears critical alert
    await page.click('#sb-tab-settings');
    await warnInput.fill('78');
    await critInput.fill('90');
    await page.click('#sb-settings-save');
    await expect(page.locator('.sb-toast[data-tone="ok"]').last()).toContainText('guardada');

    await page.reload();
    await page.waitForSelector('.sb-layer-nodes g[data-node-id="host:srv-hot"]');
    await expect(page.locator('.sb-alerts-panel .sb-alert-crit')).toHaveCount(0);

    // Detail panel exposes Protocolos y credenciales / Template de dispositivo
    await page.click('.sb-layer-nodes g[data-node-id="host:srv-hot"]');
    await page.locator('.sb-detail-panel [data-dp-tab="config"]').click();
    await expect(page.locator('.sb-detail-panel')).toContainText('Protocolos y credenciales');
  } finally {
    await srv.close();
  }
});
