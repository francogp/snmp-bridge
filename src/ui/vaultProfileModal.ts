/**
 * Reusable native `<dialog>` modals for the protocol-based credential vault
 * (`Opciones → Credenciales` and per-node `Configuración → Protocolos y credenciales`).
 * Backed by `@francogp/auditor/modals` (`createModalStack`, `Z_LAYERS`, WAAPI).
 */
import {
  createModalStack,
  createWaapiModalDriver,
  type ModalAnimationDriver
} from '@francogp/auditor/modals';

import {
  isVaultProtocol,
  VAULT_PROTOCOL_LABELS_ES,
  VAULT_PROTOCOLS,
  type VaultBindingLevel,
  type VaultMetaKey,
  type VaultMutableJsonMap,
  type VaultMutableStringMap,
  type VaultProfileSummary,
  type VaultProtocol,
  type VaultSecretKey
} from '../shared/vault.ts';
import { createFaIconSvg, FA_ALERT_ICONS } from './deviceIcons.ts';
import { copyTextSyncFallback } from './errorsSettingsTab.ts';
import { isReducedMotionPreferred } from './modalMotion.ts';
import { hEl } from './svgDom.ts';
import { HttpError } from './telegramApi.ts';
import type { ToastOptions, ToastTone } from './toast.ts';
import { createVaultProfileApi, submitVaultStepUpApi, updateVaultProfileApi } from './vaultApi.ts';
import { Z_LAYERS } from './zLayers.ts';

const MODAL_ICON_SIZE = 16;
const MS_PER_SECOND = 1000;
const HTTP_UNAUTHORIZED = 401;

export const vaultModalStack = createModalStack<
  | 'VaultStepUp'
  | 'VaultTokenOnce'
  | 'VaultProfileEdit'
  | 'DeviceProfileEdit'
  | 'DeviceProfileDeleteConfirm'
>({
  zLayers: Z_LAYERS,
  defaultSingletonPolicy: 'replace-existing',
  animatedClose: false
});

export interface VaultDialogLifecycle {
  readonly listen: (el: EventTarget, ev: string, fn: EventListener) => void;
  readonly close: () => void;
  readonly setDriver: (driver: ModalAnimationDriver | null) => void;
}

export function createVaultDialogHeader(
  titleText: string,
  titleId: string,
  withWarnIcon = false
): HTMLElement {
  const header = hEl('div', 'sb-wol-header');
  if (withWarnIcon) {
    const icon = createFaIconSvg(FA_ALERT_ICONS.warn, { size: MODAL_ICON_SIZE, ariaHidden: true });
    icon.classList.add('sb-wol-title-icon');
    header.appendChild(icon);
  }
  const title = hEl('h3', 'sb-wol-title', titleText);
  title.id = titleId;
  header.appendChild(title);
  return header;
}

export function createVaultDialogLifecycle(
  dialog: HTMLDialogElement,
  modalUid: string,
  cancelButton: HTMLButtonElement,
  onBeforeClose?: () => void
): VaultDialogLifecycle {
  const cleanups: Array<() => void> = [];
  let driver: ModalAnimationDriver | null = null;
  let closed = false;
  const listen = (el: EventTarget, ev: string, fn: EventListener): void => {
    el.addEventListener(ev, fn);
    cleanups.push(() => el.removeEventListener(ev, fn));
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    onBeforeClose?.();
    driver?.cleanup?.(modalUid);
    for (const fn of cleanups.splice(0)) fn();
    if (dialog.open) dialog.close();
    dialog.remove();
    vaultModalStack.forceClose(modalUid, 'close-button');
  };
  listen(cancelButton, 'click', close);
  listen(dialog, 'cancel', (ev) => {
    ev.preventDefault();
    close();
  });
  return {
    listen,
    close,
    setDriver: (d) => {
      driver = d;
    }
  };
}

