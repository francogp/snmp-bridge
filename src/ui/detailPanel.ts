/**
 * Side detail panel DOM renderer (XSS-safe via textContent).
 */
import { isEligiblePhysicalMac } from '../shared/deviceIdentity.ts';
import { resolveDeviceKind } from '../shared/deviceKindResolver.ts';
import {
  DEVICE_KIND_LABELS_ES,
  DEVICE_KINDS,
  type DeviceKind,
  isDeviceKind
} from '../shared/deviceKinds.ts';
import { isLabelDriftEligibleType } from '../shared/labelDrift.ts';
import { flattenLocationOptions, type LocationRecord } from '../shared/locations.ts';
import { DEFAULT_NODE_NAME_ORDER, type NodeNameSource } from '../shared/nodeDisplayName.ts';
import type { TelegramMePayload, TelegramNodeAlertModeMap } from '../shared/telegram.ts';
import {
  DEFAULT_THRESHOLDS,
  resolveThresholdsForKind,
  type ThresholdsConfig
} from '../shared/thresholds.ts';
import {
  type AlertMode,
  isAlertMode,
  type TopologyLink,
  type TopologyNode,
  type WolUiState
} from '../shared/types.ts';
import { isManagedInfraId, isNodeWolOnline } from '../shared/wol.ts';
import { mountActivityTimeline } from './activityTimeline.ts';
import { buildNodeFields } from './detailFields.ts';
import {
  appendHypervisorEditor,
  isHypervisorEditing,
  type SaveHypervisorHandler
} from './detailHypervisorEditor.ts';
import { formatWolUiState } from './detailLabels.ts';
import {
  appendMacLinkEditor,
  isMacLinkEditing,
  type LinkNodeMacHandler,
  type UnlinkNodeMacHandler
} from './detailMacLinkEditor.ts';
import { appendNameSourceSelector, type SaveNameSourceHandler } from './detailNameSource.ts';
import { appendDetailSections } from './detailTables.ts';
import { createDetailTelegramEditor, type DetailTelegramHandle } from './detailTelegramEditor.ts';
import { createFaIconSvg, FA_ALERT_ICONS, FA_DEVICE_ICONS, FA_UI_ICONS } from './deviceIcons.ts';
import type { LoadingState } from './loadingState.ts';
import { hasSelectionInside, hEl } from './svgDom.ts';
import type { ToastOptions } from './toast.ts';

const DETAIL_TABS = ['info', 'config'] as const;
type DetailTab = (typeof DETAIL_TABS)[number];
const DETAIL_TAB_STORAGE_KEY = 'sb_dp_active_tab';

function readStoredDetailTab(): DetailTab {
  try {
    return globalThis.localStorage?.getItem(DETAIL_TAB_STORAGE_KEY) === 'config'
      ? 'config'
      : 'info';
  } catch {
    return 'info';
  }
}

function writeStoredDetailTab(tab: DetailTab): void {
  try {
    globalThis.localStorage?.setItem(DETAIL_TAB_STORAGE_KEY, tab);
  } catch {
    // Ignore storage quota or restricted contexts
  }
}

export type SaveNodeStateHandler = (
  nodeId: string,
  saved: boolean,
  alertMode: AlertMode
) => Promise<boolean>;
export type SaveRouterIntruderPolicyHandler = (
  nodeId: string,
  detectIntruders: boolean
) => Promise<boolean>;
export type SaveCustomNameHandler = (nodeId: string, customName: string | null) => Promise<boolean>;
export type SaveIconKindHandler = (nodeId: string, iconKind: DeviceKind | null) => Promise<boolean>;
export type SaveWolEnabledHandler = (nodeId: string, wolEnabled: boolean) => Promise<boolean>;
export type SaveIgnoreLabelDriftHandler = (nodeId: string, ignore: boolean) => Promise<boolean>;
export type SaveNodeLocationHandler = (nodeId: string, locationId: number | null) => Promise<void>;
export type WakeNodeHandler = (node: TopologyNode) => void;

function isWolEligibleNode(node: TopologyNode): boolean {
  if (isManagedInfraId(node.id)) return false;
  return Boolean(node.mac && isEligiblePhysicalMac(node.mac));
}

function appendWolActionButton(
  host: HTMLElement,
  node: TopologyNode,
  wolState: WolUiState | undefined,
  onWakeNode?: WakeNodeHandler
): () => void {
  if (node.wol_enabled !== true || isNodeWolOnline(node) || !onWakeNode) {
    return () => {
      // No active wake button to clean up
    };
  }
  const wrap = hEl('div', 'sb-dp-wol-action');
  const wakeBtn = hEl(
    'button',
    'sb-btn sb-dp-wol-btn',
    wolState === 'sending' || wolState === 'waking' ? 'Despertando…' : 'Despertar (WoL)'
  );
  wakeBtn.type = 'button';
  wakeBtn.title = formatWolUiState(wolState ?? 'idle');
  wakeBtn.disabled = wolState === 'sending' || wolState === 'waking';
  wakeBtn.prepend(
    createFaIconSvg(FA_ALERT_ICONS.fanStopped, { size: PIN_RADIO_ICON_SIZE, ariaHidden: true })
  );
  const onWakeClick = (): void => {
    onWakeNode(node);
  };
  wakeBtn.addEventListener('click', onWakeClick);
  wrap.appendChild(wakeBtn);
  host.appendChild(wrap);
  return () => {
    wakeBtn.removeEventListener('click', onWakeClick);
  };
}

function appendWolSection(
  host: HTMLElement,
  node: TopologyNode,
  onSaveWolEnabled?: SaveWolEnabledHandler
): () => void {
  if (!onSaveWolEnabled) {
    return () => {
      // No toggle to mount in read-only mode
    };
  }
  const box = hEl('div', 'sb-dp-wol');
  const label = hEl('label', 'sb-dp-trust-check sb-dp-trust-check-wol');
  const chk = globalThis.document.createElement('input');
  chk.type = 'checkbox';
  chk.name = 'sb-dp-wol';
  chk.className = 'sb-dp-wol-checkbox';
  chk.checked = node.wol_enabled === true;
  chk.setAttribute('aria-label', 'Habilitar Wake-on-LAN');
  const powerIcon = createFaIconSvg(FA_ALERT_ICONS.fanStopped, {
    size: PIN_RADIO_ICON_SIZE,
    ariaHidden: true
  });
  powerIcon.classList.add('sb-dp-wol-icon');
  const { body } = createOptionBody('Wake-on-LAN', 'Permite encender el equipo por red (UDP :9)');
  label.append(chk, powerIcon, body);

  const onToggle = (): void => {
    const next = chk.checked;
    chk.disabled = true;
    void onSaveWolEnabled(node.id, next)
      .then((ok) => {
        if (!ok) {
          chk.checked = !next;
        }
      })
      .catch(() => {
        chk.checked = !next;
      })
      .finally(() => {
        chk.disabled = false;
      });
  };
  chk.addEventListener('change', onToggle);

  box.appendChild(label);
  host.appendChild(box);
  return () => {
    chk.removeEventListener('change', onToggle);
  };
}

interface AlertModeHandle {
  readonly cleanup: () => void;
  readonly sync: (nextNode: TopologyNode, nextUnsavedDescendantCount: number) => void;
}

export interface DetailPanelOptions {
  readonly readOnly?: boolean;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly wolState?: WolUiState;
  readonly onSaveWolEnabled?: SaveWolEnabledHandler;
  readonly onSaveIgnoreLabelDrift?: SaveIgnoreLabelDriftHandler;
  readonly onSaveNameSource?: SaveNameSourceHandler;
  readonly nameOrder?: readonly NodeNameSource[];
  readonly onSaveNodeLocation?: SaveNodeLocationHandler;
  readonly locations?: readonly LocationRecord[];
  readonly onWakeNode?: WakeNodeHandler;
  readonly onOpenHistory?: (node: TopologyNode) => void;
  readonly canConfigureTelegram?: boolean;
  readonly telegramUsername?: string;
  readonly telegramPayload?: TelegramMePayload | null;
  readonly onSaveTelegramNodeAlerts?: (
    nodeId: string,
    alerts: TelegramNodeAlertModeMap
  ) => Promise<TelegramMePayload | null>;
  readonly onTelegramLazyLoad?: () => void;
  readonly onOpenTelegramSettings?: () => void;
  readonly activityBaseUrl?: string;
  readonly activityFetchFn?: typeof fetch;
}

interface DetailPanelSession {
  nodeId: string;
  readOnly: boolean;
  canConfigureTelegram: boolean;
  username: string;
  titleText: string;
  chipsSig: string;
  globalSig: string;
  aliasSig: string;
  nameSourceSig: string;
  locationSig: string;
  hypervisorSig: string;
  macLinkSig: string;
  iconSig: string;
  wolSig: string;
  wolActionSig: string;
  kvSig: string;
  sectionsSig: string;
  deleteSig: string;
  titleEl: HTMLElement;
  chipsHost: HTMLElement;
  alertControlsHost: HTMLElement;
  telegramHost: HTMLElement;
  aliasHost: HTMLElement;
  nameSourceHost: HTMLElement;
  locationHost: HTMLElement;
  hypervisorHost: HTMLElement;
  macLinkHost: HTMLElement;
  iconHost: HTMLElement;
  wolHost: HTMLElement;
  wolActionHost: HTMLElement;
  kvHost: HTMLElement;
  sectionsHost: HTMLElement;
  deleteHost: HTMLElement;
  activityHost: HTMLElement;
  chartsHost: HTMLElement;
  alertHandle: AlertModeHandle | null;
  telegramHandle: DetailTelegramHandle | null;
  aliasCleanup: (() => void) | null;
  nameSourceCleanup: (() => void) | null;
  locationCleanup: (() => void) | null;
  hypervisorCleanup: (() => void) | null;
  macLinkCleanup: (() => void) | null;
  iconCleanup: (() => void) | null;
  wolCleanup: (() => void) | null;
  wolActionCleanup: (() => void) | null;
  tabCleanup: (() => void) | null;
  activityCleanup: (() => void) | null;
  deleteCleanup: (() => void) | null;
}

