import { expect, test } from '@playwright/test';

import { startTopologyFixtureServer } from './fixtureServer.ts';

const SAMPLE_TOPOLOGY = {
  nodes: [
    {
      id: 'r1',
      name: 'Core Router',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      cpu_pct: 12
    },
    {
      id: 'h1',
      name: 'NAS Franco',
      type: 'host',
      ip: '192.168.88.200',
      status: 'up',
      cpu_pct: 22,
      saved: true
    }
  ],
  links: [{ source: 'r1', target: 'h1', status: 'up', label: 'Ether 2' }]
};

test('Admin configures Telegram account, tests send, and applies bulk device alerts', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${srv.url}/topology`);
    await page.waitForSelector('#sb-tab-settings');
    await page.click('#sb-tab-settings');
    await page.click('#sb-settings-subtab-telegram');

    await page.check('#sb-tg-enabled');
    await page.fill('#sb-tg-chat-id', '123456789');
    await page.click('button:has-text("Enviar prueba")');
    await expect(page.locator('.sb-toast[data-tone="ok"]').last()).toContainText(
      'Mensaje de prueba enviado'
    );

    await page.click('button:has-text("Guardar cuenta")');
    await expect(page.locator('.sb-toast[data-tone="ok"]').last()).toContainText(
      'Configuración de Telegram guardada'
    );

    await page.fill('#sb-tg-filter-search', 'NAS');
    await page.check('#sb-tg-bulk-master');
    await page.selectOption('#sb-tg-bulk-sel-disconnect', 'alert_and_recovery');
    await page.click('button:has-text("Guardar selección")');
    await expect(page.locator('.sb-toast[data-tone="ok"]').last()).toContainText(
      'Suscripciones actualizadas'
    );
  } finally {
    await srv.close();
  }
});

test('Detail panel collapsible Telegram section saves per-node opt-in alert', async ({ page }) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${srv.url}/topology`);
    await page.check('input[type="checkbox"]:near(:text("Expandir hosts"))');
    await page.waitForSelector('g[data-node-id="h1"]');
    await page.click('g[data-node-id="h1"]');
    await page.locator('.sb-detail-panel [data-dp-tab="config"]').click();

    const toggle = page.locator('[aria-controls="sb-tg-node-body-h1"]');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await page.selectOption('select[name="tg_node_disconnect"]', 'alert_and_recovery');
    await page.click('.sb-tg-save');
    await expect(toggle.locator('.sb-tg-count-badge')).toContainText('1 activa');
  } finally {
    await srv.close();
  }
});

test('Admin manages users and Telegram chat ID whitelist in Opciones -> Usuarios', async ({
  page
}) => {
  const srv = await startTopologyFixtureServer(SAMPLE_TOPOLOGY);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${srv.url}/topology`);
    await page.click('#sb-tab-settings');
    await page.click('#sb-settings-subtab-users');

    await expect(page.locator('.sb-users-row-protected')).toContainText('Raíz .env');
    await page.fill('#sb-users-new-username', 'ana.redes');
    await page.fill('#sb-users-new-password', 'AnaStrongPass!99');
    await page.fill('#sb-users-new-chat-id', '5549332783');
    await page.click('#sb-users-create-btn');
    await expect(page.locator('.sb-users-list')).toContainText('ana.redes');

    await page.click('.sb-users-row-group button:has-text("Desactivar")');
    await expect(page.locator('.sb-users-row-group')).toContainText('Desactivado');

    await page.click('.sb-users-row-group button:has-text("Eliminar")');
    await page.click('.sb-users-row-group button:has-text("Confirmar")');
    await expect(page.locator('.sb-users-list')).not.toContainText('ana.redes');
  } finally {
    await srv.close();
  }
});
