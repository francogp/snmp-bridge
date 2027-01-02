/**
 * Collapsible admin-only `Protocolos y credenciales` section rendered inside the
 * node detail panel `Configuración` tab, with `Template de dispositivo` promoted
 * outside the accordion into a dedicated `profileHost` slot (Option A1).
 * Reuses the exact accordion shell of `detailTelegramEditor.ts`
 * (`sb-tg-node-section` / `sb-tg-node-toggle` / `sb-tg-node-body` / `sb-btn-xs`).
 *
 * Visibility rule:
 * - Always shows protocols in the assigned device profile (`device_profile_protocols`)
 * - Always shows any binding that is already enabled or overridden (`enabled || source === 'node'`),
 *   even when no device profile is assigned (e.g. auto-discovered SNMP hosts like `NAS Franco`).
 * - Provides `+ Agregar protocolo extra` for hybrid devices.
 */
import type { DeviceProfileSummary } from '../shared/deviceProfiles.ts';
import {
  isNodeDeviceProtocol,
  NODE_DEVICE_PROTOCOLS,
  VAULT_PROTOCOL_LABELS_ES,
  type NodeDeviceProtocol,
  type NodeProtocolBinding
} from '../shared/vault.ts';
import { createFaIconSvg, FA_UI_ICONS } from './deviceIcons.ts';
import { assignNodeDeviceProfileApi, fetchDeviceProfilesApi } from './deviceProfilesApi.ts';
import { createIconSelectWidget } from './iconSelectWidget.ts';
import { hEl } from './svgDom.ts';
import type { ToastOptions } from './toast.ts';
import {
  deleteVaultProfileApi,
  fetchNodeProtocolBindingsApi,
  fetchVaultProfilesApi,
  setNodeProtocolEnabledApi
} from './vaultApi.ts';
import { createStepUpRunner, openVaultProfileModal } from './vaultProfileModal.ts';

export interface DetailVaultSectionOptions {
  readonly root: HTMLElement;
  readonly profileHost: HTMLElement;
  readonly nodeId: string;
  readonly nodeIp: string | null;
  readonly baseUrl: string;
  readonly fetchFn: typeof fetch;
  readonly onTopologyChanged?: () => void;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onSessionExpired?: () => void;
}

const SMALL_ICON = 13;