export function animateVaultDialogOpen(
  dialog: HTMLDialogElement,
  modalUid: string
): ModalAnimationDriver | null {
  if (isReducedMotionPreferred()) return null;
  const driver = createWaapiModalDriver();
  driver.animateOpen({
    modalUid,
    elements: { panel: dialog, container: dialog },
    preset: vaultModalStack.getDefaultMotionPreset(),
    onComplete: () => {}
  });
  return driver;
}

interface MetaFieldSpec {
  readonly key: VaultMetaKey;
  readonly label: string;
  readonly kind: 'text' | 'checkbox' | 'number' | 'csv';
  readonly placeholder?: string;
}

interface SecretFieldSpec {
  readonly key: VaultSecretKey;
  readonly label: string;
}

interface ProtocolFieldSpec {
  readonly meta: readonly MetaFieldSpec[];
  readonly secrets: readonly SecretFieldSpec[];
}

const PROTOCOL_FIELDS: Readonly<Record<VaultProtocol, ProtocolFieldSpec>> = {
  snmp_v3: {
    meta: [
      { key: 'port', label: 'Puerto (opcional)', kind: 'number', placeholder: '161' },
      { key: 'auth_proto', label: 'Auth proto', kind: 'text', placeholder: 'SHA' },
      { key: 'priv_proto', label: 'Priv proto', kind: 'text', placeholder: 'AES' },
      { key: 'host', label: 'IP del nodo', kind: 'text', placeholder: '192.168.88.1' }
    ],
    secrets: [
      { key: 'user', label: 'Usuario SNMPv3' },
      { key: 'auth_pass', label: 'Auth passphrase' },
      { key: 'priv_pass', label: 'Priv passphrase' }
    ]
  },
  snmp_v2c: {
    meta: [
      { key: 'port', label: 'Puerto (opcional)', kind: 'number', placeholder: '161' },
      { key: 'host', label: 'IP del nodo', kind: 'text', placeholder: '192.168.88.2' }
    ],
    secrets: [{ key: 'community', label: 'Comunidad SNMPv2c' }]
  },
  snmp_v1: {
    meta: [
      { key: 'port', label: 'Puerto (opcional)', kind: 'number', placeholder: '161' },
      { key: 'host', label: 'IP del nodo', kind: 'text', placeholder: '192.168.88.40' }
    ],
    secrets: [{ key: 'community', label: 'Comunidad SNMPv1' }]
  },
  router_rest: {
    meta: [
      { key: 'verify_tls', label: 'Verificar certificado TLS', kind: 'checkbox' },
      { key: 'timeout_sec', label: 'Timeout (s)', kind: 'number', placeholder: '10' },
      {
        key: 'urls',
        label: 'URLs del nodo (coma)',
        kind: 'csv',
        placeholder: 'https://192.168.88.1:8443'
      }
    ],
    secrets: [
      { key: 'user', label: 'Usuario REST' },
      { key: 'pass', label: 'Contraseña REST' }
    ]
  },
  swos_http: {
    meta: [{ key: 'host', label: 'IP del nodo', kind: 'text', placeholder: '192.168.88.2' }],
    secrets: [
      { key: 'user', label: 'Usuario SwOS' },
      { key: 'pass', label: 'Contraseña SwOS' }
    ]
  },
  nvr_isapi: {
    meta: [
      { key: 'verify_tls', label: 'Verificar certificado TLS', kind: 'checkbox' },
      { key: 'timeout_sec', label: 'Timeout (s)', kind: 'number', placeholder: '10' },
      {
        key: 'host',
        label: 'IP o URL del NVR',
        kind: 'text',
        placeholder: 'https://192.168.88.34'
      }
    ],
    secrets: [
      { key: 'user', label: 'Usuario ISAPI' },
      { key: 'pass', label: 'Contraseña ISAPI' }
    ]
  },
  tplink: {
    meta: [
      { key: 'tls_insecure', label: 'Permitir TLS autofirmado', kind: 'checkbox' },
      { key: 'timeout_sec', label: 'Timeout (s)', kind: 'number', placeholder: '10' },
      {
        key: 'hosts',
        label: 'Controladores (coma)',
        kind: 'csv',
        placeholder: 'http://192.168.88.3'
      }
    ],
    secrets: [{ key: 'password', label: 'Contraseña web' }]
  },
  telegram: {
    meta: [
      { key: 'protect_content', label: 'Proteger contenido', kind: 'checkbox' },
      { key: 'timeout_sec', label: 'Timeout (s)', kind: 'number', placeholder: '10' },
      { key: 'hold_down_sec', label: 'Hold-down (s)', kind: 'number', placeholder: '60' },
      { key: 'cooldown_sec', label: 'Cooldown (s)', kind: 'number', placeholder: '300' }
    ],
    secrets: [{ key: 'bot_token', label: 'Bot Token' }]
  },
  windows_exporter: {
    meta: [
      { key: 'scheme', label: 'Esquema (http/https)', kind: 'text', placeholder: 'http' },
      { key: 'port', label: 'Puerto', kind: 'number', placeholder: '9182' },
      { key: 'verify_tls', label: 'Verificar certificado TLS', kind: 'checkbox' },
      { key: 'timeout_sec', label: 'Timeout (s)', kind: 'number', placeholder: '3' },
      { key: 'host', label: 'IP del nodo', kind: 'text', placeholder: '192.168.88.252' }
    ],
    secrets: [
      { key: 'user', label: 'Usuario Basic Auth (opcional)' },
      { key: 'pass', label: 'Contraseña Basic Auth (opcional)' }
    ]
  },
  node_exporter: {
    meta: [
      { key: 'scheme', label: 'Esquema (http/https)', kind: 'text', placeholder: 'http' },
      { key: 'port', label: 'Puerto', kind: 'number', placeholder: '9100' },
      { key: 'verify_tls', label: 'Verificar certificado TLS', kind: 'checkbox' },
      { key: 'timeout_sec', label: 'Timeout (s)', kind: 'number', placeholder: '3' },
      { key: 'host', label: 'IP del nodo', kind: 'text', placeholder: '192.168.88.20' }
    ],
    secrets: [
      { key: 'user', label: 'Usuario Basic Auth (opcional)' },
      { key: 'pass', label: 'Contraseña Basic Auth (opcional)' }
    ]
  }
};

