import { expect, test } from '@playwright/test';

import { type FixtureServerHandle, startTopologyFixtureServer } from './fixtureServer.ts';

let server: FixtureServerHandle | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

test('renders Option C trust pill, Animation 1C halo, intruder filter chip, disabled ignored when unsaved, and sequential router un-save confirmation', async ({
  page
}) => {
  const topology = {
    nodes: [
      {
        id: 'router:1',
        name: 'Core Router',
        type: 'router',
        status: 'up',
        ip: '192.168.88.1',
        saved: true,
        alert_mode: 'normal',
        detect_intruders: true
      },
      {
        id: 'host:saved',
        name: 'NAS-Saved',
        type: 'host',
        status: 'up',
        ip: '192.168.88.200',
        saved: true,
        alert_mode: 'critical'
      },
      {
        id: 'host:intruder',
        name: 'Unknown-Guest',
        type: 'host',
        status: 'up',
        ip: '192.168.88.199',
        saved: false,
        alert_mode: 'normal',
        is_intruder: true
      }
    ],
    links: [
      { source: 'router:1', target: 'host:saved', label: 'ether2', status: 'up' },
      { source: 'router:1', target: 'host:intruder', label: 'ether3', status: 'up' }
    ]
  };

  server = await startTopologyFixtureServer(topology);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.addInitScript(() => {
    window.localStorage.setItem('sb_pref_expand_all:', '1');
  });
  await page.goto(`${server.url}/topology`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-node-id="host:intruder"] .sb-trust-pill')).toBeVisible();
  await expect(page.locator('[data-node-id="host:intruder"] .sb-trust-pill title')).toContainText(
    'Intruso'
  );
  await expect(
    page.locator('[data-node-id="host:intruder"] .sb-alert-badge .sb-crit-halo')
  ).toBeVisible();
  await expect(
    page.locator('[data-node-id="host:intruder"] .sb-trust-pill .sb-crit-halo')
  ).toHaveCount(0);
  await expect(page.locator('[data-node-id="host:intruder"] .sb-intruder-hazard')).toBeVisible();
  await expect(page.locator('[data-node-id="host:saved"] .sb-trust-pill')).toBeVisible();

  // Alerts panel shows Intruso critical alert and (when filters expanded) the Intruso filter chip
  const alertsPanel = page.locator('aside.sb-alerts-panel');
  await expect(alertsPanel).toContainText('Unknown-Guest');
  await alertsPanel.locator('.sb-alerts-filters-toggle').click();
  await expect(alertsPanel).toContainText('Intruso');

  // Unsaved intruder node disables Ignorar alarmas radio
  await page.locator('.sb-layer-nodes [data-node-id="host:intruder"] text').first().click();
  const detailPanel = page.locator('.sb-detail-panel');
  await expect(detailPanel).toBeVisible();
  await detailPanel.locator('[data-dp-tab="config"]').click();
  await expect(
    detailPanel.locator('.sb-dp-alert-mode input[type="radio"][value="ignored"]')
  ).toBeDisabled();

  // Clicking the saved router opens detail panel with Detectar intrusos checkbox
  await page.locator('.sb-layer-nodes [data-node-id="router:1"] text').first().click();
  await detailPanel.locator('[data-dp-tab="config"]').click();
  await expect(detailPanel).toContainText('Detectar intrusos');

  // Clicking Guardado keeps it checked until inline alertdialog confirmation
  const savedChk = detailPanel.locator('.sb-dp-trust-check input[type="checkbox"]').first();
  await savedChk.click();
  await expect(savedChk).toBeChecked();
  const confirmDialog = detailPanel.locator('[role="alertdialog"]');
  await expect(confirmDialog).toBeVisible();

  // Confirm executes sequential policy=false -> state saved=false
  await confirmDialog.locator('.sb-btn-danger').click();
  await expect(confirmDialog).toBeHidden();
  await expect(savedChk).not.toBeChecked();

  // Persistent header checkbox "Mostrar estados" toggles Rack Ear while keeping alerts badge
  const statusEarChk = page.locator('#sb-chk-status-ear');
  await expect(statusEarChk).toBeChecked();
  await expect(page.locator('[data-node-id="host:intruder"] .sb-alert-badge')).toBeVisible();
  await statusEarChk.uncheck();
  await expect(page.locator('[data-node-id="host:intruder"] .sb-rack-ear')).toHaveCount(0);
  await expect(
    page.locator('[data-node-id="host:intruder"] .sb-alert-badge .sb-crit-halo')
  ).toBeVisible();

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#sb-chk-status-ear')).not.toBeChecked();
  await expect(page.locator('[data-node-id="host:intruder"] .sb-rack-ear')).toHaveCount(0);
  await expect(
    page.locator('[data-node-id="host:intruder"] .sb-alert-badge .sb-crit-halo')
  ).toBeVisible();

  expect(errors).toEqual([]);
});