export function mountDetailVaultSection(
  host: HTMLElement,
  opts: DetailVaultSectionOptions
): () => void {
  const rowCleanups: Array<() => void> = [];
  let destroyed = false;
  let expanded = false;
  let loaded = false;
  let stepUpExpiresAt: number | null = null;
  let lastProfiles: readonly DeviceProfileSummary[] = [];
  let lastProfileId: string | null = null;
  let lastProfileProtocols: readonly NodeDeviceProtocol[] = [];
  let lastBindings: readonly NodeProtocolBinding[] = [];
  let extraOpen = false;

  const section = hEl('section', 'sb-tg-node-section');
  const toggleBtn = hEl('button', 'sb-tg-node-toggle');
  toggleBtn.type = 'button';
  const bodyId = `sb-vault-node-body-${opts.nodeId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.setAttribute('aria-controls', bodyId);

  const caretWrap = hEl('span', 'sb-tg-caret');
  caretWrap.appendChild(createFaIconSvg(FA_UI_ICONS.caretRight, { size: SMALL_ICON }));
  const iconWrap = hEl('span', 'sb-tg-icon');
  iconWrap.appendChild(createFaIconSvg(FA_UI_ICONS.gear, { size: SMALL_ICON }));
  const titleSpan = hEl('span', 'sb-tg-node-title', 'Protocolos y credenciales');
  const countBadge = hEl('span', 'sb-tg-count-badge', '—');
  toggleBtn.append(caretWrap, iconWrap, titleSpan, countBadge);

  const body = hEl('div', 'sb-tg-node-body');
  body.id = bodyId;
  body.hidden = true;
  body.appendChild(hEl('p', 'sb-settings-card-desc', 'Cargando…'));

  section.append(toggleBtn, body);
  host.appendChild(section);

  const updateCaret = (): void => {
    caretWrap.replaceChildren(
      createFaIconSvg(expanded ? FA_UI_ICONS.caretDown : FA_UI_ICONS.caretRight, {
        size: SMALL_ICON
      })
    );
  };

  const withStepUp = createStepUpRunner({
    root: opts.root,
    baseUrl: opts.baseUrl,
    fetchFn: opts.fetchFn,
    getExpiresAt: () => stepUpExpiresAt,
    setExpiresAt: (exp) => {
      stepUpExpiresAt = exp;
    },
    onSessionExpired: opts.onSessionExpired
  });

  const updateBadge = (bindings: readonly NodeProtocolBinding[]): void => {
    const activeCount = bindings.filter((b) => b.enabled).length;
    const overrideCount = bindings.filter((b) => b.source === 'node').length;
    if (overrideCount > 0) {
      countBadge.textContent = `${String(activeCount)} act. · ${String(overrideCount)} ov.`;
    } else if (activeCount > 0) {
      countBadge.textContent = activeCount === 1 ? '1 activo' : `${String(activeCount)} activos`;
    } else {
      countBadge.textContent = 'Sin asignar';
    }
  };

  const buildProfileSelector = (): HTMLElement => {
    const profileRow = hEl('div', 'sb-dp-profile-select-row');
    profileRow.appendChild(hEl('span', 'sb-dp-profile-select-label', 'Template de dispositivo'));
    const profilePicker = createIconSelectWidget({
      items: [
        { value: '', label: 'Sin perfil', iconKind: null },
        ...lastProfiles.map((p) => ({ value: p.id, label: p.name, iconKind: p.icon_kind }))
      ],
      initialValue: lastProfileId ?? '',
      ariaLabel: 'Template de dispositivo',
      searchName: 'node_device_profile_search',
      searchPlaceholder: 'Buscar template…',
      onSelect: (rawNext) => {
        const nextId = rawNext.trim() || null;
        profilePicker.setDisabled(true);
        void assignNodeDeviceProfileApi(
          opts.baseUrl,
          opts.nodeId,
          nextId,
          opts.nodeIp,
          opts.fetchFn
        )
          .then(async () => {
            opts.onTopologyChanged?.();
            await refresh();
          })
          .catch((err: unknown) => {
            profilePicker.setValue(lastProfileId ?? '');
            opts.onNotify?.({
              title: 'Template de dispositivo',
              message: err instanceof Error ? err.message : 'No se pudo asignar el perfil',
              tone: 'error'
            });
          })
          .finally(() => {
            profilePicker.setDisabled(false);
          });
      }
    });
    rowCleanups.push(() => profilePicker.destroy());
    profileRow.appendChild(profilePicker.el);
    return profileRow;
  };

  const buildProtocolBadge = (b: NodeProtocolBinding): HTMLElement => {
    const isOverride = b.source === 'node';
    const isEnvDefault = b.source === 'none' && b.enabled;
    const badgeClass = isOverride
      ? 'sb-vault-badge-node'
      : b.source === 'template'
        ? 'sb-vault-badge-template'
        : 'sb-vault-badge-muted';
    const text = isOverride
      ? 'Override'
      : b.source === 'template'
        ? 'Template'
        : isEnvDefault
          ? 'Default'
          : '—';
    return hEl('span', `sb-vault-badge ${badgeClass}`, text);
  };

  const applyBindingUpdate = async (
    protocol: NodeDeviceProtocol,
    enabled: boolean,
    errorFallback: string
  ): Promise<boolean> => {
    try {
      const updated = await setNodeProtocolEnabledApi(
        opts.baseUrl,
        opts.nodeId,
        { protocol, enabled, last_ip: opts.nodeIp },
        opts.fetchFn
      );
      if (!destroyed) {
        lastProfileId = updated.device_profile_id;
        lastProfileProtocols = updated.device_profile_protocols;
        lastBindings = updated.bindings;
      }
      return true;
    } catch (err) {
      opts.onNotify?.({
        title: 'Protocolos',
        message: err instanceof Error ? err.message : errorFallback,
        tone: 'error'
      });
      return false;
    }
  };

  const buildBindingRow = (b: NodeProtocolBinding): HTMLElement => {
    const row = hEl('div', 'sb-dp-vault-row');
    const left = hEl('label', 'sb-dp-vault-name');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.name = `vault_proto_${b.protocol}`;
    chk.checked = b.enabled;
    const onToggle: EventListener = () => {
      const nextEnabled = chk.checked;
      chk.checked = !nextEnabled;
      withStepUp(async () => {
        const ok = await applyBindingUpdate(
          b.protocol,
          nextEnabled,
          'Error al actualizar protocolo'
        );
        if (ok && !destroyed) renderSection();
      });
    };
    chk.addEventListener('change', onToggle);
    rowCleanups.push(() => chk.removeEventListener('change', onToggle));
    left.append(chk, hEl('span', 'sb-dp-vault-label', VAULT_PROTOCOL_LABELS_ES[b.protocol]));

    const isOverride = b.source === 'node';
    const actions = hEl('div', 'sb-dp-vault-actions');
    const editBtn = hEl('button', 'sb-btn sb-btn-xs', isOverride ? 'Editar' : 'Override');
    editBtn.type = 'button';
    const onEdit: EventListener = () => {
      withStepUp(async () => {
        let existing = null;
        if (isOverride && b.override_profile_id) {
          try {
            const listed = await fetchVaultProfilesApi(
              opts.baseUrl,
              { level: 'node', protocol: b.protocol },
              opts.fetchFn
            );
            existing = listed.profiles.find((p) => p.id === b.override_profile_id) ?? null;
          } catch (err) {
            opts.onNotify?.({
              title: 'Protocolos',
              message: err instanceof Error ? err.message : 'No se pudo cargar el override',
              tone: 'error'
            });
            return;
          }
        }
        if (destroyed) return;
        openVaultProfileModal({
          root: opts.root,
          baseUrl: opts.baseUrl,
          fetchFn: opts.fetchFn,
          bindingLevel: 'node',
          initialProtocol: b.protocol,
          existing,
          fixedNodeId: opts.nodeId,
          fixedLastIp: opts.nodeIp,
          onSaved: refresh,
          onNotify: opts.onNotify,
          onSessionExpired: opts.onSessionExpired
        });
      });
    };
    editBtn.addEventListener('click', onEdit);
    rowCleanups.push(() => editBtn.removeEventListener('click', onEdit));
    actions.appendChild(editBtn);

    if (isOverride && b.override_profile_id) {
      const overrideId = b.override_profile_id;
      const revertBtn = hEl('button', 'sb-btn sb-btn-xs sb-vault-btn-danger', 'Revertir');
      revertBtn.type = 'button';
      const onRevert: EventListener = () => {
        withStepUp(async () => {
          try {
            await deleteVaultProfileApi(opts.baseUrl, overrideId, opts.fetchFn);
            opts.onNotify?.({
              title: 'Protocolos',
              message: `${VAULT_PROTOCOL_LABELS_ES[b.protocol]} volvió al template global.`,
              tone: 'info'
            });
            await refresh();
          } catch (err) {
            opts.onNotify?.({
              title: 'Protocolos',
              message: err instanceof Error ? err.message : 'Error al revertir override',
              tone: 'error'
            });
          }
        });
      };
      revertBtn.addEventListener('click', onRevert);
      rowCleanups.push(() => revertBtn.removeEventListener('click', onRevert));
      actions.appendChild(revertBtn);
    }

    row.append(left, buildProtocolBadge(b), actions);
    return row;
  };

  const buildExtraProtocolControl = (unshown: readonly NodeDeviceProtocol[]): HTMLElement => {
    const extraWrap = hEl('div', 'sb-dp-extra-proto-wrap');
    if (!extraOpen) {
      const openExtraBtn = hEl('button', 'sb-btn sb-btn-xs', '+ Agregar protocolo extra');
      openExtraBtn.type = 'button';
      const onOpenExtra: EventListener = () => {
        extraOpen = true;
        renderSection();
      };
      openExtraBtn.addEventListener('click', onOpenExtra);
      rowCleanups.push(() => openExtraBtn.removeEventListener('click', onOpenExtra));
      extraWrap.appendChild(openExtraBtn);
      return extraWrap;
    }
    const extraSelect = document.createElement('select');
    extraSelect.name = 'node_extra_protocol';
    extraSelect.className = 'sb-input sb-dp-extra-select';
    for (const p of unshown) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = VAULT_PROTOCOL_LABELS_ES[p];
      extraSelect.appendChild(opt);
    }
    const addBtn = hEl('button', 'sb-btn sb-btn-xs sb-btn-primary', 'Agregar');
    addBtn.type = 'button';
    const cancelBtn = hEl('button', 'sb-btn sb-btn-xs', 'Cancelar');
    cancelBtn.type = 'button';
    const onAdd: EventListener = () => {
      if (!isNodeDeviceProtocol(extraSelect.value)) return;
      const proto = extraSelect.value;
      withStepUp(async () => {
        const ok = await applyBindingUpdate(proto, true, 'No se pudo agregar el protocolo');
        if (ok) {
          extraOpen = false;
          if (!destroyed) renderSection();
        }
      });
    };
    const onCancel: EventListener = () => {
      extraOpen = false;
      renderSection();
    };
    addBtn.addEventListener('click', onAdd);
    cancelBtn.addEventListener('click', onCancel);
    rowCleanups.push(() => addBtn.removeEventListener('click', onAdd));
    rowCleanups.push(() => cancelBtn.removeEventListener('click', onCancel));
    extraWrap.append(extraSelect, addBtn, cancelBtn);
    return extraWrap;
  };

  const renderSection = (): void => {
    for (const fn of rowCleanups.splice(0)) fn();
    updateBadge(lastBindings);
    opts.profileHost.replaceChildren(buildProfileSelector());
    body.replaceChildren();

    const profileProtoSet = new Set<NodeDeviceProtocol>(lastProfileProtocols);
    const visibleBindings = lastBindings.filter(
      (b) => profileProtoSet.has(b.protocol) || b.enabled || b.source === 'node'
    );
    const visibleSet = new Set<NodeDeviceProtocol>(visibleBindings.map((b) => b.protocol));

    if (visibleBindings.length === 0) {
      body.appendChild(
        hEl(
          'p',
          'sb-settings-card-desc sb-dp-vault-hint',
          'Elegí un template de dispositivo para habilitar sus protocolos.'
        )
      );
    } else {
      const list = hEl('div', 'sb-dp-vault-list');
      for (const b of visibleBindings) list.appendChild(buildBindingRow(b));
      body.appendChild(list);
    }

    const unshown = NODE_DEVICE_PROTOCOLS.filter((p) => !visibleSet.has(p));
    if (unshown.length > 0) body.appendChild(buildExtraProtocolControl(unshown));
  };

  const refresh = async (): Promise<void> => {
    try {
      const [resp, dpResp] = await Promise.all([
        fetchNodeProtocolBindingsApi(opts.baseUrl, opts.nodeId, opts.nodeIp, opts.fetchFn),
        fetchDeviceProfilesApi(opts.baseUrl, opts.fetchFn)
      ]);
      loaded = true;
      lastProfileId = resp.device_profile_id;
      lastProfileProtocols = resp.device_profile_protocols;
      lastBindings = resp.bindings;
      lastProfiles = dpResp.profiles;
      if (!destroyed) renderSection();
    } catch {
      if (!destroyed) {
        countBadge.textContent = 'Error';
        body.replaceChildren(
          hEl('p', 'sb-settings-env-note', 'No se pudieron cargar los protocolos del nodo.')
        );
      }
    }
  };

  const onToggleExpand: EventListener = () => {
    expanded = !expanded;
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    body.hidden = !expanded;
    updateCaret();
    if (expanded && !loaded) void refresh();
  };
  toggleBtn.addEventListener('click', onToggleExpand);

  void refresh();

  return () => {
    destroyed = true;
    toggleBtn.removeEventListener('click', onToggleExpand);
    for (const fn of rowCleanups.splice(0)) fn();
    opts.profileHost.replaceChildren();
    section.remove();
  };
}