const panelCleanups = new WeakMap<HTMLElement, () => void>();
const panelSessions = new WeakMap<HTMLElement, DetailPanelSession>();
const MAX_ALIAS_LEN = 128;
let aliasInputSeq = 0;
let locationSelectSeq = 0;
const PIN_RADIO_ICON_SIZE = 12;

export function destroyDetailPanel(panel: HTMLElement): void {
  panelCleanups.get(panel)?.();
  panelCleanups.delete(panel);
  panelSessions.delete(panel);
}

function isLocationEditing(panel: HTMLElement): boolean {
  const sel = panel.querySelector<HTMLSelectElement>('.sb-dp-location-select');
  return Boolean(sel && (globalThis.document.activeElement === sel || sel.dataset.dirty === '1'));
}

export function isDetailAliasEditing(panel: HTMLElement): boolean {
  const input = panel.querySelector<HTMLInputElement>('.sb-dp-alias-input');
  if (input && (globalThis.document.activeElement === input || input.dataset.dirty === '1')) {
    return true;
  }
  const iconMenu = panel.querySelector<HTMLElement>('.sb-dp-icon-menu');
  if (iconMenu && !iconMenu.classList.contains('sb-hidden')) return true;
  if (panel.querySelector('.sb-dp-unsave-confirm') !== null) return true;
  return isHypervisorEditing(panel) || isMacLinkEditing(panel) || isLocationEditing(panel);
}

function appendLocationEditor(
  host: HTMLElement,
  node: TopologyNode,
  locations: readonly LocationRecord[],
  onSave: SaveNodeLocationHandler
): () => void {
  let disposed = false;
  const label = hEl('label', 'sb-dp-alias-label', 'Ubicación');
  const row = hEl('div', 'sb-dp-alias-row');
  const select = document.createElement('select');
  locationSelectSeq += 1;
  const selectId = `sb-dp-location-select-${String(locationSelectSeq)}`;
  select.id = selectId;
  select.name = 'sb-dp-location-id';
  select.className = 'sb-dp-location-select sb-input';
  label.htmlFor = selectId;
  const emptyOpt = document.createElement('option');
  emptyOpt.value = '';
  emptyOpt.textContent = 'Sin ubicación';
  select.appendChild(emptyOpt);
  for (const opt of flattenLocationOptions(locations)) {
    const o = document.createElement('option');
    o.value = String(opt.id);
    o.textContent = `${'\u00A0\u00A0\u00A0'.repeat(opt.depth)}${opt.depth > 0 ? '└ ' : ''}${opt.name}`;
    select.appendChild(o);
  }
  const initialVal =
    node.location_id !== null && node.location_id !== undefined ? String(node.location_id) : '';
  select.value = initialVal;
  select.dataset.serverVal = initialVal;
  select.dataset.dirty = '0';

  const saveBtn = hEl('button', 'sb-dp-alias-btn', 'Guardar');
  saveBtn.type = 'button';
  saveBtn.disabled = true;

  const statusEl = hEl('div', 'sb-dp-alias-status');
  row.append(select, saveBtn);
  host.append(label, row, statusEl);

  const onChange = (): void => {
    const isDirty = select.value !== (select.dataset.serverVal ?? '');
    select.dataset.dirty = isDirty ? '1' : '0';
    saveBtn.disabled = !isDirty;
    statusEl.textContent = '';
  };

  const onSaveClick = (): void => {
    const nextVal = select.value;
    const prevVal = select.dataset.serverVal ?? '';
    const nextLocId = nextVal === '' ? null : Number.parseInt(nextVal, 10);
    select.disabled = true;
    saveBtn.disabled = true;
    statusEl.textContent = 'Guardando…';
    void onSave(node.id, nextLocId)
      .then(() => {
        if (disposed) return;
        select.dataset.serverVal = nextVal;
        select.dataset.dirty = '0';
        statusEl.textContent = 'Guardado.';
      })
      .catch((err: unknown) => {
        if (disposed) return;
        select.value = prevVal;
        select.dataset.dirty = '0';
        statusEl.textContent =
          err instanceof Error ? err.message : 'No se pudo guardar la ubicación';
      })
      .finally(() => {
        if (disposed) return;
        select.disabled = false;
        saveBtn.disabled = select.value === (select.dataset.serverVal ?? '');
      });
  };

  select.addEventListener('change', onChange);
  saveBtn.addEventListener('click', onSaveClick);
  return () => {
    disposed = true;
    select.removeEventListener('change', onChange);
    saveBtn.removeEventListener('click', onSaveClick);
  };
}

function updateIdentityChips(chipsHost: HTMLElement, node: TopologyNode): void {
  chipsHost.textContent = '';
  const custom = node.custom_name?.trim() || '';
  const hostName = node.host_name?.trim() || '';
  const routerComment = node.router_comment?.trim() || '';
  const chips: Array<{ cls: string; text: string; title: string }> = [];
  if (custom) {
    chips.push({
      cls: 'sb-dp-name-chip sb-dp-name-custom',
      text: `Local: ${custom}`,
      title: 'Nombre guardado localmente en snmp-bridge'
    });
  }
  if (hostName && hostName !== custom) {
    chips.push({
      cls: 'sb-dp-name-chip',
      text: `Equipo: ${hostName}`,
      title: 'Hostname informado por el propio equipo (SNMP / agente)'
    });
  }
  if (routerComment && routerComment !== custom && routerComment !== hostName) {
    chips.push({
      cls: 'sb-dp-name-chip',
      text: `Router: ${routerComment}`,
      title: 'Comentario DHCP / ARP configurado en el router; se edita ahí'
    });
  }
  chipsHost.style.display = chips.length > 0 ? '' : 'none';
  for (const c of chips) {
    const el = hEl('span', c.cls, c.text);
    el.title = c.title;
    chipsHost.appendChild(el);
  }
}

