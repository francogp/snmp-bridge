/**
 * Collapsible per-node Telegram opt-in alerts editor mounted inside the detail panel.
 * Uses pure DOM builders (Trusted Types safe), unified per-alert mode `<select>` controls,
 * and protects dirty drafts from polling syncs.
 */
import {
  formatTelegramAlertModeLabel,
  getAllowedTelegramModes,
  getApplicableTelegramAlerts,
  isTelegramAlertSettingMode,
  resolveEffectiveAlertMode,
  resolveEffectiveNodeAlertModes,
  type TelegramAlertSettingMode,
  type TelegramNodeAlertKey
} from '../shared/alertRegistry.ts';
import type { TelegramMePayload, TelegramNodeAlertModeMap } from '../shared/telegram.ts';
import type { TopologyNode } from '../shared/types.ts';
import { createFaIconSvg, FA_ALERT_ICONS, FA_UI_ICONS } from './deviceIcons.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';

export interface DetailTelegramEditorOptions {
  readonly node: TopologyNode;
  readonly payload: TelegramMePayload | null;
  readonly onSave: (
    nodeId: string,
    alerts: TelegramNodeAlertModeMap
  ) => Promise<TelegramMePayload | null>;
  readonly onLazyLoad?: () => void;
  readonly onOpenSettings?: () => void;
}

export interface DetailTelegramHandle {
  readonly sync: (node: TopologyNode, payload: TelegramMePayload | null) => void;
  readonly isDirty: () => boolean;
  readonly cleanup: () => void;
}

const SMALL_ICON = 13;

export type TelegramInlineTone = 'info' | 'ok' | 'error';

export function setTelegramInlineMessage(
  el: HTMLElement,
  message: string,
  tone: TelegramInlineTone = 'info'
): void {
  el.textContent = message;
  const empty = message.length === 0;
  el.hidden = empty;
  if (empty) {
    delete el.dataset.tone;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    return;
  }
  el.dataset.tone = tone;
  el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  el.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
}

function mapsEqual(
  a: ReadonlyMap<TelegramNodeAlertKey, TelegramAlertSettingMode>,
  b: ReadonlyMap<TelegramNodeAlertKey, TelegramAlertSettingMode>
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function toModeMap(
  record: TelegramNodeAlertModeMap | undefined
): Map<TelegramNodeAlertKey, TelegramAlertSettingMode> {
  const out = new Map<TelegramNodeAlertKey, TelegramAlertSettingMode>();
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) out.set(k as TelegramNodeAlertKey, v);
  }
  return out;
}

function toModeRecord(
  map: ReadonlyMap<TelegramNodeAlertKey, TelegramAlertSettingMode>
): TelegramNodeAlertModeMap {
  const out: Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>> = {};
  for (const [k, v] of map) out[k] = v;
  return out;
}

