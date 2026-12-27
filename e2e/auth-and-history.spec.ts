import { expect, test } from '@playwright/test';

import { TEST_VIEWER_PASS, TEST_VIEWER_USER } from '../tests/helpers/testAuth.ts';
import { startTopologyFixtureServer } from './fixtureServer.ts';

const SAMPLE_TOPOLOGY = {
  nodes: [
    { id: 'r1', name: 'Router', type: 'router', ip: '192.168.88.1', status: 'up', cpu_pct: 18 },
    {
      id: 'h1',
      name: 'Workstation',
      type: 'host',
      ip: '192.168.88.20',
      mac: 'aa:bb:cc:dd:ee:11',
      status: 'down',
      wol_enabled: true
    }
  ],
  links: [{ source: 'r1', target: 'h1', status: 'down' }]
};

const UNAUTH_SESSION = {
  authenticated: false,
  username: null,
  role: null,
  expires_at: null,
  public_viewer_enabled: false
} as const;

test('Option B login view renders unauthenticated and signs in as viewer read-only', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY, {
    authSession: UNAUTH_SESSION
  });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${srv.url}/topology`);
    await page.waitForSelector('.sb-login-root');
    await expect(page.locator('#sb-login-username')).toHaveAttribute('placeholder', 'Tu usuario');
    await expect(page.locator('.sb-login-brand')).toBeVisible();

    await page.fill('#sb-login-username', TEST_VIEWER_USER);
    await page.fill('#sb-login-password', 'wrong-password');
    await page.click('.sb-login-submit');
    await expect(page.locator('.sb-login-alert')).toContainText(
      'Usuario o contraseña incorrectos.'
    );

    await page.fill('#sb-login-password', TEST_VIEWER_PASS);
    await page.click('.sb-login-submit');

    await page.waitForSelector('.sb-topo-view');
    await expect(page.locator('#sb-tab-settings')).toBeVisible();
    await expect(page.locator('#sb-btn-refresh')).toBeHidden();
    await expect(page.locator('#sb-auth-badge')).toContainText('Solo lectura');
    await page.click('#sb-tab-settings');
    await expect(page.locator('#sb-settings-subtab-general')).toBeHidden();
    await expect(page.locator('#sb-settings-subtab-users')).toBeHidden();
    await expect(page.locator('#sb-settings-subtab-telegram')).toBeVisible();
  } finally {
    await srv.close();
  }
});

test('Option B login collapses to single column on mobile 360px and ?embed=1', async ({ page }) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY, {
    authSession: UNAUTH_SESSION
  });
  try {
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(`${srv.url}/topology`);
    await page.waitForSelector('.sb-login-root');
    await expect(page.locator('.sb-login-brand')).toBeHidden();
    await expect(page.locator('.sb-login-compact-brand')).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${srv.url}/topology?embed=1`);
    await page.waitForSelector('.sb-login-embed');
    await expect(page.locator('.sb-login-brand')).toHaveCount(0);
    await expect(page.locator('.sb-login-compact-brand')).toBeVisible();
  } finally {
    await srv.close();
  }
});

test('History range selector persists selection in localStorage across reload', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${srv.url}/topology`);
    await page.waitForSelector('#sb-tab-hist');
    await page.click('#sb-tab-hist');
    await page.waitForSelector('#sb-hist-range');
    await page.selectOption('#sb-hist-range', '720');

    await page.reload();
    await page.waitForSelector('#sb-tab-hist');
    await page.click('#sb-tab-hist');
    await expect(page.locator('#sb-hist-range')).toHaveValue('720');
  } finally {
    await srv.close();
  }
});