function appendAliasEditor(
  panel: HTMLElement,
  node: TopologyNode,
  onSaveCustomName: SaveCustomNameHandler,
  onSaveIgnoreLabelDrift?: SaveIgnoreLabelDriftHandler
): () => void {
  const form = globalThis.document.createElement('form');
  form.className = 'sb-dp-alias';
  aliasInputSeq += 1;
  const aliasInputId = `sb-dp-alias-input-${String(aliasInputSeq)}`;
  const label = hEl('label', 'sb-dp-alias-label', 'Nombre local (solo en snmp-bridge)');
  label.htmlFor = aliasInputId;
  const row = hEl('div', 'sb-dp-alias-row');
  const input = globalThis.document.createElement('input');
  input.type = 'text';
  input.id = aliasInputId;
  input.name = 'sb-dp-alias';
  input.className = 'sb-dp-alias-input';
  input.maxLength = MAX_ALIAS_LEN;
  const initialVal = node.custom_name?.trim() ?? '';
  input.value = initialVal;
  input.placeholder = `Usando "${node.name}" (opcional)`;

  const saveBtn = hEl('button', 'sb-dp-alias-btn sb-dp-alias-save', 'Guardar');
  saveBtn.type = 'submit';
  saveBtn.disabled = true;
  const clearBtn = node.custom_name?.trim()
    ? hEl('button', 'sb-dp-alias-btn sb-dp-alias-clear', 'Limpiar')
    : null;
  if (clearBtn) clearBtn.type = 'button';

  const setBusy = (busy: boolean): void => {
    input.disabled = busy;
    saveBtn.disabled = busy || input.value.trim() === initialVal;
    if (clearBtn) clearBtn.disabled = busy;
  };

  const runSave = (nextVal: string | null): void => {
    setBusy(true);
    void onSaveCustomName(node.id, nextVal)
      .then((ok) => {
        if (ok) {
          input.dataset.dirty = '0';
        }
      })
      .catch((err: unknown) => {
        // Error Toast is emitted by plugin.ts.
        console.warn('[detailPanel] saveNodeCustomName failed', err);
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const onInput = (): void => {
    const dirty = input.value.trim() !== initialVal;
    input.dataset.dirty = dirty ? '1' : '0';
    saveBtn.disabled = !dirty;
  };
  const onSubmit = (ev: Event): void => {
    ev.preventDefault();
    const trimmed = input.value.trim();
    if (trimmed === initialVal) return;
    runSave(trimmed.length > 0 ? trimmed : null);
  };
  const onClear = (): void => {
    runSave(null);
  };

  input.addEventListener('input', onInput);
  form.addEventListener('submit', onSubmit);
  clearBtn?.addEventListener('click', onClear);

  row.append(input, saveBtn);
  if (clearBtn) row.appendChild(clearBtn);
  form.append(label, row);

  let driftChk: HTMLInputElement | null = null;
  let onDriftChange: (() => void) | null = null;
  if (onSaveIgnoreLabelDrift && isLabelDriftEligibleType(node.type)) {
    const chkWrap = hEl('label', 'sb-dp-drift-ignore');
    chkWrap.title =
      'Oculta alertas de conflicto entre la etiqueta del puerto y el nombre real del equipo, y mueve el indicador a la franja derecha';
    driftChk = globalThis.document.createElement('input');
    driftChk.type = 'checkbox';
    driftChk.id = `sb-dp-drift-ignore-${String(aliasInputSeq)}`;
    driftChk.name = 'sb-dp-drift-ignore';
    driftChk.className = 'sb-dp-drift-ignore-chk';
    driftChk.checked = node.ignore_label_drift === true;
    driftChk.dataset.serverVal = driftChk.checked ? '1' : '0';
    const chkText = hEl('span', 'sb-dp-drift-ignore-lbl', 'Ignorar desincronización de etiqueta');
    onDriftChange = () => {
      if (!driftChk) return;
      const next = driftChk.checked;
      driftChk.disabled = true;
      void onSaveIgnoreLabelDrift(node.id, next)
        .then((ok) => {
          if (!driftChk) return;
          if (ok) driftChk.dataset.serverVal = next ? '1' : '0';
          else driftChk.checked = driftChk.dataset.serverVal === '1';
        })
        .catch(() => {
          if (driftChk) driftChk.checked = driftChk.dataset.serverVal === '1';
        })
        .finally(() => {
          if (driftChk) driftChk.disabled = false;
        });
    };
    driftChk.addEventListener('change', onDriftChange);
    chkWrap.append(driftChk, chkText);
    form.appendChild(chkWrap);
  }

  panel.appendChild(form);

  return () => {
    input.removeEventListener('input', onInput);
    form.removeEventListener('submit', onSubmit);
    clearBtn?.removeEventListener('click', onClear);
    if (driftChk && onDriftChange) {
      driftChk.removeEventListener('change', onDriftChange);
    }
  };
}

const IGNORE_LOCKED_HINT = 'Guardar primero para ignorar alertas';
const DETECT_LOCKED_HINT = 'Guardar primero para activar detección de intrusos';

function createOptionBody(title: string, desc: string): { body: HTMLElement; descEl: HTMLElement } {
  const body = hEl('span', 'sb-dp-opt-body');
  const descEl = hEl('span', 'sb-dp-opt-desc', desc);
  body.append(hEl('span', 'sb-dp-opt-title', title), descEl);
  return { body, descEl };
}

function createRouterPolicySection(opts: {
  readonly unsavedDescendantCount: number;
  readonly saved: boolean;
  readonly detectIntruders: boolean;
}): { box: HTMLElement; checkbox: HTMLInputElement; label: HTMLElement; descEl: HTMLElement } {
  const policyBox = hEl('div', 'sb-dp-router-policy');
  const policyLabel = hEl('label', 'sb-dp-trust-check sb-dp-trust-check-danger');
  const detectChk = globalThis.document.createElement('input');
  detectChk.type = 'checkbox';
  detectChk.name = 'sb-dp-detect-intruders';
  detectChk.checked = opts.detectIntruders;
  if (!opts.saved) {
    policyLabel.title = DETECT_LOCKED_HINT;
    detectChk.title = DETECT_LOCKED_HINT;
  }
  const desc = !opts.saved ? DETECT_LOCKED_HINT : 'Marca dispositivos no guardados en rojo';
  const optBody = createOptionBody('Detectar intrusos', desc);
  policyLabel.append(
    detectChk,
    createFaIconSvg(FA_ALERT_ICONS.intruder, { size: PIN_RADIO_ICON_SIZE, fill: '#ef4444' }),
    optBody.body
  );
  policyBox.appendChild(policyLabel);
  if (!opts.detectIntruders && opts.unsavedDescendantCount > 0) {
    policyBox.appendChild(
      hEl(
        'div',
        'sb-dp-policy-count',
        `(${String(opts.unsavedDescendantCount)} equipo(s) sin guardar pasarán a Intruso)`
      )
    );
  }
  return { box: policyBox, checkbox: detectChk, label: policyLabel, descEl: optBody.descEl };
}

function createUnsaveConfirmDialog(onConfirm: () => void, onCancel: () => void): HTMLElement {
  const box = hEl('div', 'sb-dp-unsave-confirm');
  box.setAttribute('role', 'alertdialog');
  box.setAttribute('aria-label', 'Confirmar desactivación de detección de intrusos');
  box.appendChild(
    hEl(
      'div',
      'sb-dp-alert-mode-hint',
      'Al quitar Guardado también se desactivará Detectar intrusos en este router.'
    )
  );
  const actions = hEl('div', 'sb-dp-unsave-actions');
  const confirmBtn = hEl('button', 'sb-btn sb-btn-danger', 'Desactivar y quitar');
  confirmBtn.type = 'button';
  const cancelBtn = hEl('button', 'sb-btn', 'Cancelar');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', onCancel);
  confirmBtn.addEventListener('click', onConfirm);
  actions.append(confirmBtn, cancelBtn);
  box.appendChild(actions);
  return box;
}

let alertModeSeq = 0;

function appendAlertModeSelector(
  panel: HTMLElement,
  node: TopologyNode,
  onSaveNodeState?: SaveNodeStateHandler,
  onSaveRouterIntruderPolicy?: SaveRouterIntruderPolicyHandler,
  unsavedDescendantCount = 0
): AlertModeHandle {
  alertModeSeq += 1;
  const groupName = `sb-alert-mode-${String(alertModeSeq)}`;

  const fieldset = globalThis.document.createElement('fieldset');
  fieldset.className = 'sb-dp-alert-mode';
  const legend = globalThis.document.createElement('legend');
  legend.className = 'sb-dp-alert-mode-legend';
  legend.textContent = 'Estado y alertas';
  fieldset.appendChild(legend);

  let currentSaved = Boolean(node.saved);
  let currentMode: AlertMode = node.alert_mode ?? 'normal';
  let currentDetectIntruders = node.type === 'router' && Boolean(node.detect_intruders);
  let confirmBox: HTMLElement | null = null;
  let busy = false;

  const isHub = node.type === 'hub';
  const savedLabel = hEl('label', 'sb-dp-trust-check sb-dp-trust-check-saved');
  const savedChk = globalThis.document.createElement('input');
  savedChk.type = 'checkbox';
  savedChk.name = 'sb-dp-saved';
  savedChk.checked = currentSaved;
  savedChk.disabled = isHub || !onSaveNodeState;
  savedLabel.append(
    savedChk,
    createFaIconSvg(FA_ALERT_ICONS.shield, { size: PIN_RADIO_ICON_SIZE, fill: '#22c55e' }),
    createOptionBody('Guardado', 'No se borra al desconectarse').body
  );
  fieldset.appendChild(savedLabel);

  fieldset.appendChild(hEl('div', 'sb-dp-sublabel', 'Modo de alertas'));

  const list = hEl('div', 'sb-dp-alert-mode-list');
  const options: Array<{ value: AlertMode; title: string; desc: string }> = [
    { value: 'normal', title: 'Normal', desc: 'Alertas estándar según umbrales' },
    { value: 'critical', title: 'Crítico', desc: 'Alerta roja si queda desconectado' },
    {
      value: 'ignored',
      title: 'Ignorar alarmas',
      desc: currentSaved ? 'Silencia todas las alertas' : IGNORE_LOCKED_HINT
    }
  ];

  const radios: HTMLInputElement[] = [];
  let ignoreLabel: HTMLElement | null = null;
  let ignoreDescEl: HTMLElement | null = null;
  let detectChk: HTMLInputElement | null = null;
  let policyLabelEl: HTMLElement | null = null;
  let policyDescEl: HTMLElement | null = null;

  const syncIgnoredMeta = (radio: HTMLInputElement, lockedIgnored: boolean): void => {
    const hint = lockedIgnored ? IGNORE_LOCKED_HINT : '';
    radio.title = hint;
    if (ignoreLabel) ignoreLabel.title = hint;
    if (ignoreDescEl) {
      ignoreDescEl.textContent = currentSaved ? 'Silencia todas las alertas' : IGNORE_LOCKED_HINT;
    }
  };

  const syncDetectControl = (): void => {
    if (!detectChk) return;
    detectChk.checked = currentDetectIntruders;
    const lockedDetect = !currentSaved;
    detectChk.disabled = busy || !onSaveRouterIntruderPolicy || lockedDetect;
    const hint = lockedDetect ? DETECT_LOCKED_HINT : '';
    detectChk.title = hint;
    if (policyLabelEl) policyLabelEl.title = hint;
    if (policyDescEl) {
      policyDescEl.textContent = lockedDetect
        ? DETECT_LOCKED_HINT
        : 'Marca dispositivos no guardados en rojo';
    }
  };

  const syncControls = (): void => {
    savedChk.checked = currentSaved;
    savedChk.disabled = busy || isHub || !onSaveNodeState;
    for (const r of radios) {
      r.checked = r.value === currentMode;
      const lockedIgnored = r.value === 'ignored' && !currentSaved;
      r.disabled = busy || isHub || !onSaveNodeState || lockedIgnored;
      if (r.value === 'ignored') syncIgnoredMeta(r, lockedIgnored);
    }
    syncDetectControl();
  };

  for (const opt of options) {
    const label = hEl('label', `sb-dp-alert-mode-opt sb-dp-opt-${opt.value}`);
    const radio = globalThis.document.createElement('input');
    radio.type = 'radio';
    radio.name = groupName;
    radio.value = opt.value;
    radios.push(radio);
    const optBody = createOptionBody(opt.title, opt.desc);
    const body = optBody.body;
    if (opt.value === 'ignored') {
      ignoreLabel = label;
      ignoreDescEl = optBody.descEl;
    }
    if (opt.value === 'critical') {
      label.append(
        radio,
        createFaIconSvg(FA_ALERT_ICONS.pin, { size: PIN_RADIO_ICON_SIZE, fill: '#f59e0b' }),
        body
      );
    } else if (opt.value === 'ignored') {
      label.append(
        radio,
        createFaIconSvg(FA_ALERT_ICONS.disabled, { size: PIN_RADIO_ICON_SIZE, fill: '#94a3b8' }),
        body
      );
    } else {
      label.append(radio, body);
    }
    list.appendChild(label);
  }
  fieldset.appendChild(list);

  if (node.type === 'router' && onSaveRouterIntruderPolicy) {
    const policy = createRouterPolicySection({
      unsavedDescendantCount,
      saved: currentSaved,
      detectIntruders: currentDetectIntruders
    });
    detectChk = policy.checkbox;
    policyLabelEl = policy.label;
    policyDescEl = policy.descEl;
    fieldset.appendChild(policy.box);
  }

  if (node.type === 'hub' || node.type === 'wan') {
    fieldset.appendChild(
      hEl(
        'div',
        'sb-dp-alert-mode-hint',
        node.type === 'hub'
          ? 'Nota: los hubs posicionales desaparecen si queda ≤ 1 MAC en el puerto.'
          : 'Nota: las interfaces WAN de respaldo en reposo reportan estado caído.'
      )
    );
  }

  const removeConfirm = (): void => {
    confirmBox?.remove();
    confirmBox = null;
  };

  const runBusyUpdate = async <T>(
    task: () => Promise<T>,
    _connectionError: string,
    fallbackValue: T
  ): Promise<T> => {
    busy = true;
    syncControls();
    try {
      return await task();
    } catch {
      return fallbackValue;
    } finally {
      busy = false;
      syncControls();
    }
  };

  const applyStateUpdate = async (nextSaved: boolean, nextMode: AlertMode): Promise<boolean> => {
    if (!onSaveNodeState) return false;
    return runBusyUpdate(
      async () => {
        const ok = await onSaveNodeState(node.id, nextSaved, nextMode);
        if (ok) {
          currentSaved = nextSaved;
          currentMode = nextMode;
          return true;
        }
        return false;
      },
      'Error de conexión al guardar el estado del nodo.',
      false
    );
  };

  const onSavedChange = (): void => {
    removeConfirm();
    const nextSaved = savedChk.checked;
    if (
      !nextSaved &&
      node.type === 'router' &&
      currentDetectIntruders &&
      onSaveRouterIntruderPolicy
    ) {
      savedChk.checked = true;
      confirmBox = createUnsaveConfirmDialog(
        () => {
          void runBusyUpdate(
            async () => {
              const policyOk = await onSaveRouterIntruderPolicy(node.id, false);
              if (!policyOk) {
                return false;
              }
              currentDetectIntruders = false;
              removeConfirm();
              const nextMode: AlertMode = currentMode === 'ignored' ? 'normal' : currentMode;
              const stateOk = await (onSaveNodeState
                ? onSaveNodeState(node.id, false, nextMode)
                : Promise.resolve(false));
              if (stateOk) {
                currentSaved = false;
                currentMode = nextMode;
              }
              return stateOk;
            },
            'Error de conexión al actualizar la política del router.',
            false
          );
        },
        () => {
          removeConfirm();
          syncControls();
        }
      );
      fieldset.appendChild(confirmBox);
      return;
    }
    const nextMode: AlertMode = !nextSaved && currentMode === 'ignored' ? 'normal' : currentMode;
    void applyStateUpdate(nextSaved, nextMode);
  };

  const onChange = (ev: Event): void => {
    const target = ev.target;
    if (!(target instanceof globalThis.HTMLInputElement) || target.type !== 'radio') return;
    if (!isAlertMode(target.value) || target.value === currentMode) return;
    void applyStateUpdate(currentSaved, target.value);
  };

  const onDetectChange = (): void => {
    if (!detectChk || !onSaveRouterIntruderPolicy) return;
    const nextDetect = detectChk.checked;
    void runBusyUpdate(
      async () => {
        const ok = await onSaveRouterIntruderPolicy(node.id, nextDetect);
        if (ok) {
          currentDetectIntruders = nextDetect;
        }
        return ok;
      },
      'Error de conexión al guardar la política de intrusos.',
      false
    );
  };

  const syncPolicyCount = (nextUnsavedCount: number): void => {
    if (!policyLabelEl) return;
    const policyBox = policyLabelEl.parentElement;
    if (!policyBox) return;
    const existing = policyBox.querySelector<HTMLElement>('.sb-dp-policy-count');
    const shouldShow = !currentDetectIntruders && nextUnsavedCount > 0;
    if (shouldShow) {
      const text = `(${String(nextUnsavedCount)} equipo(s) sin guardar pasarán a Intruso)`;
      if (existing) existing.textContent = text;
      else policyBox.appendChild(hEl('div', 'sb-dp-policy-count', text));
    } else {
      existing?.remove();
    }
  };

  syncControls();
  savedChk.addEventListener('change', onSavedChange);
  list.addEventListener('change', onChange);
  detectChk?.addEventListener('change', onDetectChange);
  panel.appendChild(fieldset);

  return {
    cleanup: () => {
      removeConfirm();
      savedChk.removeEventListener('change', onSavedChange);
      list.removeEventListener('change', onChange);
      detectChk?.removeEventListener('change', onDetectChange);
    },
    sync: (nextNode, nextUnsavedCount) => {
      if (!busy) {
        currentSaved = Boolean(nextNode.saved);
        currentMode = nextNode.alert_mode ?? 'normal';
        currentDetectIntruders = nextNode.type === 'router' && Boolean(nextNode.detect_intruders);
        syncControls();
      }
      syncPolicyCount(nextUnsavedCount);
    }
  };
}

const ICON_PICKER_SIZE = 14;
const ICON_PICKER_CARET_SIZE = 10;

function appendIconKindSelector(
  panel: HTMLElement,
  node: TopologyNode,
  onSaveIconKind: SaveIconKindHandler
): () => void {
  const wrap = hEl('div', 'sb-dp-icon-wrap');
  const label = hEl('div', 'sb-dp-alias-label', 'Clasificación del equipo');
  const autoKind = resolveDeviceKind({ ...node, icon_kind: null });

  const trigger = hEl('button', 'sb-dp-icon-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', 'Clasificación del equipo');

  const menu = hEl('div', 'sb-dp-icon-menu sb-hidden');
  const searchInput = hEl('input', 'sb-dp-icon-search');
  searchInput.type = 'search';
  searchInput.name = 'sb-dp-icon-search';
  searchInput.placeholder = 'Buscar clasificación...';
  searchInput.setAttribute('aria-label', 'Filtrar clasificaciones del equipo');
  searchInput.autocomplete = 'off';

  const list = hEl('div', 'sb-dp-icon-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Opciones de clasificación del equipo');

  const emptyEl = hEl('div', 'sb-dp-icon-empty sb-hidden', 'Sin coincidencias');
  emptyEl.setAttribute('role', 'status');
  emptyEl.setAttribute('aria-live', 'polite');
  menu.append(searchInput, list, emptyEl);

  let currentValue = node.icon_kind && isDeviceKind(node.icon_kind) ? node.icon_kind : '';
  const optionButtons: HTMLButtonElement[] = [];

  const normalizeSearch = (text: string): string =>
    text
      .toLowerCase()
      .normalize('NFD')
      .replaceAll(/\p{Diacritic}/gu, '');

  const applyFilter = (rawQuery: string): void => {
    const query = normalizeSearch(rawQuery.trim());
    let visibleCount = 0;
    for (const btn of optionButtons) {
      const haystack = normalizeSearch(btn.textContent ?? '');
      const match = query === '' || haystack.includes(query);
      btn.classList.toggle('sb-hidden', !match);
      if (match) visibleCount += 1;
    }
    emptyEl.classList.toggle('sb-hidden', visibleCount > 0);
  };

  const renderTriggerContent = (): void => {
    const activeKind: DeviceKind = isDeviceKind(currentValue) ? currentValue : autoKind;
    const text = isDeviceKind(currentValue)
      ? `${DEVICE_KIND_LABELS_ES[currentValue]} (Manual)`
      : `Automático (${DEVICE_KIND_LABELS_ES[autoKind]})`;
    trigger.textContent = '';
    const left = hEl('span', 'sb-dp-icon-trigger-left');
    left.append(
      createFaIconSvg(FA_DEVICE_ICONS[activeKind], { size: ICON_PICKER_SIZE }),
      globalThis.document.createTextNode(text)
    );
    trigger.append(left, createFaIconSvg(FA_UI_ICONS.caretDown, { size: ICON_PICKER_CARET_SIZE }));
  };

  const syncOptionStates = (): void => {
    for (const btn of optionButtons) {
      const selected = (btn.dataset.value ?? '') === currentValue;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.classList.toggle('sb-selected', selected);
    }
  };

  const setOpen = (open: boolean, initialChar = ''): void => {
    menu.classList.toggle('sb-hidden', !open);
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    searchInput.value = open ? initialChar : '';
    applyFilter(searchInput.value);
    if (open) searchInput.focus();
  };

  const makeOption = (value: string, kind: DeviceKind, text: string): HTMLButtonElement => {
    const btn = hEl('button', 'sb-dp-icon-opt');
    btn.type = 'button';
    btn.dataset.value = value;
    btn.setAttribute('role', 'option');
    btn.append(
      createFaIconSvg(FA_DEVICE_ICONS[kind], { size: ICON_PICKER_SIZE }),
      globalThis.document.createTextNode(text)
    );
    optionButtons.push(btn);
    list.appendChild(btn);
    return btn;
  };

  makeOption('', autoKind, `Automático (${DEVICE_KIND_LABELS_ES[autoKind]})`);
  for (const kind of DEVICE_KINDS) {
    makeOption(kind, kind, DEVICE_KIND_LABELS_ES[kind]);
  }
  renderTriggerContent();
  syncOptionStates();

  const onTriggerClick = (): void => {
    setOpen(menu.classList.contains('sb-hidden'));
  };

  const onMenuClick = (ev: Event): void => {
    const target = ev.target instanceof globalThis.Element ? ev.target.closest('button') : null;
    if (!target || !menu.contains(target)) return;
    const nextRaw = target.dataset.value ?? '';
    setOpen(false);
    if (nextRaw === currentValue) return;
    const nextKind: DeviceKind | null =
      nextRaw === '' ? null : isDeviceKind(nextRaw) ? nextRaw : null;
    const prevValue = currentValue;
    trigger.disabled = true;
    currentValue = nextRaw;
    renderTriggerContent();
    syncOptionStates();
    void onSaveIconKind(node.id, nextKind)
      .then((ok) => {
        if (!ok) {
          currentValue = prevValue;
          renderTriggerContent();
          syncOptionStates();
        }
      })
      .catch(() => {
        currentValue = prevValue;
        renderTriggerContent();
        syncOptionStates();
      })
      .finally(() => {
        trigger.disabled = false;
      });
  };

  const onDocClick = (ev: Event): void => {
    if (ev.target instanceof globalThis.Node && !wrap.contains(ev.target)) {
      setOpen(false);
    }
  };

  const onSearchInput = (): void => {
    applyFilter(searchInput.value);
  };

  const onTriggerKeyDown = (ev: Event): void => {
    if (!('key' in ev) || typeof ev.key !== 'string') return;
    if ('ctrlKey' in ev && ev.ctrlKey) return;
    if ('metaKey' in ev && ev.metaKey) return;
    if ('altKey' in ev && ev.altKey) return;
    if (ev.key.length === 1 && ev.key.trim().length > 0 && menu.classList.contains('sb-hidden')) {
      ev.preventDefault();
      setOpen(true, ev.key);
    }
  };

  const onKeyDown = (ev: Event): void => {
    if (!('key' in ev) || typeof ev.key !== 'string') return;
    if (ev.key === 'Escape') {
      setOpen(false);
      trigger.focus();
      return;
    }
    if (ev.key === 'Enter' && ev.target === searchInput) {
      ev.preventDefault();
      const firstVisible = optionButtons.find((b) => !b.classList.contains('sb-hidden'));
      firstVisible?.click();
    }
  };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeyDown);
  searchInput.addEventListener('input', onSearchInput);
  menu.addEventListener('click', onMenuClick);
  wrap.addEventListener('keydown', onKeyDown);
  globalThis.document.addEventListener('click', onDocClick);

  wrap.append(label, trigger, menu);
  panel.appendChild(wrap);
  return () => {
    trigger.removeEventListener('click', onTriggerClick);
    trigger.removeEventListener('keydown', onTriggerKeyDown);
    searchInput.removeEventListener('input', onSearchInput);
    menu.removeEventListener('click', onMenuClick);
    wrap.removeEventListener('keydown', onKeyDown);
    globalThis.document.removeEventListener('click', onDocClick);
  };
}

export type DeleteNodeHandler = (nodeId: string) => Promise<boolean>;

function appendDeleteSection(
  host: HTMLElement,
  panel: HTMLElement,
  node: TopologyNode,
  onDeleteNode: DeleteNodeHandler,
  onClose: () => void
): () => void {
  const wrap = hEl('div', 'sb-dp-delete-wrap');
  const triggerBtn = hEl('button', 'sb-dp-danger', 'Eliminar nodo');
  triggerBtn.type = 'button';

  let disposed = false;
  let activeDialog: HTMLElement | null = null;
  const closeDialog = (): void => {
    if (activeDialog) {
      activeDialog.remove();
      activeDialog = null;
      if (!disposed) triggerBtn.focus();
    }
  };

  const onTriggerClick = (): void => {
    if (activeDialog || disposed) return;
    const dialog = hEl('div', 'sb-confirm-dialog');
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.appendChild(
      hEl(
        'div',
        'sb-confirm-msg',
        `¿Seguro que querés eliminar "${node.name}"? Si el equipo sigue conectado, volverá a aparecer en el próximo escaneo.`
      )
    );
    const actions = hEl('div', 'sb-confirm-actions');
    const cancelBtn = hEl('button', 'sb-confirm-cancel', 'Cancelar');
    cancelBtn.type = 'button';
    const confirmBtn = hEl('button', 'sb-confirm-delete', 'Eliminar');
    confirmBtn.type = 'button';
    cancelBtn.addEventListener('click', closeDialog);
    confirmBtn.addEventListener('click', () => {
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      void onDeleteNode(node.id)
        .then((ok) => {
          if (disposed) return;
          if (ok) {
            closeDialog();
            destroyDetailPanel(panel);
            onClose();
          } else {
            closeDialog();
          }
        })
        .catch(() => {
          if (disposed) return;
          closeDialog();
        });
    });
    dialog.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closeDialog();
      }
    });
    actions.append(cancelBtn, confirmBtn);
    dialog.appendChild(actions);
    wrap.appendChild(dialog);
    activeDialog = dialog;
    cancelBtn.focus();
  };

  triggerBtn.addEventListener('click', onTriggerClick);
  wrap.append(triggerBtn);
  host.appendChild(wrap);
  return () => {
    disposed = true;
    triggerBtn.removeEventListener('click', onTriggerClick);
    if (activeDialog) activeDialog.remove();
  };
}

