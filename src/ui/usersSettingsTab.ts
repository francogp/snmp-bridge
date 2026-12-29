/**
 * Admin-only Users and per-user Telegram Chat ID whitelist tab (`Opciones -> Usuarios`).
 * 100% XSS-safe via DOM APIs (`textContent`), emoji-free, and keyboard-accessible.
 */
import type { AuthRole } from '../shared/auth.ts';
import {
  isAuthRole,
  type CreateUserBody,
  type DeleteUserBody,
  type ManagedUserSummary,
  type UpdateUserBody,
  type UsersListPayload
} from '../shared/users.ts';
import { createHelpTooltip, type HelpTooltipOptions } from './helpTooltip.ts';
import {
  applyBodyInert,
  createLoadingRegion,
  createRetryCard,
  createSkeletonBlock,
  type LoadingState,
  syncLoadingShell
} from './loadingState.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';
import type { ToastOptions } from './toast.ts';

export interface UsersSettingsTabOptions {
  readonly onCreate?: (body: CreateUserBody) => Promise<UsersListPayload>;
  readonly onUpdate?: (body: UpdateUserBody) => Promise<UsersListPayload>;
  readonly onDelete?: (body: DeleteUserBody) => Promise<UsersListPayload>;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onRetry?: () => void;
}

export interface UsersSettingsTabHandle {
  readonly element: HTMLElement;
  readonly update: (payload: UsersListPayload | null) => void;
  readonly setLoading: (state: LoadingState) => void;
  readonly setError: (message: string) => void;
  readonly reset: () => void;
  readonly destroy: () => void;
}

