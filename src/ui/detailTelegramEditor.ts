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
import {
  applyBodyInert,
  createLoadingRegion,
  createSkeletonBlock,
  type LoadingState,
  syncLoadingShell
} from './loadingState.ts';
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
  readonly setLoading: (state: LoadingState) => void;
  readonly isDirty: () => boolean;
  readonly cleanup: () => void;
}

const SMALL_ICON = 13;
const SKELETON_ROWS = 3;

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
      setLoading: () => {},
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

  const loadingRegion = createLoadingRegion({ label: 'Cargando alertas de Telegram…' });
  const skeletonWrap = hEl('div', 'sb-skeleton-wrap');
  skeletonWrap.setAttribute('aria-hidden', 'true');
  skeletonWrap.hidden = true;
  for (let i = 0; i < SKELETON_ROWS; i += 1) {
    const row = hEl('div', 'sb-tg-mode-row');
    row.append(createSkeletonBlock('sb-skeleton-label'), createSkeletonBlock('sb-skeleton-input'));
    skeletonWrap.appendChild(row);
  }

  const noticeBox = hEl('div', 'sb-tg-notice');
  noticeBox.hidden = true;
  const noticeText = hEl('span', 'sb-tg-notice-text');
  const openCfgBtn = hEl('button', 'sb-btn sb-btn-xs', 'Configurar Telegram');
  openCfgBtn.type = 'button';
  openCfgBtn.hidden = true;
  const cleanups: Array<() => void> = [];
  const listCleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);
  let lastChecklistSig: string | null = null;
  let pendingChecklistRender = false;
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

  body.append(loadingRegion.syncSlot, noticeBox, skeletonWrap, listEl, actionsEl);
  section.append(loadingRegion.announcer, toggleBtn, body);
  host.appendChild(section);

  let loadingState: LoadingState = 'idle';
  const applyLoading = (next: LoadingState): void => {
    loadingState = next;
    const isInitial = syncLoadingShell(loadingRegion, section, next, currentPayload !== null);
    skeletonWrap.hidden = !isInitial;
    listEl.hidden = isInitial;
    actionsEl.hidden = isInitial;
    body.classList.toggle('sb-loading-dim', next === 'refreshing');
    applyBodyInert(listEl, isInitial, toggleBtn);
    if (next === 'refreshing') {
      saveBtn.disabled = true;
      discardBtn.disabled = true;
    } else if (next === 'idle') {
      updateActionButtons();
    }
  };

  const isDirty = (): boolean => !mapsEqual(draft, baseline);

  const computeChecklistSig = (): string => {
    if (currentPayload === null) return 'null';
    const applicable = getApplicableTelegramAlerts(currentNode, [...baseline.keys()]);
    const entries = applicable.map((desc) => [
      desc.key,
      resolveEffectiveAlertMode(draft.get(desc.key), desc)
    ]);
    return JSON.stringify([
      currentNode.id,
      currentNode.alert_mode ?? 'normal',
      currentPayload.settings.enabled,
      currentPayload.settings.chat_id ?? '',
      currentPayload.can_edit_chat_id,
      Boolean(opts.onOpenSettings),
      saving,
      entries
    ]);
  };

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
      lastChecklistSig = computeChecklistSig();
      pendingChecklistRender = false;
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
          lastChecklistSig = computeChecklistSig();
          updateActionButtons();
        },
        listCleanups
      );

      row.append(label, sel);
      listEl.appendChild(row);
    }
    lastChecklistSig = computeChecklistSig();
    pendingChecklistRender = false;
    updateActionButtons();
  };

  const syncFromPayload = (node: TopologyNode, payload: TelegramMePayload | null): void => {
    currentNode = node;
    currentPayload = payload;
    baseline = toModeMap(payload?.subscriptions[node.id]);
    draft = new Map(baseline);
    if (payload && loadingState !== 'idle') {
      applyLoading('idle');
    }
    renderHeaderBadge();
    if (!expanded) {
      lastChecklistSig = null;
      pendingChecklistRender = false;
      updateActionButtons();
      return;
    }
    const nextSig = computeChecklistSig();
    if (nextSig === lastChecklistSig) {
      updateActionButtons();
      return;
    }
    const active = globalThis.document.activeElement;
    if (active !== null && listEl.contains(active)) {
      pendingChecklistRender = true;
      updateActionButtons();
      return;
    }
    renderChecklist();
  };

  bind(listEl, 'focusout', (ev: Event) => {
    const related = (ev as FocusEvent).relatedTarget;
    if (related instanceof globalThis.Node && listEl.contains(related)) return;
    if (!pendingChecklistRender || destroyed || !expanded || isDirty() || saving) return;
    renderChecklist();
  });

  bind(toggleBtn, 'click', () => {
    expanded = !expanded;
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    body.hidden = !expanded;
    renderCaret();
    if (expanded) {
      if (!currentPayload) {
        applyLoading('initial');
        opts.onLazyLoad?.();
      } else {
        renderChecklist();
      }
    }
  });

  bind(discardBtn, 'click', () => {
    if (saving) return;
    draft = new Map(baseline);
    renderChecklist();
  });

  bind(saveBtn, 'click', () => {
    if (saving || !isDirty() || !currentPayload) return;
    saving = true;
    applyLoading('refreshing');
    updateActionButtons();
    void opts
      .onSave(currentNode.id, toModeRecord(draft))
      .then((nextPayload) => {
        if (destroyed) return;
        saving = false;
        applyLoading('idle');
        if (nextPayload) {
          syncFromPayload(currentNode, nextPayload);
        } else {
          updateActionButtons();
        }
      })
      .catch(() => {
        if (destroyed) return;
        saving = false;
        applyLoading('idle');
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
    setLoading: (state) => {
      if (destroyed) return;
      applyLoading(state);
    },
    isDirty,
    cleanup: () => {
      destroyed = true;
      loadingRegion.destroy();
      for (const fn of listCleanups.splice(0)) fn();
      for (const fn of cleanups.splice(0)) fn();
      host.textContent = '';
    }
  };
}