function renderKvFields(
  kvHost: HTMLElement,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  thresholdsConfig?: ThresholdsConfig
): void {
  kvHost.textContent = '';
  for (const f of buildNodeFields(node, linkInfo, thresholdsConfig)) {
    if (f.k === 'Nombre') continue;
    kvHost.appendChild(hEl('div', 'sb-dp-k', f.k));
    const valEl = hEl('div', 'sb-dp-v', f.v);
    if (f.rawHint) valEl.title = f.rawHint;
    kvHost.appendChild(valEl);
  }
}

interface DetailSignatures {
  readonly titleText: string;
  readonly chipsSig: string;
  readonly globalSig: string;
  readonly aliasSig: string;
  readonly nameSourceSig: string;
  readonly locationSig: string;
  readonly hypervisorSig: string;
  readonly macLinkSig: string;
  readonly iconSig: string;
  readonly wolSig: string;
  readonly kvSig: string;
  readonly sectionsSig: string;
  readonly deleteSig: string;
}

interface DetailCallbacks {
  readonly onClose: () => void;
  readonly onSaveNodeState?: SaveNodeStateHandler;
  readonly onSaveCustomName?: SaveCustomNameHandler;
  readonly onSaveRouterIntruderPolicy?: SaveRouterIntruderPolicyHandler;
  readonly onSaveIconKind?: SaveIconKindHandler;
  readonly onDeleteNode?: DeleteNodeHandler;
  readonly onSaveHypervisor?: SaveHypervisorHandler;
  readonly onLinkNodeMac?: LinkNodeMacHandler;
  readonly onUnlinkNodeMac?: UnlinkNodeMacHandler;
  readonly onSaveWolEnabled?: SaveWolEnabledHandler;
  readonly onSaveIgnoreLabelDrift?: SaveIgnoreLabelDriftHandler;
  readonly onSaveNameSource?: SaveNameSourceHandler;
  readonly nameOrder?: readonly NodeNameSource[];
  readonly onSaveNodeLocation?: SaveNodeLocationHandler;
  readonly locations?: readonly LocationRecord[];
  readonly onWakeNode?: WakeNodeHandler;
  readonly onOpenHistory?: (node: TopologyNode) => void;
  readonly onNotify?: (opts: ToastOptions) => void;
}