export function createDetailTelegramEditor(
  host: HTMLElement,
  opts: DetailTelegramEditorOptions
): DetailTelegramHandle {
  host.textContent = '';
  let currentNode = opts.node;
  let currentPayload = opts.payload;
  let expanded = false;
  let saving = false;
  let baseline = new Map<TelegramNodeAlertKey, TelegramAlertSettingMode>();
  let draft = new Map<TelegramNodeAlertKey, TelegramAlertSettingMode>();
  let destroyed = false;

  if (currentNode.type === 'hub') {
    return {
      sync: () => {},
      isDirty: () => false,
      cleanup: () => {
        destroyed = true;
        host.textContent = '';
      }
    };
  }

  const section = hEl('section', 'sb-tg-node-section');
  const toggleBtn = hEl('button', 'sb-tg-node-toggle');
  toggleBtn.type = 'button';
  const bodyId = `sb-tg-node-body-${currentNode.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.setAttribute('aria-controls', bodyId);

  const caretWrap = hEl('span', 'sb-tg-caret');
  const iconWrap = hEl('span', 'sb-tg-icon');
  iconWrap.appendChild(createFaIconSvg(FA_UI_ICONS.paperPlane, { size: SMALL_ICON }));
  const titleSpan = hEl('span', 'sb-tg-node-title', 'Alertas en Telegram');
  const countBadge = hEl('span', 'sb-tg-count-badge', 'OFF');
  toggleBtn.append(caretWrap, iconWrap, titleSpan, countBadge);

  const body = hEl('div', 'sb-tg-node-body');
  body.id = bodyId;
  body.hidden = true;

  const statusEl = hEl('div', 'sb-tg-inline-msg');
  statusEl.setAttribute('role', 'status');
  statusEl.hidden = true;

  const noticeBox = hEl('div', 'sb-tg-notice');
  noticeBox.hidden = true;
  const noticeText = hEl('span', 'sb-tg-notice-text');
  const openCfgBtn = hEl('button', 'sb-btn sb-btn-xs', 'Configurar Telegram');
  openCfgBtn.type = 'button';
  openCfgBtn.hidden = true;
  const cleanups: Array<() => void> = [];
  const listCleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);
  if (opts.onOpenSettings) {
    bind(openCfgBtn, 'click', () => opts.onOpenSettings?.());
  }
  noticeBox.append(noticeText, openCfgBtn);

  const listEl = hEl('div', 'sb-tg-checklist');
  const actionsEl = hEl('div', 'sb-tg-actions');
  const saveBtn = hEl('button', 'sb-btn sb-btn-primary sb-btn-xs sb-tg-save', 'Guardar');
  saveBtn.type = 'button';
  const discardBtn = hEl('button', 'sb-btn sb-btn-xs sb-tg-discard', 'Descartar');
  discardBtn.type = 'button';
  actionsEl.append(discardBtn, saveBtn);

  body.append(noticeBox, listEl, statusEl, actionsEl);
  section.append(toggleBtn, body);
  host.appendChild(section);

  const isDirty = (): boolean => !mapsEqual(draft, baseline);

  const renderCaret = (): void => {
    caretWrap.textContent = '';
    caretWrap.appendChild(
      createFaIconSvg(expanded ? FA_UI_ICONS.caretDown : FA_UI_ICONS.caretRight, {
        size: SMALL_ICON
      })
    );
  };

  const renderHeaderBadge = (): void => {
    const activeCount = resolveEffectiveNodeAlertModes(currentNode, toModeRecord(baseline)).size;
    if (activeCount === 0) {
      countBadge.textContent = 'OFF';
      countBadge.classList.remove('sb-tg-count-on');
    } else {
      countBadge.textContent = `${String(activeCount)} activa${activeCount === 1 ? '' : 's'}`;
      countBadge.classList.add('sb-tg-count-on');
    }
  };

  const updateActionButtons = (): void => {
    const dirty = isDirty();
    saveBtn.disabled = saving || !dirty || currentPayload === null;
    discardBtn.disabled = saving || !dirty;
    actionsEl.hidden = currentPayload === null;
  };

  const renderChecklist = (): void => {
    for (const fn of listCleanups.splice(0)) fn();
    listEl.textContent = '';
    if (!currentPayload) {
      noticeBox.hidden = false;
      noticeText.textContent = 'Cargando configuración de Telegram…';
      openCfgBtn.hidden = true;
      updateActionButtons();
      return;
    }

    const ignored = currentNode.alert_mode === 'ignored';
    const destConfigured =
      currentPayload.settings.enabled && Boolean(currentPayload.settings.chat_id);

    if (ignored) {
      noticeBox.hidden = false;
      noticeText.textContent =
        'Este equipo tiene "Ignorar alarmas" activo. No se enviarán alertas hasta reactivarlo.';
      openCfgBtn.hidden = true;
    } else if (!currentPayload.can_edit_chat_id && !currentPayload.settings.chat_id) {
      noticeBox.hidden = false;
      noticeText.textContent =
        'Pedile tu Chat ID a @userinfobot y pasáselo al administrador para habilitar tus alertas.';
      openCfgBtn.hidden = true;
    } else if (!destConfigured) {
      noticeBox.hidden = false;
      noticeText.textContent =
        'Activá tu cuenta y chat_id en Opciones → Telegram para recibir avisos.';
      openCfgBtn.hidden = !opts.onOpenSettings;
    } else {
      noticeBox.hidden = true;
      openCfgBtn.hidden = true;
    }

    const applicable = getApplicableTelegramAlerts(currentNode, [...baseline.keys()]);
    const safePrefix = currentNode.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    for (const desc of applicable) {
      const row = hEl('div', 'sb-tg-mode-row');
      const selectId = `sb-tg-node-${safePrefix}-${desc.key}`;
      const label = hEl('label', 'sb-tg-mode-label');
      label.htmlFor = selectId;
      const ico = hEl('span', 'sb-tg-check-ico');
      ico.appendChild(createFaIconSvg(FA_ALERT_ICONS[desc.icon], { size: SMALL_ICON }));
      label.append(ico, hEl('span', 'sb-tg-check-lbl', desc.label));

      const sel = hEl('select', 'sb-select sb-tg-mode-select');
      sel.id = selectId;
      sel.name = `tg_node_${desc.key}`;
      sel.setAttribute('aria-label', desc.label);
      for (const mode of getAllowedTelegramModes(desc.key)) {
        const opt = hEl('option', '', formatTelegramAlertModeLabel(desc.key, mode));
        opt.value = mode;
        sel.appendChild(opt);
      }
      sel.value = resolveEffectiveAlertMode(draft.get(desc.key), desc);
      sel.disabled = saving;
      bind(
        sel,
        'change',
        () => {
          const val = sel.value;
          if (!isTelegramAlertSettingMode(val)) return;
          if (val === 'off') {
            if (desc.defaultMode === 'alert') draft.set(desc.key, 'off');
            else draft.delete(desc.key);
          } else {
            draft.set(desc.key, val);
          }
          setTelegramInlineMessage(statusEl, '');
          updateActionButtons();
        },
        listCleanups
      );

      row.append(label, sel);
      listEl.appendChild(row);
    }
    updateActionButtons();
  };

  const syncFromPayload = (node: TopologyNode, payload: TelegramMePayload | null): void => {
    currentNode = node;
    currentPayload = payload;
    baseline = toModeMap(payload?.subscriptions[node.id]);
    draft = new Map(baseline);
    renderHeaderBadge();
    if (expanded) renderChecklist();
    else updateActionButtons();
  };

  bind(toggleBtn, 'click', () => {
    expanded = !expanded;
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    body.hidden = !expanded;
    renderCaret();
    if (expanded) {
      if (!currentPayload) opts.onLazyLoad?.();
      renderChecklist();
    }
  });

  bind(discardBtn, 'click', () => {
    if (saving) return;
    draft = new Map(baseline);
    setTelegramInlineMessage(statusEl, '');
    renderChecklist();
  });

  bind(saveBtn, 'click', () => {
    if (saving || !isDirty() || !currentPayload) return;
    saving = true;
    setTelegramInlineMessage(statusEl, 'Guardando…', 'info');
    updateActionButtons();
    void opts
      .onSave(currentNode.id, toModeRecord(draft))
      .then((nextPayload) => {
        if (destroyed) return;
        saving = false;
        if (nextPayload) {
          syncFromPayload(currentNode, nextPayload);
          setTelegramInlineMessage(statusEl, 'Alertas guardadas.', 'ok');
        } else {
          setTelegramInlineMessage(statusEl, 'No se pudieron guardar las alertas.', 'error');
          updateActionButtons();
        }
      })
      .catch((err: unknown) => {
        if (destroyed) return;
        saving = false;
        setTelegramInlineMessage(
          statusEl,
          err instanceof Error ? err.message : 'Error al guardar alertas de Telegram.',
          'error'
        );
        updateActionButtons();
      });
  });

  renderCaret();
  syncFromPayload(currentNode, currentPayload);

  return {
    sync: (node, payload) => {
      if (destroyed) return;
      if (node.id === currentNode.id && (isDirty() || saving)) {
        currentNode = node;
        return;
      }
      syncFromPayload(node, payload);
    },
    isDirty,
    cleanup: () => {
      destroyed = true;
      for (const fn of listCleanups.splice(0)) fn();
      for (const fn of cleanups.splice(0)) fn();
      host.textContent = '';
    }
  };
}
