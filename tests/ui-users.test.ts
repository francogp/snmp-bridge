// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { UsersListPayload } from '../src/shared/users.ts';
import { createSettingsPanel } from '../src/ui/settingsPanel.ts';

afterEach(() => {
  document.body.replaceChildren();
});

const SAMPLE_USERS: UsersListPayload = {
  users: [
    {
      username: 'francogp',
      role: 'admin',
      active: true,
      is_super_admin: true,
      telegram_chat_id: null,
      created_at: null,
      updated_at: null
    },
    {
      username: 'ana',
      role: 'viewer',
      active: true,
      is_super_admin: false,
      telegram_chat_id: '5549332783',
      created_at: 100,
      updated_at: 100
    }
  ]
};

describe('UI Opciones -> Usuarios tab & WCAG 2.2 tablist', () => {
  it('enforces role/auth tab visibility and Arrow/Home/End keyboard navigation', () => {
    const onUsersOpen = vi.fn();
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onUsersOpen
    });
    document.body.appendChild(panel.element);

    const generalTab = panel.element.querySelector(
      '#sb-settings-subtab-general'
    ) as HTMLButtonElement;
    const usersTab = panel.element.querySelector('#sb-settings-subtab-users') as HTMLButtonElement;
    const telegramTab = panel.element.querySelector(
      '#sb-settings-subtab-telegram'
    ) as HTMLButtonElement;
    const tablist = panel.element.querySelector('[role="tablist"]') as HTMLElement;

    expect(generalTab.hidden).toBe(false);
    expect(usersTab.hidden).toBe(false);
    expect(telegramTab.hidden).toBe(false);
    expect(generalTab.getAttribute('aria-controls')).toBe('sb-settings-general-panel');
    expect(usersTab.getAttribute('aria-controls')).toBe('sb-settings-users-panel');
    expect(telegramTab.getAttribute('aria-controls')).toBe('sb-settings-telegram-panel');

    // Keyboard nav: ArrowRight moves general -> locations -> users -> calls onUsersOpen
    tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(usersTab.getAttribute('aria-selected')).toBe('true');
    expect(onUsersOpen).toHaveBeenCalledTimes(1);

    // End moves to telegram_logs (last tab); Home moves back to general
    const tgLogsTab = panel.element.querySelector<HTMLButtonElement>(
      '#sb-settings-subtab-telegram-logs'
    );
    tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(tgLogsTab?.getAttribute('aria-selected')).toBe('true');
    tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(generalTab.getAttribute('aria-selected')).toBe('true');

    // Viewer sees only Telegram tab
    panel.setRole(false);
    expect(generalTab.hidden).toBe(true);
    expect(usersTab.hidden).toBe(true);
    expect(telegramTab.hidden).toBe(false);
    expect(telegramTab.getAttribute('aria-selected')).toBe('true');

    // Unauthenticated hides both Users and Telegram
    panel.setAuthenticated(false);
    expect(usersTab.hidden).toBe(true);
    expect(telegramTab.hidden).toBe(true);
    expect(generalTab.hidden).toBe(false);

    panel.destroy();
  });

  it('protects super-admin row, disables chat_id for admin role, supports Escape in inline password reset and 2-step delete', async () => {
    const onUsersCreate = vi.fn().mockResolvedValue(SAMPLE_USERS);
    const onUsersUpdate = vi.fn().mockResolvedValue(SAMPLE_USERS);
    const onUsersDelete = vi.fn().mockResolvedValue({ users: [SAMPLE_USERS.users[0]!] });

    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onUsersCreate,
      onUsersUpdate,
      onUsersDelete
    });
    document.body.appendChild(panel.element);
    panel.openSubTab('users');
    panel.updateUsers(SAMPLE_USERS);

    // Unique IDs on all inputs/selects
    const ids = [
      ...panel.element.querySelectorAll(
        '#sb-settings-users-panel input, #sb-settings-users-panel select'
      )
    ].map((el) => el.id);
    expect(ids.every((id) => id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    // Super-admin row shows Raíz .env badge and zero action buttons
    const protectedRow = panel.element.querySelector('.sb-users-row-protected') as HTMLElement;
    expect(protectedRow.textContent).toContain('Raíz .env');
    expect(protectedRow.querySelectorAll('button')).toHaveLength(0);

    // Create form disables Chat ID input when role is admin
    const newRole = panel.element.querySelector('#sb-users-new-role') as HTMLSelectElement;
    const newChat = panel.element.querySelector('#sb-users-new-chat-id') as HTMLInputElement;
    newRole.value = 'admin';
    newRole.dispatchEvent(new Event('change'));
    expect(newChat.disabled).toBe(true);

    // Inline password reset opens and closes on Escape
    const keyBtn = [...panel.element.querySelectorAll('button')].find(
      (b) => b.textContent === 'Clave'
    ) as HTMLButtonElement;
    keyBtn.click();
    const resetInput = panel.element.querySelector('#sb-users-reset-ana') as HTMLInputElement;
    expect(resetInput).not.toBeNull();
    resetInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel.element.querySelector('#sb-users-reset-ana')).toBeNull();

    // 2-step inline delete confirmation (no window.confirm)
    const delBtn = [...panel.element.querySelectorAll('button')].find(
      (b) => b.textContent === 'Eliminar'
    ) as HTMLButtonElement;
    delBtn.click();
    const confirmBtn = [...panel.element.querySelectorAll('button')].find(
      (b) => b.textContent === 'Confirmar'
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeDefined();
    confirmBtn.click();
    await Promise.resolve();
    expect(onUsersDelete).toHaveBeenCalledWith({ username: 'ana' });

    panel.destroy();
  });

  it('preserves unsaved row drafts across actions on other rows and restores focus on password reset cancel', async () => {
    const twoUsers: UsersListPayload = {
      users: [
        SAMPLE_USERS.users[0]!,
        SAMPLE_USERS.users[1]!,
        {
          username: 'beto',
          role: 'viewer',
          active: true,
          is_super_admin: false,
          telegram_chat_id: '111222333',
          created_at: 200,
          updated_at: 200
        }
      ]
    };
    const onUsersUpdate = vi.fn().mockResolvedValue(twoUsers);
    const onUsersDelete = vi.fn().mockResolvedValue({
      users: [SAMPLE_USERS.users[0]!, SAMPLE_USERS.users[1]!]
    });
    const panel = createSettingsPanel({
      onSave: vi.fn().mockResolvedValue(null),
      onUsersUpdate,
      onUsersDelete
    });
    document.body.appendChild(panel.element);
    panel.openSubTab('users');
    panel.updateUsers(twoUsers);

    const anaChat = panel.element.querySelector('#sb-users-chat-ana') as HTMLInputElement;
    expect(anaChat).not.toBeNull();
    anaChat.value = '999888777';
    anaChat.dispatchEvent(new Event('input', { bubbles: true }));

    // Opening password reset on beto must NOT wipe ana's unsaved draft
    const keyButtons = [...panel.element.querySelectorAll('button')].filter(
      (b) => b.textContent === 'Clave'
    );
    expect(keyButtons).toHaveLength(2);
    keyButtons[1]?.click();

    const anaChatAfter = panel.element.querySelector('#sb-users-chat-ana') as HTMLInputElement;
    expect(anaChatAfter.value).toBe('999888777');

    // Escape closes beto's reset and focuses beto's newly mounted Clave button
    const betoReset = panel.element.querySelector('#sb-users-reset-beto') as HTMLInputElement;
    betoReset.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBeInstanceOf(HTMLButtonElement);
    expect((document.activeElement as HTMLButtonElement).dataset.resetUser).toBe('beto');

    // Saving ana clears ana's draft back to server payload value
    const saveBtns = [...panel.element.querySelectorAll('button')].filter(
      (b) => b.textContent === 'Guardar'
    );
    saveBtns[0]?.click();
    await Promise.resolve();
    expect(panel.element.querySelector<HTMLInputElement>('#sb-users-chat-ana')?.value).toBe(
      '5549332783'
    );

    // Dirtying beto and deleting clears beto's draft; re-adding beto starts clean
    const betoChat = panel.element.querySelector('#sb-users-chat-beto') as HTMLInputElement;
    betoChat.value = '444555666';
    betoChat.dispatchEvent(new Event('input', { bubbles: true }));
    const delBtns = [...panel.element.querySelectorAll('button')].filter(
      (b) => b.textContent === 'Eliminar'
    );
    delBtns[1]?.click();
    const confirmBtn = [...panel.element.querySelectorAll('button')].find(
      (b) => b.textContent === 'Confirmar'
    ) as HTMLButtonElement;
    confirmBtn.click();
    await Promise.resolve();
    panel.updateUsers(twoUsers);
    expect(panel.element.querySelector<HTMLInputElement>('#sb-users-chat-beto')?.value).toBe(
      '111222333'
    );

    // Reset clears any remaining unsaved drafts
    const anaChat2 = panel.element.querySelector('#sb-users-chat-ana') as HTMLInputElement;
    anaChat2.value = '123123123';
    anaChat2.dispatchEvent(new Event('input', { bubbles: true }));
    panel.resetUsersState();
    panel.updateUsers(twoUsers);
    expect(panel.element.querySelector<HTMLInputElement>('#sb-users-chat-ana')?.value).toBe(
      '5549332783'
    );

    panel.destroy();
  });
});