const NODE_ONLY_META_KEYS: ReadonlySet<VaultMetaKey> = new Set<VaultMetaKey>([
  'host',
  'hosts',
  'urls'
]);

function stringifyMetaValue(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

function openVaultStepUpModal(opts: {
  readonly root: HTMLElement;
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly onApproved: (expiresAt: number) => Promise<void> | void;
  readonly onSessionExpired?: () => void;
}): void {
  const openResult = vaultModalStack.tryOpen({
    kind: 'VaultStepUp',
    singletonPolicy: 'replace-existing'
  });
  if (!openResult.created) return;
  const modalUid = openResult.entry.modalUid;

  const dialog = document.createElement('dialog');
  dialog.className = 'sb-wol-dialog';
  const titleId = 'sb-vault-stepup-title';
  dialog.setAttribute('aria-labelledby', titleId);

  const header = createVaultDialogHeader('Confirmación de seguridad', titleId, true);

  const body = hEl('div', '');
  body.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Ingresá tu contraseña de administrador para modificar o probar credenciales (válida por 5 minutos).'
    )
  );
  const inputLabel = hEl('label', 'sb-vault-field');
  inputLabel.appendChild(hEl('span', 'sb-vault-field-label', 'Contraseña'));
  const input = document.createElement('input');
  input.type = 'password';
  input.name = 'step_up_password';
  input.className = 'sb-input';
  input.autocomplete = 'current-password';
  input.placeholder = 'Contraseña de administrador';
  input.setAttribute('aria-label', 'Contraseña de administrador');
  inputLabel.appendChild(input);
  const errEl = hEl('p', 'sb-settings-env-note', '');
  errEl.hidden = true;
  body.append(inputLabel, errEl);

  const actions = hEl('div', 'sb-wol-actions');
  const cancelBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-cancel', 'Cancelar');
  cancelBtn.type = 'button';
  const confirmBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-confirm', 'Confirmar');
  confirmBtn.type = 'submit';
  actions.append(cancelBtn, confirmBtn);

  const form = document.createElement('form');
  form.className = 'sb-wol-body';
  form.append(header, body, actions);
  dialog.appendChild(form);
  opts.root.appendChild(dialog);

  const lc = createVaultDialogLifecycle(dialog, modalUid, cancelBtn, () => {
    input.value = '';
  });
  lc.listen(form, 'submit', (ev) => {
    ev.preventDefault();
    const pw = input.value;
    input.value = '';
    if (!pw) {
      errEl.hidden = false;
      errEl.textContent = 'Ingresá la contraseña.';
      return;
    }
    errEl.hidden = true;
    confirmBtn.disabled = true;
    void submitVaultStepUpApi(opts.baseUrl, pw, opts.fetchFn)
      .then(async (res) => {
        lc.close();
        await opts.onApproved(res.step_up_expires_at);
      })
      .catch((err: unknown) => {
        handleVaultModalError(err, {
          triggerBtn: confirmBtn,
          errEl,
          close: () => lc.close(),
          onSessionExpired: opts.onSessionExpired,
          fallbackMessage: 'Contraseña incorrecta'
        });
      });
  });

  dialog.showModal();
  input.focus();
  lc.setDriver(animateVaultDialogOpen(dialog, modalUid));
}