function toSafeControlId(username: string): string {
  return username.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function makeLabeledField(
  id: string,
  labelText: string,
  inputEl: HTMLInputElement | HTMLSelectElement,
  help?: HelpTooltipOptions
): HTMLElement {
  inputEl.id = id;
  if (!help) {
    const lbl = hEl('label', 'sb-users-field');
    lbl.htmlFor = id;
    lbl.append(hEl('span', 'sb-users-field-label', labelText), inputEl);
    return lbl;
  }
  const wrap = hEl('div', 'sb-users-field');
  const labelRow = hEl('div', 'sb-label-with-tip');
  const lbl = hEl('label', 'sb-users-field-label', labelText);
  lbl.htmlFor = id;
  labelRow.append(lbl, createHelpTooltip(help));
  wrap.append(labelRow, inputEl);
  return wrap;
}

function makeButton(
  cls: string,
  text: string,
  onClick: () => void,
  bind: ReturnType<typeof createDomEventBinder>,
  bucket?: Array<() => void>
): HTMLButtonElement {
  const btn = hEl('button', cls, text);
  btn.type = 'button';
  bind(btn, 'click', onClick, bucket);
  return btn;
}

export function createUsersSettingsTab(opts: UsersSettingsTabOptions): UsersSettingsTabHandle {
  const root = hEl('div', 'sb-users-tab');
  const rootCleanups: Array<() => void> = [];
  const rowCleanups: Array<() => void> = [];
  const bind = createDomEventBinder(rootCleanups);

  // --- Create User Card ---
  const createCard = hEl('section', 'sb-settings-card');
  createCard.append(
    hEl('h3', 'sb-settings-card-title', 'Crear usuario'),
    hEl(
      'p',
      'sb-settings-card-desc',
      'Agregá cuentas adicionales de acceso web. Los usuarios viewer reciben alertas únicamente en el Chat ID autorizado por un administrador.'
    )
  );

  const form = hEl('form', 'sb-users-form');
  const newUserIn = hEl('input', 'sb-input');
  newUserIn.type = 'text';
  newUserIn.name = 'username';
  newUserIn.placeholder = 'ej. ana.redes';
  newUserIn.autocomplete = 'username';
  const newPassIn = hEl('input', 'sb-input');
  newPassIn.type = 'password';
  newPassIn.name = 'password';
  newPassIn.placeholder = 'Mínimo 8 caracteres';
  newPassIn.autocomplete = 'new-password';
  const newRoleSel = hEl('select', 'sb-select');
  newRoleSel.name = 'role';
  for (const [val, label] of [
    ['viewer', 'Visualizador (viewer)'],
    ['admin', 'Administrador (admin)']
  ] as const) {
    const o = hEl('option', undefined, label);
    o.value = val;
    newRoleSel.appendChild(o);
  }
  const newChatIn = hEl('input', 'sb-input');
  newChatIn.type = 'text';
  newChatIn.name = 'telegram_chat_id';
  newChatIn.placeholder = 'ej. 5549332783 o @usuario';

  const createBtn = hEl('button', 'sb-btn sb-btn-primary', 'Crear usuario');
  createBtn.type = 'submit';
  createBtn.id = 'sb-users-create-btn';

  const syncCreateChatState = (): void => {
    const isAdmin = newRoleSel.value === 'admin';
    newChatIn.disabled = isAdmin;
    if (isAdmin) {
      newChatIn.value = '';
      newChatIn.placeholder = 'En Opciones → Telegram';
    } else {
      newChatIn.placeholder = 'ej. 5549332783 o @usuario';
    }
  };
  bind(newRoleSel, 'change', syncCreateChatState);

  form.append(
    makeLabeledField('sb-users-new-username', 'Usuario', newUserIn, {
      id: 'sb-help-users-username',
      label: 'Usuario',
      summary:
        'Nombre único de inicio de sesión. No admite espacios ni se puede repetir con otro usuario.',
      example: 'ana.redes o guardia_noc'
    }),
    makeLabeledField('sb-users-new-password', 'Contraseña (mín. 8)', newPassIn, {
      id: 'sb-help-users-password',
      label: 'Contraseña',
      summary:
        'Clave personal de acceso web (mínimo 8 caracteres). Se almacena con hash seguro en SQLite.',
      example: 'Usá al menos 12 caracteres mezclando letras y números.'
    }),
    makeLabeledField('sb-users-new-role', 'Rol', newRoleSel, {
      id: 'sb-help-users-role',
      label: 'Rol',
      summary:
        'viewer solo puede consultar el mapa y sus propias alertas autorizadas. admin puede editar nodos, umbrales, usuarios y usar el canal por defecto de .env.',
      example: 'viewer para monitoreo de solo lectura.'
    }),
    makeLabeledField('sb-users-new-chat-id', 'Chat ID Telegram', newChatIn, {
      id: 'sb-help-users-chat-id',
      label: 'Chat ID Telegram',
      summary:
        'Lista blanca obligatoria para usuarios viewer: evita que un visualizador redirija alertas a otro chat. Los admin lo configuran desde Opciones → Telegram.',
      example: '5549332783 (chat privado) o @usuario'
    }),
    createBtn
  );
  createCard.appendChild(form);

  // --- Users Table Card ---
  const listCard = hEl('section', 'sb-settings-card');
  const listTitleRow = hEl('div', 'sb-label-with-tip');
  listTitleRow.append(
    hEl('h3', 'sb-settings-card-title', 'Usuarios y lista blanca de Telegram'),
    createHelpTooltip({
      id: 'sb-help-users-list',
      label: 'Usuarios y acciones',
      summary:
        'Raíz .env es el administrador principal definido en el servidor y no se puede borrar desde la web. Desactivar cierra la sesión al instante y frena sus alertas conservando preferencias; Eliminar borra la cuenta y sus reglas en cascada.',
      example: 'Desactivar para vacaciones; Eliminar para bajas definitivas.'
    })
  );
  listCard.append(
    listTitleRow,
    hEl(
      'p',
      'sb-settings-card-desc',
      'Desactivar suspende el inicio de sesión y corta alertas en caliente conservando preferencias. Eliminar borra la cuenta y sus alertas en cascada.'
    )
  );
  const loadingRegion = createLoadingRegion({ label: 'Cargando usuarios…' });
  const tableWrap = hEl('div', 'sb-users-table-wrap');
  const listEl = hEl('div', 'sb-users-list');
  tableWrap.appendChild(listEl);
  listCard.append(loadingRegion.announcer, loadingRegion.syncSlot, tableWrap);

  root.append(createCard, listCard);

  let payload: UsersListPayload | null = null;
  let busy = false;
  let loadingState: LoadingState = 'idle';
  let passwordResetUser: string | null = null;
  let pendingDeleteUser: string | null = null;
  const rowDrafts = new Map<string, { role: AuthRole; chatId: string }>();

  const applyLoading = (next: LoadingState): void => {
    loadingState = next;
    const isInitial = syncLoadingShell(loadingRegion, listCard, next, payload !== null);
    tableWrap.classList.toggle('sb-loading-dim', next === 'refreshing');
    applyBodyInert(tableWrap, isInitial, newUserIn);
    if (isInitial) {
      listEl.textContent = '';
      const skel = hEl('div', 'sb-skeleton-wrap');
      skel.setAttribute('aria-hidden', 'true');
      skel.append(
        createSkeletonBlock('sb-skeleton-input'),
        createSkeletonBlock('sb-skeleton-input'),
        createSkeletonBlock('sb-skeleton-input')
      );
      listEl.appendChild(skel);
    } else if (next === 'idle' && payload !== null) {
      renderList();
    }
  };

  const runMutation = (
    action: (() => Promise<UsersListPayload>) | undefined,
    _successMsg: string,
    onSuccess?: () => void
  ): void => {
    if (!action || busy) return;
    busy = true;
    renderList();
    void action()
      .then((next) => {
        busy = false;
        payload = next;
        passwordResetUser = null;
        pendingDeleteUser = null;
        onSuccess?.();
        renderList();
      })
      .catch(() => {
        busy = false;
        renderList();
      });
  };

  const renderSuperAdminRow = (user: ManagedUserSummary): HTMLElement => {
    const row = hEl('div', 'sb-users-row sb-users-row-protected');
    const nameWrap = hEl('div', 'sb-users-cell-name');
    nameWrap.append(
      hEl('span', 'sb-users-username', user.username),
      hEl('span', 'sb-users-badge sb-users-badge-root', 'Raíz .env')
    );
    row.append(
      nameWrap,
      hEl('span', 'sb-users-cell-meta', 'Administrador'),
      hEl('span', 'sb-users-cell-meta', 'Configurado en Opciones → Telegram'),
      hEl('span', 'sb-users-badge sb-users-badge-active', 'Activo'),
      hEl('div', 'sb-users-actions')
    );
    return row;
  };

  const focusResetButton = (username: string): void => {
    const btn = [...listEl.querySelectorAll<HTMLButtonElement>('button[data-reset-user]')].find(
      (b) => b.dataset.resetUser === username
    );
    btn?.focus();
  };

  const renderPasswordResetSubRow = (user: ManagedUserSummary): HTMLElement => {
    const safeId = toSafeControlId(user.username);
    const subRow = hEl('div', 'sb-users-inline-panel');
    const passIn = hEl('input', 'sb-input');
    passIn.type = 'password';
    passIn.name = `password_${safeId}`;
    passIn.placeholder = 'Nueva contraseña (mín. 8)';
    passIn.autocomplete = 'new-password';
    const lbl = makeLabeledField(
      `sb-users-reset-${safeId}`,
      `Nueva clave para ${user.username}`,
      passIn
    );

    const savePassBtn = makeButton(
      'sb-btn sb-btn-sm sb-btn-primary',
      'Guardar clave',
      () => {
        runMutation(
          opts.onUpdate
            ? () => opts.onUpdate!({ username: user.username, password: passIn.value })
            : undefined,
          `Contraseña actualizada para ${user.username}.`
        );
      },
      bind,
      rowCleanups
    );
    savePassBtn.disabled = busy;
    const cancelBtn = makeButton(
      'sb-btn sb-btn-sm',
      'Cancelar',
      () => {
        passwordResetUser = null;
        renderList();
        focusResetButton(user.username);
      },
      bind,
      rowCleanups
    );
    bind(
      passIn,
      'keydown',
      (ev: Event) => {
        if ((ev as KeyboardEvent).key === 'Escape') {
          ev.preventDefault();
          passwordResetUser = null;
          renderList();
          focusResetButton(user.username);
        }
      },
      rowCleanups
    );
    subRow.append(lbl, savePassBtn, cancelBtn);
    return subRow;
  };

  const renderManagedRow = (user: ManagedUserSummary): HTMLElement => {
    const safeId = toSafeControlId(user.username);
    const wrapper = hEl('div', 'sb-users-row-group');
    const row = hEl('div', 'sb-users-row');

    const nameWrap = hEl('div', 'sb-users-cell-name');
    nameWrap.append(
      hEl('span', 'sb-users-username', user.username),
      hEl(
        'span',
        `sb-users-badge ${user.active ? 'sb-users-badge-active' : 'sb-users-badge-inactive'}`,
        user.active ? 'Activo' : 'Desactivado'
      )
    );

    const roleSel = hEl('select', 'sb-select');
    roleSel.id = `sb-users-role-${safeId}`;
    roleSel.name = `role_${safeId}`;
    roleSel.setAttribute('aria-label', `Rol de ${user.username}`);
    for (const [val, txt] of [
      ['viewer', 'viewer'],
      ['admin', 'admin']
    ] as const) {
      const o = hEl('option', undefined, txt);
      o.value = val;
      roleSel.appendChild(o);
    }
    const rowDraft = rowDrafts.get(user.username);
    roleSel.value = rowDraft?.role ?? user.role;
    roleSel.disabled = busy;

    const chatIn = hEl('input', 'sb-input');
    chatIn.type = 'text';
    chatIn.id = `sb-users-chat-${safeId}`;
    chatIn.name = `telegram_chat_id_${safeId}`;
    chatIn.setAttribute('aria-label', `Chat ID de ${user.username}`);
    chatIn.value =
      rowDraft !== undefined
        ? rowDraft.chatId
        : user.telegram_chat_id !== null
          ? user.telegram_chat_id
          : '';
    const saveDraft = (): void => {
      const nextRole: AuthRole = isAuthRole(roleSel.value) ? roleSel.value : user.role;
      rowDrafts.set(user.username, {
        role: nextRole,
        chatId: nextRole === 'admin' ? '' : chatIn.value
      });
    };
    const syncRowChat = (persist: boolean): void => {
      const isAdm = roleSel.value === 'admin';
      chatIn.disabled = busy || isAdm;
      chatIn.placeholder = isAdm ? 'En Opciones → Telegram' : 'Sin asignar';
      if (isAdm) chatIn.value = '';
      if (persist) saveDraft();
    };
    syncRowChat(false);
    bind(roleSel, 'change', () => syncRowChat(true), rowCleanups);
    bind(chatIn, 'input', saveDraft, rowCleanups);

    const actions = hEl('div', 'sb-users-actions');
    const saveRowBtn = makeButton(
      'sb-btn sb-btn-sm sb-btn-primary',
      'Guardar',
      () => {
        const nextRole: AuthRole = isAuthRole(roleSel.value) ? roleSel.value : user.role;
        const body: UpdateUserBody =
          nextRole === 'admin'
            ? { username: user.username, role: nextRole }
            : {
                username: user.username,
                role: nextRole,
                telegram_chat_id: chatIn.value.trim() || null
              };
        runMutation(
          opts.onUpdate ? () => opts.onUpdate!(body) : undefined,
          `Usuario ${user.username} actualizado.`,
          () => {
            rowDrafts.delete(user.username);
          }
        );
      },
      bind,
      rowCleanups
    );
    saveRowBtn.disabled = busy;

    const toggleActiveBtn = makeButton(
      'sb-btn sb-btn-sm',
      user.active ? 'Desactivar' : 'Activar',
      () => {
        runMutation(
          opts.onUpdate
            ? () => opts.onUpdate!({ username: user.username, active: !user.active })
            : undefined,
          user.active
            ? `Usuario ${user.username} desactivado.`
            : `Usuario ${user.username} activado.`
        );
      },
      bind,
      rowCleanups
    );
    toggleActiveBtn.disabled = busy;

    const keyBtn = makeButton(
      'sb-btn sb-btn-sm',
      'Clave',
      () => {
        pendingDeleteUser = null;
        passwordResetUser = passwordResetUser === user.username ? null : user.username;
        renderList();
      },
      bind,
      rowCleanups
    );
    keyBtn.dataset.resetUser = user.username;
    keyBtn.disabled = busy;

    actions.append(saveRowBtn, toggleActiveBtn, keyBtn);

    if (pendingDeleteUser === user.username) {
      const confirmDelBtn = makeButton(
        'sb-btn sb-btn-sm sb-btn-danger',
        'Confirmar',
        () => {
          runMutation(
            opts.onDelete ? () => opts.onDelete!({ username: user.username }) : undefined,
            `Usuario ${user.username} eliminado.`,
            () => {
              rowDrafts.delete(user.username);
            }
          );
        },
        bind,
        rowCleanups
      );
      confirmDelBtn.disabled = busy;
      const cancelDelBtn = makeButton(
        'sb-btn sb-btn-sm',
        'No',
        () => {
          pendingDeleteUser = null;
          renderList();
        },
        bind,
        rowCleanups
      );
      actions.append(confirmDelBtn, cancelDelBtn);
    } else {
      const delBtn = makeButton(
        'sb-btn sb-btn-sm sb-btn-danger',
        'Eliminar',
        () => {
          passwordResetUser = null;
          pendingDeleteUser = user.username;
          renderList();
        },
        bind,
        rowCleanups
      );
      delBtn.disabled = busy;
      actions.append(delBtn);
    }

    row.append(nameWrap, roleSel, chatIn, actions);
    wrapper.appendChild(row);
    if (passwordResetUser === user.username) {
      wrapper.appendChild(renderPasswordResetSubRow(user));
    }
    return wrapper;
  };

  const renderList = (): void => {
    for (const fn of rowCleanups.splice(0)) fn();
    listEl.replaceChildren();
    if (!payload) {
      listEl.appendChild(hEl('p', 'sb-users-empty', 'Cargando usuarios…'));
      return;
    }
    const existingNames = new Set(payload.users.map((u) => u.username));
    for (const name of rowDrafts.keys()) {
      if (!existingNames.has(name)) rowDrafts.delete(name);
    }
    for (const u of payload.users) {
      listEl.appendChild(u.is_super_admin ? renderSuperAdminRow(u) : renderManagedRow(u));
    }
  };

  bind(form, 'submit', (ev: Event) => {
    ev.preventDefault();
    if (!opts.onCreate || busy) return;
    const role: AuthRole = isAuthRole(newRoleSel.value) ? newRoleSel.value : 'viewer';
    const body: CreateUserBody = {
      username: newUserIn.value.trim(),
      password: newPassIn.value,
      role,
      ...(role === 'viewer' ? { telegram_chat_id: newChatIn.value.trim() || null } : {})
    };
    busy = true;
    createBtn.disabled = true;
    createBtn.textContent = 'Creando…';
    void opts
      .onCreate(body)
      .then((next) => {
        busy = false;
        createBtn.disabled = false;
        createBtn.textContent = 'Crear usuario';
        payload = next;
        newUserIn.value = '';
        newPassIn.value = '';
        newChatIn.value = '';
        renderList();
      })
      .catch(() => {
        busy = false;
        createBtn.disabled = false;
        createBtn.textContent = 'Crear usuario';
      });
  });

  renderList();

  return {
    element: root,
    update: (next) => {
      payload = next;
      if (loadingState !== 'idle') applyLoading('idle');
      else renderList();
    },
    setLoading: (state) => {
      applyLoading(state);
    },
    setError: (msg) => {
      applyLoading('idle');
      if (msg.length > 0) opts.onNotify?.({ tone: 'error', title: msg });
      if (payload === null && msg.length > 0 && opts.onRetry) {
        listEl.textContent = '';
        listEl.appendChild(createRetryCard(msg, opts.onRetry));
      }
    },
    reset: () => {
      payload = null;
      passwordResetUser = null;
      pendingDeleteUser = null;
      rowDrafts.clear();
      applyLoading('idle');
      renderList();
    },
    destroy: () => {
      loadingRegion.destroy();
      for (const fn of rowCleanups.splice(0)) fn();
      for (const fn of rootCleanups.splice(0)) fn();
      root.remove();
    }
  };
}