function buildSectionsSignature(node: TopologyNode, thresholdsConfig?: ThresholdsConfig): string {
  return JSON.stringify([
    node.type,
    node.status,
    'storage' in node ? node.storage : null,
    'queues' in node ? node.queues : null,
    'details' in node ? node.details : null,
    'hdd' in node ? node.hdd : null,
    'ports' in node ? node.ports : null,
    'interfaces' in node ? node.interfaces : null,
    'cameras' in node ? node.cameras : null,
    'printer' in node ? node.printer : null,
    thresholdsConfig
      ? resolveThresholdsForKind(resolveDeviceKind(node), thresholdsConfig).printer_supply
      : DEFAULT_THRESHOLDS.global.printer_supply
  ]);
}

function computeDetailSignatures(
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  unsavedDescendantCount: number,
  thresholdsConfig?: ThresholdsConfig,
  wolState?: WolUiState,
  locations: readonly LocationRecord[] = [],
  nameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER,
  readOnly = false
): DetailSignatures {
  const titleText = node.name.trim().length > 0 ? node.name : node.id;
  if (titleText.trim().length === 0) {
    throw new Error('Topology node is missing required identifier');
  }
  const fields = buildNodeFields(node, linkInfo, thresholdsConfig);
  const aliasSig = JSON.stringify([
    node.custom_name ?? '',
    node.host_name ?? '',
    node.router_comment ?? '',
    node.name
  ]);
  const nameSourceSig = JSON.stringify([
    node.name_source ?? 'auto',
    nameOrder,
    node.custom_name?.trim() ?? '',
    node.router_comment?.trim() ?? '',
    node.host_name?.trim() ?? '',
    node.parent_tag?.trim() ?? '',
    node.ip?.trim() ?? '',
    node.mac?.trim() ?? '',
    node.id,
    readOnly
  ]);
  const locationSig = JSON.stringify([
    node.location_id ?? null,
    node.location_name ?? '',
    node.location_parent_name ?? '',
    node.location_path ?? '',
    locations.map((l) => [l.id, l.name, l.parent_id])
  ]);
  const chipsSig = JSON.stringify([
    node.custom_name?.trim() ?? '',
    node.host_name?.trim() ?? '',
    node.router_comment?.trim() ?? ''
  ]);
  const hypervisorSig =
    node.type === 'host' ? JSON.stringify([node.hypervisor_name ?? '', node.vm_notes ?? '']) : '';
  const macLinkSig = (node.manual_linked_macs ?? []).join(',');
  const iconSig = JSON.stringify([node.icon_kind ?? '', node.type, node.name]);
  const wolSig = JSON.stringify([
    node.wol_enabled === true,
    isNodeWolOnline(node),
    wolState ?? 'idle'
  ]);
  const kvSig = JSON.stringify(fields);
  const sectionsSig = buildSectionsSignature(node, thresholdsConfig);
  const deleteSig = JSON.stringify([node.id, node.name]);
  const globalSig = JSON.stringify([
    titleText,
    node.saved ?? false,
    node.alert_mode ?? 'normal',
    node.type === 'router' ? Boolean(node.detect_intruders) : false,
    unsavedDescendantCount,
    aliasSig,
    nameSourceSig,
    locationSig,
    hypervisorSig,
    macLinkSig,
    iconSig,
    wolSig,
    kvSig,
    sectionsSig,
    deleteSig
  ]);
  return {
    titleText,
    chipsSig,
    globalSig,
    aliasSig,
    nameSourceSig,
    locationSig,
    hypervisorSig,
    macLinkSig,
    iconSig,
    wolSig,
    kvSig,
    sectionsSig,
    deleteSig
  };
}