function handleVaultModalError(
  err: unknown,
  opts: {
    readonly triggerBtn: HTMLButtonElement;
    readonly errEl: HTMLElement;
    readonly close: () => void;
    readonly onSessionExpired?: () => void;
    readonly fallbackMessage: string;
  }
): void {
  opts.triggerBtn.disabled = false;
  if (err instanceof HttpError && err.status === HTTP_UNAUTHORIZED) {
    opts.close();
    opts.onSessionExpired?.();
    return;
  }
  opts.errEl.hidden = false;
  opts.errEl.textContent = err instanceof Error ? err.message : opts.fallbackMessage;
}

export function createStepUpRunner(opts: {
  readonly root: HTMLElement;
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly getExpiresAt: () => number | null;
  readonly setExpiresAt: (exp: number) => void;
  readonly onSessionExpired?: () => void;
}): (action: () => Promise<void> | void) => void {
  const isActive = (): boolean => {
    const exp = opts.getExpiresAt();
    if (!exp) return false;
    return exp > Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  };
  return (action) => {
    if (isActive()) {
      void action();
      return;
    }
    openVaultStepUpModal({
      root: opts.root,
      baseUrl: opts.baseUrl,
      fetchFn: opts.fetchFn,
      onApproved: async (expiresAt) => {
        opts.setExpiresAt(expiresAt);
        await action();
      },
      onSessionExpired: opts.onSessionExpired
    });
  };
}

