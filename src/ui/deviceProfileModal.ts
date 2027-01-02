/**
 * Native `<dialog>` modals for creating/editing and deleting non-secret
 * Device Profile Templates (`device_profiles`), coordinated on `vaultModalStack`.
 * Uses `createIconSelectWidget` so real device SVG icons are visible in the modal.
 */
import {
  DEVICE_KIND_LABELS_ES,
  DEVICE_KINDS,
  isDeviceKind,
  type DeviceKind
} from '../shared/deviceKinds.ts';
import {
  DEVICE_PROFILE_NAME_MAX_LEN,
  type CreateDeviceProfileInput,
  type DeviceProfileSummary
} from '../shared/deviceProfiles.ts';
import {
  NODE_DEVICE_PROTOCOLS,
  type NodeDeviceProtocol,
  VAULT_PROTOCOL_LABELS_ES
} from '../shared/vault.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { createIconSelectWidget, type IconSelectItem } from './iconSelectWidget.ts';
import { createDialogErrorAndActions } from './modalMotion.ts';
import { hEl } from './svgDom.ts';
import {
  animateVaultDialogOpen,
  createVaultDialogHeader,
  createVaultDialogLifecycle,
  vaultModalStack
} from './vaultProfileModal.ts';

const MODAL_ICON_SIZE = 16;

export interface DeviceProfileModalOptions {
  readonly root: HTMLElement;
  readonly existing: DeviceProfileSummary | null;
  readonly onSubmit: (input: CreateDeviceProfileInput) => Promise<void>;
}

export function openDeviceProfileModal(opts: DeviceProfileModalOptions): void {
  const openEntry = vaultModalStack.open({
    kind: 'DeviceProfileEdit',
    singletonPolicy: 'replace-existing'
  });
  const modalUid = openEntry.modalUid;

  const dialog = document.createElement('dialog');
  dialog.className = 'sb-wol-dialog sb-vault-dialog';
  dialog.style.zIndex = String(openEntry.zIndex);
  const titleId = 'sb-dp-edit-title';
  dialog.setAttribute('aria-labelledby', titleId);

  const form = document.createElement('form');
  form.className = 'sb-wol-body';

  const header = hEl('div', 'sb-wol-header');
  const icon = createFaIconSvg(FA_UI_ICONS.gear, { size: MODAL_ICON_SIZE, ariaHidden: true });
  icon.classList.add('sb-wol-title-icon');
  const title = hEl(
    'h3',
    'sb-wol-title',
    opts.existing ? 'Editar template de dispositivo' : 'Nuevo template de dispositivo'
  );
  title.id = titleId;
  header.append(icon, title);

  const topGrid = hEl('div', 'sb-vault-fields');

  const nameRow = hEl('label', 'sb-vault-field');
  nameRow.appendChild(hEl('span', 'sb-vault-field-label', 'Nombre'));
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.name = 'dp_name';
  nameInput.className = 'sb-input';
  nameInput.required = true;
  nameInput.maxLength = DEVICE_PROFILE_NAME_MAX_LEN;
  nameInput.placeholder = 'Ej. Switch MikroTik (SwOS — SNMPv2c + HTTP)';
  nameInput.value = opts.existing?.name ?? '';
  nameRow.appendChild(nameInput);

  const iconItems: IconSelectItem[] = [
    { value: '', label: 'Automático (sin ícono fijo)', iconKind: null },
    ...DEVICE_KINDS.map((kind) => ({
      value: kind,
      label: DEVICE_KIND_LABELS_ES[kind],
      iconKind: kind
    }))
  ];
  const iconPicker = createIconSelectWidget({
    items: iconItems,
    initialValue: opts.existing?.icon_kind ?? '',
    ariaLabel: 'Ícono del template',
    searchName: 'dp_icon_search',
    searchPlaceholder: 'Buscar ícono…',
    onSelect: () => {}
  });
  const iconRow = hEl('div', 'sb-vault-field');
  iconRow.append(hEl('span', 'sb-vault-field-label', 'Ícono'), iconPicker.el);

  topGrid.append(nameRow, iconRow);

  const protoGroup = hEl('fieldset', 'sb-dp-proto-fieldset');
  const protoHeader = hEl('div', 'sb-dp-proto-header');
  protoHeader.appendChild(hEl('legend', 'sb-dp-proto-legend', 'Protocolos incluidos'));
  const protoCount = hEl('span', 'sb-vault-badge sb-dp-proto-count', '');
  protoHeader.appendChild(protoCount);
  protoGroup.appendChild(protoHeader);

  const protoCheckboxes = new Map<NodeDeviceProtocol, HTMLInputElement>();
  const existingProtos = new Set(opts.existing?.protocols ?? []);
  const protoGrid = hEl('div', 'sb-dp-proto-grid');
  const syncProtoCount = (): void => {
    let selected = 0;
    for (const cb of protoCheckboxes.values()) {
      const parent = cb.closest('.sb-dp-proto-option');
      parent?.classList.toggle('is-checked', cb.checked);
      if (cb.checked) selected += 1;
    }
    protoCount.classList.toggle('is-active', selected > 0);
    if (selected === 0) {
      protoCount.textContent = 'Sin monitoreo';
    } else if (selected === 1) {
      protoCount.textContent = '1 seleccionado';
    } else {
      protoCount.textContent = `${String(selected)} seleccionados`;
    }
  };
  for (const proto of NODE_DEVICE_PROTOCOLS) {
    const label = hEl('label', 'sb-dp-proto-option');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'sb-dp-proto-check';
    cb.name = `dp_proto_${proto}`;
    cb.checked = existingProtos.has(proto);
    label.append(cb, hEl('span', 'sb-dp-proto-option-label', VAULT_PROTOCOL_LABELS_ES[proto]));
    protoCheckboxes.set(proto, cb);
    protoGrid.appendChild(label);
  }
  protoGroup.appendChild(protoGrid);
  syncProtoCount();

  const {
    errEl,
    actions,
    cancelBtn,
    confirmBtn: saveBtn
  } = createDialogErrorAndActions({
    confirmLabel: opts.existing ? 'Guardar cambios' : 'Crear perfil',
    confirmClass: 'sb-btn sb-btn-primary',
    confirmType: 'submit'
  });

  form.append(header, topGrid, protoGroup, errEl, actions);
  dialog.appendChild(form);
  opts.root.appendChild(dialog);

  const lc = createVaultDialogLifecycle(dialog, modalUid, cancelBtn, () => {
    iconPicker.destroy();
  });
  for (const cb of protoCheckboxes.values()) {
    lc.listen(cb, 'change', syncProtoCount);
  }
  lc.listen(form, 'submit', (ev) => {
    ev.preventDefault();
    errEl.hidden = true;
    const trimmedName = nameInput.value.trim();
    if (!trimmedName) {
      errEl.textContent = 'Ingresá un nombre para el template.';
      errEl.hidden = false;
      return;
    }
    const rawIcon = iconPicker.getValue();
    const iconKind: DeviceKind | null = isDeviceKind(rawIcon) ? rawIcon : null;
    const protocols: NodeDeviceProtocol[] = [];
    for (const [proto, cb] of protoCheckboxes) {
      if (cb.checked) protocols.push(proto);
    }

    saveBtn.disabled = true;
    void opts
      .onSubmit({
        name: trimmedName,
        icon_kind: iconKind,
        protocols
      })
      .then(() => {
        lc.close();
      })
      .catch((err: unknown) => {
        errEl.textContent = err instanceof Error ? err.message : 'No se pudo guardar el template.';
        errEl.hidden = false;
      })
      .finally(() => {
        saveBtn.disabled = false;
      });
  });

  dialog.showModal();
  lc.setDriver(animateVaultDialogOpen(dialog, modalUid));
  nameInput.focus();
}