function replaceSlot(
  host: HTMLElement,
  prevCleanup: (() => void) | null,
  mount: () => () => void
): () => void {
  prevCleanup?.();
  host.textContent = '';
  return mount();
}

function tryReplaceSlot(
  host: HTMLElement,
  currentCleanup: (() => void) | null,
  blocked: boolean,
  mount: () => () => void
): { cleanup: (() => void) | null; replaced: boolean } {
  if (blocked) return { cleanup: currentCleanup, replaced: false };
  return { cleanup: replaceSlot(host, currentCleanup, mount), replaced: true };
}

function syncDriftIgnoreCheckbox(aliasHost: HTMLElement, node: TopologyNode): void {
  const liveDriftChk = aliasHost.querySelector<HTMLInputElement>('.sb-dp-drift-ignore-chk');
  if (!liveDriftChk) return;
  const serverVal = node.ignore_label_drift === true;
  liveDriftChk.dataset.serverVal = serverVal ? '1' : '0';
  if (!liveDriftChk.disabled) liveDriftChk.checked = serverVal;
}

function trySyncNodeSlot(opts: {
  readonly changed: boolean;
  readonly blocked: boolean;
  readonly apply: () => void;
}): boolean {
  if (!opts.changed) return false;
  if (opts.blocked) return true;
  opts.apply();
  return false;
}

function updateDetailSession(
  panel: HTMLElement,
  existing: DetailPanelSession,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  sigs: DetailSignatures,
  cbs: DetailCallbacks,
  unsavedDescendantCount: number,
  thresholdsConfig?: ThresholdsConfig,
  wolState?: WolUiState,
  telegramPayload?: TelegramMePayload | null
): void {
  const prevScrollTop = panel.scrollTop;
  existing.telegramHandle?.sync(node, telegramPayload ?? null);
  syncDriftIgnoreCheckbox(existing.aliasHost, node);
  if (existing.globalSig === sigs.globalSig) {
    panel.style.display = 'block';
    if (panel.scrollTop !== prevScrollTop) panel.scrollTop = prevScrollTop;
    return;
  }
  const active = globalThis.document.activeElement;
  const hostHasFocus = (host: HTMLElement): boolean => active !== null && host.contains(active);
  let skippedAnySlot = false;
  const syncSlot = (
    enabled: boolean,
    prevSig: string,
    nextSig: string,
    host: HTMLElement,
    cleanup: (() => void) | null,
    mount: () => () => void,
    onDone: (nextCleanup: (() => void) | null) => void,
    extraBlocked = false
  ): void => {
    if (!enabled || prevSig === nextSig) return;
    const res = tryReplaceSlot(
      host,
      cleanup,
      extraBlocked || hostHasFocus(host) || hasSelectionInside(host),
      mount
    );
    if (res.replaced) onDone(res.cleanup);
    else skippedAnySlot = true;
  };

  if (
    trySyncNodeSlot({
      changed: existing.titleText !== sigs.titleText,
      blocked: hasSelectionInside(existing.titleEl),
      apply: () => {
        existing.titleEl.textContent = sigs.titleText;
        existing.titleText = sigs.titleText;
      }
    })
  ) {
    skippedAnySlot = true;
  }
  if (
    trySyncNodeSlot({
      changed: existing.chipsSig !== sigs.chipsSig,
      blocked: hasSelectionInside(existing.chipsHost),
      apply: () => {
        updateIdentityChips(existing.chipsHost, node);
        existing.chipsSig = sigs.chipsSig;
      }
    })
  ) {
    skippedAnySlot = true;
  }
  existing.alertHandle?.sync(node, unsavedDescendantCount);

  const onSaveCustomName = cbs.onSaveCustomName;
  if (onSaveCustomName) {
    syncSlot(
      true,
      existing.aliasSig,
      sigs.aliasSig,
      existing.aliasHost,
      existing.aliasCleanup,
      () =>
        appendAliasEditor(existing.aliasHost, node, onSaveCustomName, cbs.onSaveIgnoreLabelDrift),
      (c) => {
        existing.aliasCleanup = c;
        existing.aliasSig = sigs.aliasSig;
      }
    );
  }
  syncSlot(
    true,
    existing.nameSourceSig,
    sigs.nameSourceSig,
    existing.nameSourceHost,
    existing.nameSourceCleanup,
    () =>
      appendNameSourceSelector(
        existing.nameSourceHost,
        node,
        cbs.nameOrder ?? DEFAULT_NODE_NAME_ORDER,
        cbs.onSaveNameSource,
        existing.readOnly
      ),
    (c) => {
      existing.nameSourceCleanup = c;
      existing.nameSourceSig = sigs.nameSourceSig;
    }
  );
  const onSaveNodeLocation = cbs.onSaveNodeLocation;
  if (onSaveNodeLocation) {
    syncSlot(
      node.type !== 'wan',
      existing.locationSig,
      sigs.locationSig,
      existing.locationHost,
      existing.locationCleanup,
      () =>
        appendLocationEditor(existing.locationHost, node, cbs.locations ?? [], onSaveNodeLocation),
      (c) => {
        existing.locationCleanup = c;
        existing.locationSig = sigs.locationSig;
      },
      isLocationEditing(panel)
    );
  }
  const onSaveHypervisor = cbs.onSaveHypervisor;
  if (onSaveHypervisor && node.type === 'host') {
    syncSlot(
      true,
      existing.hypervisorSig,
      sigs.hypervisorSig,
      existing.hypervisorHost,
      existing.hypervisorCleanup,
      () => appendHypervisorEditor(existing.hypervisorHost, node, onSaveHypervisor),
      (c) => {
        existing.hypervisorCleanup = c;
        existing.hypervisorSig = sigs.hypervisorSig;
      }
    );
  }
  syncSlot(
    Boolean((cbs.onLinkNodeMac || cbs.onUnlinkNodeMac) && node.id.startsWith('dev:')),
    existing.macLinkSig,
    sigs.macLinkSig,
    existing.macLinkHost,
    existing.macLinkCleanup,
    () =>
      appendMacLinkEditor(
        existing.macLinkHost,
        node,
        cbs.onLinkNodeMac,
        cbs.onUnlinkNodeMac,
        cbs.onNotify
      ),
    (c) => {
      existing.macLinkCleanup = c;
      existing.macLinkSig = sigs.macLinkSig;
    }
  );
  const onSaveIconKind = cbs.onSaveIconKind;
  if (onSaveIconKind) {
    syncSlot(
      true,
      existing.iconSig,
      sigs.iconSig,
      existing.iconHost,
      existing.iconCleanup,
      () => appendIconKindSelector(existing.iconHost, node, onSaveIconKind),
      (c) => {
        existing.iconCleanup = c;
        existing.iconSig = sigs.iconSig;
      }
    );
  }
  syncSlot(
    Boolean(cbs.onSaveWolEnabled && isWolEligibleNode(node)),
    existing.wolSig,
    sigs.wolSig,
    existing.wolHost,
    existing.wolCleanup,
    () => appendWolSection(existing.wolHost, node, cbs.onSaveWolEnabled),
    (c) => {
      existing.wolCleanup = c;
      existing.wolSig = sigs.wolSig;
    }
  );
  syncSlot(
    Boolean(cbs.onWakeNode && isWolEligibleNode(node)),
    existing.wolActionSig,
    sigs.wolSig,
    existing.wolActionHost,
    existing.wolActionCleanup,
    () => appendWolActionButton(existing.wolActionHost, node, wolState, cbs.onWakeNode),
    (c) => {
      existing.wolActionCleanup = c;
      existing.wolActionSig = sigs.wolSig;
    }
  );
  if (
    trySyncNodeSlot({
      changed: existing.kvSig !== sigs.kvSig,
      blocked: hasSelectionInside(existing.kvHost),
      apply: () => {
        renderKvFields(existing.kvHost, node, linkInfo, thresholdsConfig);
        existing.kvSig = sigs.kvSig;
      }
    })
  ) {
    skippedAnySlot = true;
  }
  if (
    trySyncNodeSlot({
      changed: existing.sectionsSig !== sigs.sectionsSig,
      blocked: hostHasFocus(existing.sectionsHost) || hasSelectionInside(existing.sectionsHost),
      apply: () => {
        existing.sectionsHost.textContent = '';
        appendDetailSections(existing.sectionsHost, node, cbs.onOpenHistory, thresholdsConfig);
        existing.sectionsSig = sigs.sectionsSig;
      }
    })
  ) {
    skippedAnySlot = true;
  }
  const onDeleteNode = cbs.onDeleteNode;
  if (onDeleteNode) {
    syncSlot(
      true,
      existing.deleteSig,
      sigs.deleteSig,
      existing.deleteHost,
      existing.deleteCleanup,
      () => appendDeleteSection(existing.deleteHost, panel, node, onDeleteNode, cbs.onClose),
      (c) => {
        existing.deleteCleanup = c;
        existing.deleteSig = sigs.deleteSig;
      },
      existing.deleteHost.querySelector('.sb-confirm-dialog') !== null
    );
  }
  if (!skippedAnySlot) {
    existing.globalSig = sigs.globalSig;
  }
  panel.style.display = 'block';
  panel.scrollTop = prevScrollTop;
}