export function openTokenOnceModal(opts: {
  readonly root: HTMLElement;
  readonly sensorId: string;
  readonly tokenOnce: string;
  readonly onNotify: (tone: ToastTone, message: string) => void;
}): void {
  const openResult = vaultModalStack.tryOpen({
    kind: 'VaultTokenOnce',
    singletonPolicy: 'replace-existing'
  });
  if (!openResult.created) return;
  const modalUid = openResult.entry.modalUid;

  const dialog = document.createElement('dialog');
  dialog.className = 'sb-wol-dialog';
  const titleId = 'sb-vault-token-once-title';
  dialog.setAttribute('aria-labelledby', titleId);

  const header = createVaultDialogHeader(`Token creado: ${opts.sensorId}`, titleId, false);

  const body = hEl('div', 'sb-wol-body');
  body.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Copialo ahora: por seguridad solo se guarda su hash SHA-256 y no podrá volver a mostrarse.'
    )
  );
  const code = document.createElement('input');
  code.type = 'text';
  code.name = 'sensor_token_once';
  code.readOnly = true;
  code.className = 'sb-input sb-wol-mono';
  code.setAttribute('aria-label', `Token único para ${opts.sensorId}`);
  code.value = opts.tokenOnce;
  body.appendChild(code);

  const actions = hEl('div', 'sb-wol-actions');
  const closeBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-cancel', 'Cerrar');
  closeBtn.type = 'button';
  const copyBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-confirm', 'Copiar');
  copyBtn.type = 'button';
  actions.append(closeBtn, copyBtn);

  const lc = createVaultDialogLifecycle(dialog, modalUid, closeBtn, () => {
    code.value = '';
  });
  lc.listen(copyBtn, 'click', () => {
    code.select();
    if (copyTextSyncFallback(opts.tokenOnce)) {
      opts.onNotify('info', 'Token copiado al portapapeles.');
      return;
    }
    if (!navigator.clipboard?.writeText) {
      opts.onNotify('warn', 'No se pudo copiar automáticamente; seleccioná y copiá el token.');
      return;
    }
    void navigator.clipboard.writeText(opts.tokenOnce).then(
      () => opts.onNotify('info', 'Token copiado al portapapeles.'),
      (err: unknown) => {
        opts.onNotify('warn', err instanceof Error ? err.message : 'No se pudo copiar.');
      }
    );
  });

  dialog.append(header, body, actions);
  opts.root.appendChild(dialog);
  dialog.showModal();
  code.select();
  lc.setDriver(animateVaultDialogOpen(dialog, modalUid));
}

export interface OpenVaultProfileModalOptions {
  readonly root: HTMLElement;
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly bindingLevel: VaultBindingLevel;
  readonly initialProtocol?: VaultProtocol;
  readonly existing?: VaultProfileSummary | null;
  readonly fixedNodeId?: string | null;
  readonly fixedLastIp?: string | null;
  readonly onSaved: () => Promise<void> | void;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onSessionExpired?: () => void;
}