export interface DeviceProfileDeleteModalOptions {
  readonly root: HTMLElement;
  readonly profile: DeviceProfileSummary;
  readonly onConfirm: () => Promise<void>;
}

export function openDeviceProfileDeleteModal(opts: DeviceProfileDeleteModalOptions): void {
  const openEntry = vaultModalStack.open({
    kind: 'DeviceProfileDeleteConfirm',
    singletonPolicy: 'replace-existing'
  });
  const modalUid = openEntry.modalUid;

  const dialog = document.createElement('dialog');
  dialog.className = 'sb-wol-dialog';
  dialog.style.zIndex = String(openEntry.zIndex);
  const titleId = 'sb-dp-delete-title';
  dialog.setAttribute('aria-labelledby', titleId);

  const body = hEl('div', 'sb-wol-body');
  const header = createVaultDialogHeader('Eliminar template de dispositivo', titleId, true);

  const msgEl =
    opts.profile.node_count > 0
      ? hEl(
          'div',
          'sb-wol-warning',
          `¿Eliminar "${opts.profile.name}"? Está asignado a ${String(opts.profile.node_count)} nodo(s). Se desasignará el perfil, pero los overrides puntuales de credenciales se conservarán.`
        )
      : hEl(
          'p',
          'sb-settings-card-desc',
          `¿Eliminar "${opts.profile.name}"? No hay nodos asignados actualmente.`
        );

  const { errEl, actions, cancelBtn, confirmBtn } = createDialogErrorAndActions({
    confirmLabel: 'Eliminar',
    confirmClass: 'sb-btn sb-vault-btn-danger',
    confirmType: 'button'
  });

  body.append(header, msgEl, errEl, actions);
  dialog.appendChild(body);
  opts.root.appendChild(dialog);

  const lc = createVaultDialogLifecycle(dialog, modalUid, cancelBtn);
  lc.listen(confirmBtn, 'click', () => {
    errEl.hidden = true;
    confirmBtn.disabled = true;
    void opts
      .onConfirm()
      .then(() => {
        lc.close();
      })
      .catch((err: unknown) => {
        errEl.textContent = err instanceof Error ? err.message : 'No se pudo eliminar el template.';
        errEl.hidden = false;
      })
      .finally(() => {
        confirmBtn.disabled = false;
      });
  });

  dialog.showModal();
  lc.setDriver(animateVaultDialogOpen(dialog, modalUid));
  cancelBtn.focus();
}