function resolveEffectiveDetailCallbacks(
  readOnly: boolean,
  onClose: () => void,
  onSaveNodeState?: SaveNodeStateHandler,
  onSaveCustomName?: SaveCustomNameHandler,
  onSaveRouterIntruderPolicy?: SaveRouterIntruderPolicyHandler,
  onSaveIconKind?: SaveIconKindHandler,
  onDeleteNode?: DeleteNodeHandler,
  onSaveHypervisor?: SaveHypervisorHandler,
  onLinkNodeMac?: LinkNodeMacHandler,
  onUnlinkNodeMac?: UnlinkNodeMacHandler,
  panelOptions?: DetailPanelOptions
): DetailCallbacks {
  return {
    onClose,
    onSaveNodeState: readOnly ? undefined : onSaveNodeState,
    onSaveCustomName: readOnly ? undefined : onSaveCustomName,
    onSaveRouterIntruderPolicy: readOnly ? undefined : onSaveRouterIntruderPolicy,
    onSaveIconKind: readOnly ? undefined : onSaveIconKind,
    onDeleteNode: readOnly ? undefined : onDeleteNode,
    onSaveHypervisor: readOnly ? undefined : onSaveHypervisor,
    onLinkNodeMac: readOnly ? undefined : onLinkNodeMac,
    onUnlinkNodeMac: readOnly ? undefined : onUnlinkNodeMac,
    onSaveWolEnabled: readOnly ? undefined : panelOptions?.onSaveWolEnabled,
    onSaveIgnoreLabelDrift: readOnly ? undefined : panelOptions?.onSaveIgnoreLabelDrift,
    onSaveNameSource: readOnly ? undefined : panelOptions?.onSaveNameSource,
    nameOrder: panelOptions?.nameOrder ?? DEFAULT_NODE_NAME_ORDER,
    onSaveNodeLocation: readOnly ? undefined : panelOptions?.onSaveNodeLocation,
    locations: panelOptions?.locations,
    onWakeNode: readOnly ? undefined : panelOptions?.onWakeNode,
    onOpenHistory: panelOptions?.onOpenHistory,
    onNotify: panelOptions?.onNotify
  };
}

