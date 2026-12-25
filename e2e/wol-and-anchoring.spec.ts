import { expect, test } from '@playwright/test';

import { startTopologyFixtureServer } from './fixtureServer.ts';

const SAMPLE_TOPOLOGY = {
  nodes: [
    {
      id: 'router',
      name: 'Router Principal',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      saved: true,
      alert_mode: 'normal'
    },
    {
      id: 'switch',
      name: 'Switch Core',
      type: 'switch',
      ip: '192.168.88.2',
      status: 'up',
      saved: true,
      alert_mode: 'normal'
    },
    {
      id: 'dev:24:5E:BE:41:1C:DE',
      name: 'NAS Franco',
      type: 'host',
      ip: '192.168.88.200',
      mac: '24:5E:BE:41:1C:DE',
      status: 'up',
      source: 'anchored+snmpv3',
      saved: true,
      alert_mode: 'critical',
      anchored_port: {
        switch_id: 'switch',
        if_index: 2,
        port_label: 'Ether 2',
        last_fdb_ts: 1000,
        last_speed_mbps: 1000,
        port_status: 'up',
        port_speed_mbps: 1000
      }
    },
    {
      id: 'dev:A0:36:BC:AC:E5:1A',
      name: 'Franco-PC',
      type: 'host',
      ip: '192.168.88.250',
      mac: 'A0:36:BC:AC:E5:1A',
      status: 'down',
      source: 'anchored_wol',
      saved: true,
      alert_mode: 'normal',
      wol_enabled: true,
      wol_standby: true,
      anchored_port: {
        switch_id: 'switch',
        if_index: 5,
        port_label: 'Ether 5',
        last_fdb_ts: 1000,
        last_speed_mbps: 1000,
        port_status: 'up',
        port_speed_mbps: 100
      }
    }
  ],
  links: [
    { source: 'router', target: 'switch', label: 'Ether 1', status: 'up' },
    {
      source: 'switch',
      target: 'dev:24:5E:BE:41:1C:DE',
      label: 'Ether 2',
      status: 'up',
      anchored: true
    },
    {
      source: 'switch',
      target: 'dev:A0:36:BC:AC:E5:1A',
      label: 'Ether 5',
      status: 'down',
      anchored: true
    }
  ],
  collectors: {
    router: { online: true, online_count: 1, total_count: 1 },
    switch: { online: true, online_count: 1, total_count: 1 }
  },
  generated_at: 1000
};

test('Option F anchor tabs and native Wake-on-LAN modal work from tab and detail panel', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY);
  try {
    await page.addInitScript(() => {
      window.localStorage.setItem('sb_pref_expand_all:', '1');
    });
    await page.route('**/topology/node-wol', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            node_id: 'dev:A0:36:BC:AC:E5:1A',
            mac: 'A0:36:BC:AC:E5:1A',
            broadcast_addr: '192.168.88.255',
            cooldown_sec: 20
          })
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.goto(`${srv.url}/topology`);
    await expect(page.locator('.sb-anchor-tab', { hasText: 'ANCLADO · SNMP' })).toBeVisible();
    const wolTab = page.locator('.sb-anchor-tab-interactive', { hasText: 'WOL 100M' });
    await expect(wolTab).toBeVisible();

    await wolTab.click();
    const dialog = page.locator('dialog.sb-wol-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#sb-wol-cancel')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await wolTab.click();
    await expect(dialog).toBeVisible();
    await dialog.locator('#sb-wol-confirm').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.sb-anchor-tab', { hasText: 'DESPERTANDO…' })).toBeVisible();
  } finally {
    await srv.close();
  }
});