export function openVaultProfileModal(opts: OpenVaultProfileModalOptions): void {
  const openResult = vaultModalStack.tryOpen({
    kind: 'VaultProfileEdit',
    singletonPolicy: 'replace-existing'
  });
  if (!openResult.created) return;
  const modalUid = openResult.entry.modalUid;

  const isEdit = Boolean(opts.existing);
  const currentProto: VaultProtocol = opts.existing?.protocol ?? opts.initialProtocol ?? 'snmp_v3';

  const dialog = document.createElement('dialog');
  dialog.className = 'sb-wol-dialog';
  const titleId = 'sb-vault-profile-title';
  dialog.setAttribute('aria-labelledby', titleId);

  const header = hEl('div', 'sb-wol-header');
  const titleText =
    opts.bindingLevel === 'template'
      ? `Template: ${VAULT_PROTOCOL_LABELS_ES[currentProto]}`
      : isEdit
        ? `Editar override (${VAULT_PROTOCOL_LABELS_ES[currentProto]})`
        : 'Nuevo override de nodo';
  const title = hEl('h3', 'sb-wol-title', titleText);
  title.id = titleId;
  header.appendChild(title);

  const form = document.createElement('form');
  form.className = 'sb-wol-body';

  const topGrid = hEl('div', 'sb-vault-fields');
  const protoSel = document.createElement('select');
  protoSel.name = 'vault_protocol';
  protoSel.className = 'sb-input';
  protoSel.setAttribute('aria-label', 'Protocolo');
  for (const p of VAULT_PROTOCOLS) {
    if (opts.bindingLevel === 'node' && p === 'telegram') continue;
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = VAULT_PROTOCOL_LABELS_ES[p];
    if (p === currentProto) opt.selected = true;
    protoSel.appendChild(opt);
  }
  protoSel.disabled = isEdit || Boolean(opts.initialProtocol);
  const protoLbl = hEl('label', 'sb-vault-field');
  protoLbl.append(hEl('span', 'sb-vault-field-label', 'Protocolo'), protoSel);
  topGrid.appendChild(protoLbl);

  const nodeIdInput = document.createElement('input');
  nodeIdInput.type = 'text';
  nodeIdInput.name = 'vault_node_id';
  nodeIdInput.className = 'sb-input';
  nodeIdInput.placeholder = 'dev:AA:BB:CC:DD:EE:FF o ip:192.168.88.2';
  nodeIdInput.value = opts.existing?.node_id ?? opts.fixedNodeId ?? '';
  nodeIdInput.disabled = isEdit || Boolean(opts.fixedNodeId);

  const lastIpInput = document.createElement('input');
  lastIpInput.type = 'text';
  lastIpInput.name = 'vault_last_ip';
  lastIpInput.className = 'sb-input';
  lastIpInput.placeholder = '192.168.88.2';
  lastIpInput.value = opts.existing?.last_ip ?? opts.fixedLastIp ?? '';

  if (opts.bindingLevel === 'node') {
    const nLbl = hEl('label', 'sb-vault-field');
    nLbl.append(hEl('span', 'sb-vault-field-label', 'Nodo (node_id)'), nodeIdInput);
    const ipLbl = hEl('label', 'sb-vault-field');
    ipLbl.append(hEl('span', 'sb-vault-field-label', 'IP del nodo'), lastIpInput);
    topGrid.append(nLbl, ipLbl);
  }

  const enabledLbl = hEl('label', 'sb-vault-toggle');
  const enabledChk = document.createElement('input');
  enabledChk.type = 'checkbox';
  enabledChk.name = 'vault_enabled';
  enabledChk.checked = opts.existing?.enabled ?? true;
  enabledLbl.append(enabledChk, hEl('span', '', 'Habilitado'));

  const optionsWrap = hEl('div', 'sb-vault-options-row');
  const fieldsWrap = hEl('div', 'sb-vault-fields');
  const errEl = hEl('p', 'sb-settings-env-note', '');
  errEl.hidden = true;

  const metaInputs = new Map<VaultMetaKey, HTMLInputElement>();
  const secretInputs = new Map<VaultSecretKey, HTMLInputElement>();

  const rebuildDynamicFields = (proto: VaultProtocol): void => {
    metaInputs.clear();
    secretInputs.clear();
    optionsWrap.replaceChildren(enabledLbl);
    fieldsWrap.replaceChildren();
    const spec = PROTOCOL_FIELDS[proto];
    for (const mf of spec.meta) {
      if (opts.bindingLevel === 'template' && NODE_ONLY_META_KEYS.has(mf.key)) continue;
      const input = document.createElement('input');
      input.name = `vault_meta_${mf.key}`;
      const curVal = opts.existing?.meta_non_secret[mf.key];
      if (mf.kind === 'checkbox') {
        const lbl = hEl('label', 'sb-vault-field-check');
        input.type = 'checkbox';
        input.checked = Boolean(curVal);
        lbl.append(input, hEl('span', '', mf.label));
        optionsWrap.appendChild(lbl);
      } else {
        const lbl = hEl(
          'label',
          mf.kind === 'csv' ? 'sb-vault-field sb-vault-field-full' : 'sb-vault-field'
        );
        lbl.appendChild(hEl('span', 'sb-vault-field-label', mf.label));
        input.type = mf.kind === 'number' ? 'number' : 'text';
        input.className = 'sb-input';
        if (mf.placeholder) input.placeholder = mf.placeholder;
        input.value =
          mf.kind === 'csv' && Array.isArray(curVal)
            ? curVal.join(', ')
            : stringifyMetaValue(curVal);
        lbl.appendChild(input);
        fieldsWrap.appendChild(lbl);
      }
      metaInputs.set(mf.key, input);
    }
    for (const sf of spec.secrets) {
      const isFull = sf.key === 'bot_token';
      const lbl = hEl('label', isFull ? 'sb-vault-field sb-vault-field-full' : 'sb-vault-field');
      lbl.appendChild(hEl('span', 'sb-vault-field-label', sf.label));
      const input = document.createElement('input');
      input.type = 'password';
      input.name = `vault_secret_${sf.key}`;
      input.className = 'sb-input';
      input.autocomplete = 'new-password';
      input.placeholder = opts.existing?.has_secret ? '••••• (mantener)' : 'Requerido';
      lbl.appendChild(input);
      fieldsWrap.appendChild(lbl);
      secretInputs.set(sf.key, input);
    }
  };
  rebuildDynamicFields(currentProto);

  const actions = hEl('div', 'sb-wol-actions');
  const cancelBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-cancel', 'Cancelar');
  cancelBtn.type = 'button';
  const saveBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-confirm', 'Guardar');
  saveBtn.type = 'submit';
  actions.append(cancelBtn, saveBtn);

  form.append(header, topGrid, optionsWrap, fieldsWrap, errEl, actions);
  dialog.appendChild(form);
  opts.root.appendChild(dialog);

  const lc = createVaultDialogLifecycle(dialog, modalUid, cancelBtn, () => {
    for (const el of secretInputs.values()) el.value = '';
  });
  lc.listen(protoSel, 'change', () => {
    if (isVaultProtocol(protoSel.value)) rebuildDynamicFields(protoSel.value);
  });
  lc.listen(form, 'submit', (ev) => {
    ev.preventDefault();
    if (!isVaultProtocol(protoSel.value)) return;
    const proto = protoSel.value;
    const spec = PROTOCOL_FIELDS[proto];
    const meta: VaultMutableJsonMap = {};
    for (const mf of spec.meta) {
      const el = metaInputs.get(mf.key);
      if (!el) continue;
      if (mf.kind === 'checkbox') meta[mf.key] = el.checked;
      else if (mf.kind === 'number') {
        if (el.value.trim()) meta[mf.key] = Number(el.value);
      } else if (mf.kind === 'csv') {
        meta[mf.key] = el.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (el.value.trim()) {
        meta[mf.key] = el.value.trim();
      }
    }
    const secrets: VaultMutableStringMap = {};
    for (const sf of spec.secrets) {
      const el = secretInputs.get(sf.key);
      if (el && el.value.length > 0) secrets[sf.key] = el.value;
    }
    saveBtn.disabled = true;
    errEl.hidden = true;
    const op = opts.existing
      ? updateVaultProfileApi(
          opts.baseUrl,
          opts.existing.id,
          {
            last_ip: opts.bindingLevel === 'node' ? lastIpInput.value.trim() || null : null,
            enabled: enabledChk.checked,
            meta,
            secrets
          },
          opts.fetchFn
        )
      : createVaultProfileApi(
          opts.baseUrl,
          {
            protocol: proto,
            binding_level: opts.bindingLevel,
            node_id: opts.bindingLevel === 'node' ? nodeIdInput.value.trim() : null,
            last_ip: opts.bindingLevel === 'node' ? lastIpInput.value.trim() || null : null,
            enabled: enabledChk.checked,
            meta,
            secrets
          },
          opts.fetchFn
        );

    void op
      .then(async () => {
        for (const el of secretInputs.values()) el.value = '';
        opts.onNotify?.({
          title: 'Credenciales',
          message: `${VAULT_PROTOCOL_LABELS_ES[proto]} guardado.`,
          tone: 'ok'
        });
        lc.close();
        await opts.onSaved();
      })
      .catch((err: unknown) => {
        handleVaultModalError(err, {
          triggerBtn: saveBtn,
          errEl,
          close: () => lc.close(),
          onSessionExpired: opts.onSessionExpired,
          fallbackMessage: 'Error al guardar'
        });
      });
  });

  dialog.showModal();
  lc.setDriver(animateVaultDialogOpen(dialog, modalUid));
}