export function renderDetailPanel(
  panel: HTMLElement,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  onClose: () => void,
  onSaveNodeState?: SaveNodeStateHandler,
  onSaveCustomName?: SaveCustomNameHandler,
  onSaveRouterIntruderPolicy?: SaveRouterIntruderPolicyHandler,
  onSaveIconKind?: SaveIconKindHandler,
  onDeleteNode?: DeleteNodeHandler,
  onSaveHypervisor?: SaveHypervisorHandler,
  unsavedDescendantCount = 0,
  thresholdsConfig?: ThresholdsConfig,
  onLinkNodeMac?: LinkNodeMacHandler,
  onUnlinkNodeMac?: UnlinkNodeMacHandler,
  panelOptions?: DetailPanelOptions
): void {
  const readOnly = panelOptions?.readOnly === true;
  const effCbs = resolveEffectiveDetailCallbacks(
    readOnly,
    onClose,
    onSaveNodeState,
    onSaveCustomName,
    onSaveRouterIntruderPolicy,
    onSaveIconKind,
    onDeleteNode,
    onSaveHypervisor,
    onLinkNodeMac,
    onUnlinkNodeMac,
    panelOptions
  );
  const {
    onSaveNodeState: effSaveNodeState,
    onSaveCustomName: effSaveCustomName,
    onSaveRouterIntruderPolicy: effSaveRouterIntruderPolicy,
    onSaveIconKind: effSaveIconKind,
    onDeleteNode: effDeleteNode,
    onSaveHypervisor: effSaveHypervisor,
    onLinkNodeMac: effLinkNodeMac,
    onUnlinkNodeMac: effUnlinkNodeMac,
    onSaveWolEnabled: effSaveWolEnabled,
    onSaveIgnoreLabelDrift: effSaveIgnoreLabelDrift,
    onWakeNode: effWakeNode,
    onOpenHistory
  } = effCbs;
  const wolState = panelOptions?.wolState;
  const canConfigureTelegram = panelOptions?.canConfigureTelegram === true;
  const telegramUsername = panelOptions?.telegramUsername ?? '';
  const telegramPayload = panelOptions?.telegramPayload ?? null;

  const sigs = computeDetailSignatures(
    node,
    linkInfo,
    unsavedDescendantCount,
    thresholdsConfig,
    wolState,
    panelOptions?.locations,
    effCbs.nameOrder,
    readOnly
  );
  const existing = panelSessions.get(panel);
  if (
    existing &&
    existing.nodeId === node.id &&
    existing.readOnly === readOnly &&
    existing.canConfigureTelegram === canConfigureTelegram &&
    existing.username === telegramUsername
  ) {
    updateDetailSession(
      panel,
      existing,
      node,
      linkInfo,
      sigs,
      effCbs,
      unsavedDescendantCount,
      thresholdsConfig,
      wolState,
      telegramPayload
    );
    return;
  }

  destroyDetailPanel(panel);
  panel.textContent = '';

  const stickyTop = hEl('div', 'sb-dp-sticky-top');
  const head = hEl('div', 'sb-dp-head');
  const headText = hEl('div', 'sb-dp-head-text');
  const titleEl = hEl('div', 'sb-dp-title', sigs.titleText);
  const chipsHost = hEl('div', 'sb-dp-names');
  updateIdentityChips(chipsHost, node);
  headText.append(titleEl, chipsHost);
  head.appendChild(headText);
  const closeBtn = hEl('button', 'sb-dp-close');
  closeBtn.type = 'button';
  closeBtn.appendChild(createFaIconSvg(FA_UI_ICONS.xmark, { size: PIN_RADIO_ICON_SIZE }));
  closeBtn.setAttribute('aria-label', 'Cerrar detalle');
  head.appendChild(closeBtn);

  const tabBar = hEl('div', 'sb-dp-tabs');
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Secciones del detalle');
  const tabInfoBtn = hEl('button', 'sb-dp-tab', 'Información');
  tabInfoBtn.type = 'button';
  tabInfoBtn.id = 'sb-dp-tab-info';
  tabInfoBtn.dataset.dpTab = 'info';
  tabInfoBtn.setAttribute('role', 'tab');
  tabInfoBtn.setAttribute('aria-controls', 'sb-dp-panel-info');
  const tabConfigBtn = hEl('button', 'sb-dp-tab', 'Configuración');
  tabConfigBtn.type = 'button';
  tabConfigBtn.id = 'sb-dp-tab-config';
  tabConfigBtn.dataset.dpTab = 'config';
  tabConfigBtn.setAttribute('role', 'tab');
  tabConfigBtn.setAttribute('aria-controls', 'sb-dp-panel-config');
  tabBar.append(tabInfoBtn, tabConfigBtn);
  stickyTop.append(head, tabBar);

  const infoPane = hEl('div', 'sb-dp-pane');
  infoPane.id = 'sb-dp-panel-info';
  infoPane.setAttribute('role', 'tabpanel');
  infoPane.setAttribute('aria-labelledby', 'sb-dp-tab-info');
  const configPane = hEl('div', 'sb-dp-pane');
  configPane.id = 'sb-dp-panel-config';
  configPane.setAttribute('role', 'tabpanel');
  configPane.setAttribute('aria-labelledby', 'sb-dp-tab-config');

  let activeTab: DetailTab = readStoredDetailTab();
  const setActiveTab = (tab: DetailTab, persist = true): void => {
    activeTab = tab;
    const isInfo = tab === 'info';
    tabInfoBtn.classList.toggle('is-active', isInfo);
    tabInfoBtn.setAttribute('aria-selected', String(isInfo));
    tabInfoBtn.tabIndex = isInfo ? 0 : -1;
    tabConfigBtn.classList.toggle('is-active', !isInfo);
    tabConfigBtn.setAttribute('aria-selected', String(!isInfo));
    tabConfigBtn.tabIndex = isInfo ? -1 : 0;
    infoPane.hidden = !isInfo;
    configPane.hidden = isInfo;
    if (persist) writeStoredDetailTab(tab);
  };
  setActiveTab(activeTab, false);
  const onTabInfoClick = (): void => setActiveTab('info');
  const onTabConfigClick = (): void => setActiveTab('config');
  const onTabKeyDown = (ev: KeyboardEvent): void => {
    let nextTab: DetailTab | null = null;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
      const idx = DETAIL_TABS.indexOf(activeTab);
      const delta = ev.key === 'ArrowRight' ? 1 : -1;
      nextTab = DETAIL_TABS[(idx + delta + DETAIL_TABS.length) % DETAIL_TABS.length] ?? null;
    } else if (ev.key === 'Home') {
      nextTab = DETAIL_TABS[0];
    } else if (ev.key === 'End') {
      nextTab = DETAIL_TABS[DETAIL_TABS.length - 1] ?? null;
    }
    if (!nextTab) return;
    ev.preventDefault();
    setActiveTab(nextTab);
    (nextTab === 'info' ? tabInfoBtn : tabConfigBtn).focus();
  };
  tabInfoBtn.addEventListener('click', onTabInfoClick);
  tabConfigBtn.addEventListener('click', onTabConfigClick);
  tabBar.addEventListener('keydown', onTabKeyDown);
  const tabCleanup = (): void => {
    tabInfoBtn.removeEventListener('click', onTabInfoClick);
    tabConfigBtn.removeEventListener('click', onTabConfigClick);
    tabBar.removeEventListener('keydown', onTabKeyDown);
  };

  const alertControlsHost = hEl('div', 'sb-dp-alerts-slot');
  const telegramHost = hEl('div', 'sb-dp-telegram-slot');
  const aliasHost = hEl('div', 'sb-dp-alias-slot');
  const nameSourceHost = hEl('div', 'sb-dp-name-source-slot');
  const locationHost = hEl('div', 'sb-dp-location-slot');
  const hypervisorHost = hEl('div', 'sb-dp-hypervisor-slot');
  const macLinkHost = hEl('div', 'sb-dp-maclink-slot');
  const iconHost = hEl('div', 'sb-dp-icon-slot');
  const wolHost = hEl('div', 'sb-dp-wol-slot');
  const wolActionHost = hEl('div', 'sb-dp-wol-action-slot');
  const kvHost = hEl('div', 'sb-dp-kv');
  const sectionsHost = hEl('div', 'sb-dp-sections-slot');
  const deleteHost = hEl('div', 'sb-dp-delete-slot');
  const activityHost = hEl('div', 'sb-dp-activity-slot');
  const chartsHost = hEl('div', 'sb-dp-charts-slot');

  infoPane.append(wolActionHost, kvHost, sectionsHost, activityHost, chartsHost);
  configPane.append(
    wolHost,
    alertControlsHost,
    telegramHost,
    aliasHost,
    nameSourceHost,
    iconHost,
    locationHost,
    hypervisorHost,
    macLinkHost,
    deleteHost
  );
  panel.append(stickyTop, infoPane, configPane);

  const alertHandle =
    effSaveNodeState || effSaveRouterIntruderPolicy
      ? appendAlertModeSelector(
          alertControlsHost,
          node,
          effSaveNodeState,
          effSaveRouterIntruderPolicy,
          unsavedDescendantCount
        )
      : null;
  const telegramHandle =
    canConfigureTelegram && panelOptions?.onSaveTelegramNodeAlerts && node.type !== 'hub'
      ? createDetailTelegramEditor(telegramHost, {
          node,
          payload: telegramPayload,
          onSave: panelOptions.onSaveTelegramNodeAlerts,
          onLazyLoad: panelOptions.onTelegramLazyLoad,
          onOpenSettings: panelOptions.onOpenTelegramSettings
        })
      : null;
  const aliasCleanup = effSaveCustomName
    ? appendAliasEditor(aliasHost, node, effSaveCustomName, effSaveIgnoreLabelDrift)
    : null;
  const nameSourceCleanup = appendNameSourceSelector(
    nameSourceHost,
    node,
    effCbs.nameOrder ?? DEFAULT_NODE_NAME_ORDER,
    effCbs.onSaveNameSource,
    readOnly
  );
  const effSaveNodeLocation = readOnly ? undefined : panelOptions?.onSaveNodeLocation;
  const locationCleanup =
    effSaveNodeLocation && node.type !== 'wan'
      ? appendLocationEditor(locationHost, node, panelOptions?.locations ?? [], effSaveNodeLocation)
      : null;
  const hypervisorCleanup =
    effSaveHypervisor && node.type === 'host'
      ? appendHypervisorEditor(hypervisorHost, node, effSaveHypervisor)
      : null;
  const macLinkCleanup =
    (effLinkNodeMac || effUnlinkNodeMac) && node.id.startsWith('dev:')
      ? appendMacLinkEditor(
          macLinkHost,
          node,
          effLinkNodeMac,
          effUnlinkNodeMac,
          panelOptions?.onNotify
        )
      : null;
  const iconCleanup = effSaveIconKind
    ? appendIconKindSelector(iconHost, node, effSaveIconKind)
    : null;
  const wolCleanup =
    effSaveWolEnabled && isWolEligibleNode(node)
      ? appendWolSection(wolHost, node, effSaveWolEnabled)
      : null;
  const wolActionCleanup =
    effWakeNode && isWolEligibleNode(node)
      ? appendWolActionButton(wolActionHost, node, wolState, effWakeNode)
      : null;
  renderKvFields(kvHost, node, linkInfo, thresholdsConfig);
  appendDetailSections(sectionsHost, node, onOpenHistory, thresholdsConfig);
  const activityCleanup = mountDetailActivitySection(activityHost, node, panelOptions);
  const deleteCleanup = effDeleteNode
    ? appendDeleteSection(deleteHost, panel, node, effDeleteNode, onClose)
    : null;

  const session: DetailPanelSession = {
    nodeId: node.id,
    readOnly,
    canConfigureTelegram,
    username: telegramUsername,
    titleText: sigs.titleText,
    chipsSig: sigs.chipsSig,
    globalSig: sigs.globalSig,
    aliasSig: sigs.aliasSig,
    nameSourceSig: sigs.nameSourceSig,
    locationSig: sigs.locationSig,
    hypervisorSig: sigs.hypervisorSig,
    macLinkSig: sigs.macLinkSig,
    iconSig: sigs.iconSig,
    wolSig: sigs.wolSig,
    wolActionSig: sigs.wolSig,
    kvSig: sigs.kvSig,
    sectionsSig: sigs.sectionsSig,
    deleteSig: sigs.deleteSig,
    titleEl,
    chipsHost,
    alertControlsHost,
    telegramHost,
    aliasHost,
    nameSourceHost,
    locationHost,
    hypervisorHost,
    macLinkHost,
    iconHost,
    wolHost,
    wolActionHost,
    kvHost,
    sectionsHost,
    deleteHost,
    activityHost,
    chartsHost,
    alertHandle,
    telegramHandle,
    aliasCleanup,
    nameSourceCleanup,
    locationCleanup,
    hypervisorCleanup,
    macLinkCleanup,
    iconCleanup,
    wolCleanup,
    wolActionCleanup,
    tabCleanup,
    activityCleanup,
    deleteCleanup
  };
  panelSessions.set(panel, session);
  panelCleanups.set(panel, () => {
    session.alertHandle?.cleanup();
    session.telegramHandle?.cleanup();
    session.aliasCleanup?.();
    session.nameSourceCleanup?.();
    session.locationCleanup?.();
    session.hypervisorCleanup?.();
    session.macLinkCleanup?.();
    session.iconCleanup?.();
    session.wolCleanup?.();
    session.wolActionCleanup?.();
    session.tabCleanup?.();
    session.activityCleanup?.();
    session.deleteCleanup?.();
  });

  closeBtn.addEventListener(
    'click',
    () => {
      destroyDetailPanel(panel);
      onClose();
    },
    { once: true }
  );

  panel.scrollTop = 0;
  panel.style.display = 'block';
}

function mountDetailActivitySection(
  activityHost: HTMLElement,
  node: TopologyNode,
  panelOptions: DetailPanelOptions | undefined
): (() => void) | null {
  if (panelOptions?.activityBaseUrl === undefined || node.type === 'hub' || node.type === 'wan') {
    return null;
  }
  const activityHandle = mountActivityTimeline({
    nodeId: node.id,
    baseUrl: panelOptions.activityBaseUrl,
    ...(panelOptions.activityFetchFn ? { fetchFn: panelOptions.activityFetchFn } : {})
  });
  activityHost.appendChild(activityHandle.element);
  return () => activityHandle.destroy();
}

export function setDetailTelegramLoading(panel: HTMLElement, state: LoadingState): void {
  panelSessions.get(panel)?.telegramHandle?.setLoading(state);
}
