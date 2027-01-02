/**
 * Write-only admin UI tab (`Opciones → Credenciales`) for the protocol-based
 * encrypted credential vault: template, device-profile, node-override, and
 * assigned-node CRUD tables built on `createDataTable()` (mandatory search,
 * filters, and column sorting), standalone `Sensores pasivos` section, and
 * audit log (zero `innerHTML`).
 */
import { DEVICE_KIND_LABELS_ES, DEVICE_KINDS } from '../shared/deviceKinds.ts';
import type { DeviceProfileSummary } from '../shared/deviceProfiles.ts';
import type { TopologyNode } from '../shared/types.ts';
import {
  NODE_DEVICE_PROTOCOLS,
  VAULT_PROTOCOL_LABELS_ES,
  VAULT_PROTOCOLS,
  type CredentialAuditEntry,
  type VaultProfilesResponse,
  type VaultProfileSummary,
  type VaultProtocol
} from '../shared/vault.ts';
import { createDataTable, type DataTableHandle } from './dataTable.ts';
import { createFaIconSvg, FA_DEVICE_ICONS, FA_UI_ICONS } from './deviceIcons.ts';
import { openDeviceProfileDeleteModal, openDeviceProfileModal } from './deviceProfileModal.ts';
import {
  createDeviceProfileApi,
  deleteDeviceProfileApi,
  fetchDeviceProfilesApi,
  updateDeviceProfileApi
} from './deviceProfilesApi.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';
import { createSortableHeaders, type TableSortDir } from './tableSort.ts';
import type { ToastOptions, ToastTone } from './toast.ts';
import {
  createSensorTokenApi,
  deleteVaultProfileApi,
  fetchVaultAuditApi,
  fetchVaultProfilesApi,
  revokeSensorTokenApi,
  saveSensorDhcpAllowlistApi,
  testVaultProfileApi
} from './vaultApi.ts';
import {
  createStepUpRunner,
  openTokenOnceModal,
  openVaultProfileModal
} from './vaultProfileModal.ts';

export interface CredentialsSettingsTabOptions {
  readonly baseUrl: string;
  readonly fetchFn?: typeof fetch;
  readonly getNodes?: () => readonly TopologyNode[];
  readonly onTopologyChanged?: () => void;
  readonly onNotify?: (opts: ToastOptions) => void;
  readonly onSessionExpired?: () => void;
}

export interface CredentialsSettingsTabHandle {
  readonly el: HTMLElement;
  readonly load: () => Promise<void>;
  readonly destroy: () => void;
}

const MS_PER_SECOND = 1000;
const PROFILE_ICON_SIZE = 14;
const PASSIVE_SORT_ICON_SIZE = 12;

/** Protocols whose authentication is optional (Basic Auth is not required for healthy status). */
const OPTIONAL_AUTH_PROTOCOLS = new Set<VaultProtocol>(['windows_exporter', 'node_exporter']);

type TemplateStatusKey = 'active' | 'paused' | 'unconfigured';
type TemplateSortKey = 'protocol' | 'params' | 'status' | 'updated';
type DeviceProfileSortKey = 'name' | 'icon' | 'protocols' | 'nodes';
type PassiveSortKey = 'name' | 'icon' | 'nodes';
type NodeVaultSortKey = 'node' | 'ip' | 'protocol' | 'status' | 'updated';

interface TemplateTableRow {
  readonly protocol: VaultProtocol;
  readonly label: string;
  readonly existing: VaultProfileSummary | null;
  readonly paramsText: string;
  readonly statusKey: TemplateStatusKey;
  readonly statusLabel: string;
  readonly isHealthyActive: boolean;
  readonly updatedAt: number;
}

interface NodeVaultTableRow {
  readonly profile: VaultProfileSummary;
  readonly nodeName: string;
  readonly ip: string;
  readonly protocolLabel: string;
  readonly statusKey: 'active' | 'paused';
  readonly statusLabel: string;
  readonly isOverride: boolean;
}

function formatTs(sec: number | null | undefined): string {
  if (!sec) return '—';
  const instant = Temporal.Instant.fromEpochMilliseconds(sec * MS_PER_SECOND);
  return instant.toLocaleString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function summarizeNonSecret(profile: VaultProfileSummary): string {
  const m = profile.meta_non_secret;
  const parts: string[] = [];
  if (profile.binding_level === 'node') {
    if (typeof m.host === 'string' && m.host) parts.push(m.host);
    if (Array.isArray(m.urls) && m.urls.length > 0) parts.push(m.urls.join(', '));
    if (Array.isArray(m.hosts) && m.hosts.length > 0) parts.push(m.hosts.join(', '));
  }
  if (typeof m.scheme === 'string' && m.scheme) {
    parts.push(m.scheme.toUpperCase());
  }
  if (typeof m.auth_proto === 'string' && typeof m.priv_proto === 'string') {
    parts.push(`${m.auth_proto}/${m.priv_proto}`);
  }
  if (typeof m.port === 'number') parts.push(`Puerto ${String(m.port)}`);
  if (OPTIONAL_AUTH_PROTOCOLS.has(profile.protocol)) {
    parts.push(profile.has_secret ? 'Basic Auth' : 'Sin auth');
  }
  if (typeof m.verify_tls === 'boolean') {
    parts.push(m.verify_tls ? 'TLS estricto' : 'TLS sin verificar');
  }
  if (typeof m.tls_insecure === 'boolean' && m.tls_insecure) parts.push('TLS autofirmado');
  if (typeof m.timeout_sec === 'number') parts.push(`Timeout ${String(m.timeout_sec)}s`);
  if (typeof m.hold_down_sec === 'number') parts.push(`Hold ${String(m.hold_down_sec)}s`);
  if (typeof m.cooldown_sec === 'number') parts.push(`Cooldown ${String(m.cooldown_sec)}s`);
  return parts.length > 0 ? parts.join(' · ') : 'Genérico';
}

function stripScheme(raw: string | null | undefined): string {
  if (!raw) return '';
  if (!raw.includes('://')) return raw.trim();
  try {
    return new URL(raw).hostname;
  } catch {
    return raw.trim();
  }
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, 'es', { sensitivity: 'base' });
}

function statusRank(key: TemplateStatusKey): number {
  if (key === 'active') return 0;
  if (key === 'paused') return 1;
  return 2;
}

export function createCredentialsSettingsTab(
  opts: CredentialsSettingsTabOptions
): CredentialsSettingsTabHandle {
  const fetchFn = opts.fetchFn ?? fetch;
  const root = hEl('div', 'sb-settings-general-body');

  const statusCard = hEl('section', 'sb-settings-card sb-vault-card');
  const templatesCard = hEl('section', 'sb-settings-card sb-vault-card');
  const deviceProfilesCard = hEl('section', 'sb-settings-card sb-vault-card');
  const overridesCard = hEl('section', 'sb-settings-card sb-vault-card');
  const assignedNodesCard = hEl('section', 'sb-settings-card sb-vault-card');
  const sensorsCard = hEl('section', 'sb-settings-card sb-vault-card');
  const auditCard = hEl('section', 'sb-settings-card sb-vault-card');

  templatesCard.hidden = true;
  deviceProfilesCard.hidden = true;
  overridesCard.hidden = true;
  assignedNodesCard.hidden = true;
  sensorsCard.hidden = true;
  auditCard.hidden = true;

  statusCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Estado del vault cifrado'));
  statusCard.appendChild(hEl('p', 'sb-settings-card-desc', 'Cargando…'));
  root.append(
    statusCard,
    templatesCard,
    deviceProfilesCard,
    overridesCard,
    assignedNodesCard,
    sensorsCard,
    auditCard
  );

  let stepUpExpiresAt: number | null = null;
  let lastData: VaultProfilesResponse | null = null;
  let lastDeviceProfiles: readonly DeviceProfileSummary[] = [];
  let lastAudit: readonly CredentialAuditEntry[] = [];

  const staticCleanups: Array<() => void> = [];
  const tplRowCleanups: Array<() => void> = [];
  const dpRowCleanups: Array<() => void> = [];
  const passiveRowCleanups: Array<() => void> = [];
  const ovRowCleanups: Array<() => void> = [];
  const assignedRowCleanups: Array<() => void> = [];
  const auxCleanups: Array<() => void> = [];

  const clearBucket = (bucket: Array<() => void>): void => {
    for (const fn of bucket.splice(0)) fn();
  };

  const listen = (
    el: EventTarget,
    event: string,
    handler: EventListener,
    bucket: Array<() => void>
  ): void => {
    el.addEventListener(event, handler);
    bucket.push(() => el.removeEventListener(event, handler));
  };

  const notify = (tone: ToastTone, message: string): void => {
    opts.onNotify?.({ title: 'Credenciales', message, tone });
  };

  const isStepUpActive = (): boolean => {
    if (!stepUpExpiresAt) return false;
    return stepUpExpiresAt > Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
  };

  const withStepUp = createStepUpRunner({
    root,
    baseUrl: opts.baseUrl,
    fetchFn,
    getExpiresAt: () => stepUpExpiresAt,
    setExpiresAt: (exp) => {
      stepUpExpiresAt = exp;
      renderStatus();
    },
    onSessionExpired: opts.onSessionExpired
  });

  function appendProfileActions(
    cell: HTMLElement,
    profile: VaultProfileSummary,
    bucket: Array<() => void>
  ): void {
    const wrap = hEl('div', 'sb-vault-row-actions');
    const editBtn = hEl('button', 'sb-btn sb-btn-ghost', 'Editar');
    editBtn.type = 'button';
    listen(
      editBtn,
      'click',
      () => {
        withStepUp(() => {
          openVaultProfileModal({
            root,
            baseUrl: opts.baseUrl,
            fetchFn,
            bindingLevel: profile.binding_level,
            initialProtocol: profile.protocol,
            existing: profile,
            onSaved: load,
            onNotify: opts.onNotify,
            onSessionExpired: opts.onSessionExpired
          });
        });
      },
      bucket
    );

    const canTest = profile.binding_level === 'node' || profile.protocol === 'telegram';
    const testBtn = hEl('button', 'sb-btn sb-btn-ghost', 'Probar');
    testBtn.type = 'button';
    if (canTest) {
      listen(
        testBtn,
        'click',
        () => {
          withStepUp(async () => {
            try {
              const res = await testVaultProfileApi(
                opts.baseUrl,
                {
                  protocol: profile.protocol,
                  profile_id: profile.id,
                  ...(profile.last_ip ? { test_host: profile.last_ip } : {})
                },
                fetchFn
              );
              notify(res.ok ? 'ok' : 'error', `${res.message} (${String(res.latency_ms)} ms)`);
            } catch (err) {
              notify('error', err instanceof Error ? err.message : 'Error en prueba');
            }
          });
        },
        bucket
      );
    }

    const delBtn = hEl('button', 'sb-btn sb-vault-btn-danger', 'Eliminar');
    delBtn.type = 'button';
    listen(
      delBtn,
      'click',
      () => {
        withStepUp(async () => {
          try {
            await deleteVaultProfileApi(opts.baseUrl, profile.id, fetchFn);
            notify('info', 'Perfil eliminado.');
            await load();
          } catch (err) {
            notify('error', err instanceof Error ? err.message : 'Error al eliminar');
          }
        });
      },
      bucket
    );

    if (canTest) wrap.append(editBtn, testBtn, delBtn);
    else wrap.append(editBtn, delBtn);
    cell.appendChild(wrap);
  }

  function appendDeviceProfileActions(
    cell: HTMLElement,
    dp: DeviceProfileSummary,
    bucket: Array<() => void>
  ): void {
    const actWrap = hEl('div', 'sb-vault-actions');
    const editBtn = hEl('button', 'sb-btn', 'Editar');
    editBtn.type = 'button';
    listen(
      editBtn,
      'click',
      () => {
        openDeviceProfileModal({
          root,
          existing: dp,
          onSubmit: async (input) => {
            await updateDeviceProfileApi(opts.baseUrl, dp.id, input, fetchFn);
            notify('info', 'Template de dispositivo actualizado.');
            opts.onTopologyChanged?.();
            await load();
          }
        });
      },
      bucket
    );
    const delBtn = hEl('button', 'sb-btn sb-vault-btn-danger', 'Eliminar');
    delBtn.type = 'button';
    listen(
      delBtn,
      'click',
      () => {
        openDeviceProfileDeleteModal({
          root,
          profile: dp,
          onConfirm: async () => {
            const res = await deleteDeviceProfileApi(opts.baseUrl, dp.id, fetchFn);
            notify(
              'info',
              res.unassigned_nodes > 0
                ? `Perfil eliminado. ${String(res.unassigned_nodes)} nodo(s) quedaron sin perfil.`
                : 'Perfil eliminado.'
            );
            opts.onTopologyChanged?.();
            await load();
          }
        });
      },
      bucket
    );
    actWrap.append(editBtn, delBtn);
    cell.appendChild(actWrap);
  }

  function createIconCell(dp: DeviceProfileSummary): HTMLTableCellElement {
    const iconTd = hEl('td');
    const iconCell = hEl('span', 'sb-dp-icon-cell');
    iconCell.append(
      dp.icon_kind
        ? createFaIconSvg(FA_DEVICE_ICONS[dp.icon_kind], {
            size: PROFILE_ICON_SIZE,
            ariaHidden: true
          })
        : createFaIconSvg(FA_UI_ICONS.gear, { size: PROFILE_ICON_SIZE, ariaHidden: true }),
      globalThis.document.createTextNode(
        dp.icon_kind ? DEVICE_KIND_LABELS_ES[dp.icon_kind] : 'Automático'
      )
    );
    iconTd.appendChild(iconCell);
    return iconTd;
  }

  // ---- Card 1: Global protocol templates ----
  templatesCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Templates default por protocolo'));
  templatesCard.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Cada protocolo tiene un único template global que heredan todos los dispositivos sin override.'
    )
  );
  const templatesTable: DataTableHandle<TemplateTableRow> = createDataTable<
    TemplateTableRow,
    TemplateSortKey
  >({
    ariaLabel: 'Templates default por protocolo',
    searchPlaceholder: 'Buscar protocolo, parámetro o estado…',
    searchAriaLabel: 'Buscar templates por protocolo',
    emptyText: 'Sin protocolos configurados.',
    noMatchText: 'Ningún protocolo coincide con el filtro.',
    columns: [
      { key: 'protocol', label: 'Protocolo' },
      { key: 'params', label: 'Parámetros' },
      { key: 'status', label: 'Estado' },
      { key: 'updated', label: 'Actualizado', defaultDir: 'desc' }
    ],
    trailingColumns: ['Acciones'],
    initialSortKey: 'protocol',
    initialSortDir: 'asc',
    compare: (a, b, key) => {
      if (key === 'params') return compareText(a.paramsText, b.paramsText);
      if (key === 'status') return statusRank(a.statusKey) - statusRank(b.statusKey);
      if (key === 'updated') return a.updatedAt - b.updatedAt;
      return compareText(a.label, b.label);
    },
    getSearchText: (row) => `${row.protocol} ${row.label} ${row.paramsText} ${row.statusLabel}`,
    filters: [
      {
        id: 'status',
        ariaLabel: 'Filtrar templates por estado',
        options: [
          { value: '', label: 'Todos los estados' },
          { value: 'active', label: 'Activo' },
          { value: 'paused', label: 'Pausado' },
          { value: 'unconfigured', label: 'Sin configurar' }
        ],
        matches: (row, value) => row.statusKey === value
      }
    ],
    onBeforeRender: () => clearBucket(tplRowCleanups),
    renderRow: (row) => {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', row.label));
      tr.appendChild(hEl('td', '', row.paramsText));
      const stTd = hEl('td');
      stTd.appendChild(
        hEl(
          'span',
          `sb-vault-badge ${row.isHealthyActive ? 'sb-vault-badge-ok' : 'sb-vault-badge-muted'}`,
          row.statusLabel
        )
      );
      tr.appendChild(stTd);
      tr.appendChild(hEl('td', '', row.existing ? formatTs(row.existing.updated_at) : '—'));
      const actTd = hEl('td');
      if (row.existing) {
        appendProfileActions(actTd, row.existing, tplRowCleanups);
      } else {
        const cfgBtn = hEl('button', 'sb-btn sb-btn-ghost', 'Configurar');
        cfgBtn.type = 'button';
        listen(
          cfgBtn,
          'click',
          () => {
            withStepUp(() => {
              openVaultProfileModal({
                root,
                baseUrl: opts.baseUrl,
                fetchFn,
                bindingLevel: 'template',
                initialProtocol: row.protocol,
                onSaved: load,
                onNotify: opts.onNotify,
                onSessionExpired: opts.onSessionExpired
              });
            });
          },
          tplRowCleanups
        );
        actTd.appendChild(cfgBtn);
      }
      tr.appendChild(actTd);
      return tr;
    }
  });
  templatesCard.appendChild(templatesTable.el);

  // ---- Card 2: Device profile templates (+ collapsible passive table) ----
  deviceProfilesCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Templates de dispositivo'));
  deviceProfilesCard.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Agrupan qué protocolos corresponden a cada tipo de equipo y su ícono. Todos son editables y borrables sin candados.'
    )
  );
  const newProfileBtn = hEl('button', 'sb-btn sb-btn-primary', '+ Nuevo perfil');
  newProfileBtn.type = 'button';
  listen(
    newProfileBtn,
    'click',
    () => {
      openDeviceProfileModal({
        root,
        existing: null,
        onSubmit: async (input) => {
          await createDeviceProfileApi(opts.baseUrl, input, fetchFn);
          notify('info', 'Template de dispositivo creado.');
          opts.onTopologyChanged?.();
          await load();
        }
      });
    },
    staticCleanups
  );

  const passiveDetails = globalThis.document.createElement('details');
  passiveDetails.className = 'sb-dp-passive-details';
  const passiveSummary = globalThis.document.createElement('summary');
  passiveSummary.className = 'sb-dp-passive-summary';
  const passiveWrap = hEl('div', 'sb-vault-table-wrap sb-dt-table-wrap');
  const passiveTable = hEl('table', 'sb-vault-table sb-dt-table');
  passiveTable.setAttribute('aria-label', 'Tipos de dispositivo sin monitoreo');
  const passiveHead = hEl('thead');
  const passiveHeadRow = hEl('tr');
  const passiveBody = hEl('tbody');
  passiveTable.append(passiveHead, passiveBody);
  passiveWrap.appendChild(passiveTable);
  passiveDetails.append(passiveSummary, passiveWrap);

  let passiveSortKey: PassiveSortKey = 'name';
  let passiveSortDir: TableSortDir = 'asc';
  const passiveBind = createDomEventBinder(staticCleanups);
  createSortableHeaders<PassiveSortKey>({
    headRow: passiveHeadRow,
    columns: [
      { key: 'name', label: 'Nombre' },
      { key: 'icon', label: 'Ícono' },
      { key: 'nodes', label: 'Nodos' }
    ],
    bind: passiveBind,
    buttonClass: 'sb-dt-sort-btn',
    iconClass: 'sb-dt-sort-ico',
    iconSize: PASSIVE_SORT_ICON_SIZE,
    initialKey: passiveSortKey,
    initialDir: passiveSortDir,
    defaultDirFor: (key) => (key === 'nodes' ? 'desc' : 'asc'),
    onChange: (nextKey, nextDir) => {
      passiveSortKey = nextKey;
      passiveSortDir = nextDir;
      renderPassiveTable();
    }
  });
  passiveHeadRow.appendChild(hEl('th', '', 'Acciones'));
  passiveHead.appendChild(passiveHeadRow);

  let activeQueryRef = '';
  let activeIconRef = '';
  let activeProtoRef = '';

  function renderPassiveTable(): void {
    clearBucket(passiveRowCleanups);
    const passiveAll = lastDeviceProfiles.filter((dp) => dp.protocols.length === 0);
    if (passiveAll.length === 0) {
      passiveDetails.hidden = true;
      return;
    }
    passiveDetails.hidden = false;
    const q = activeQueryRef.trim().toLowerCase();
    const filtered = passiveAll.filter((dp) => {
      if (activeProtoRef) return false;
      if (activeIconRef && (dp.icon_kind ?? '') !== activeIconRef) return false;
      if (!q) return true;
      const iconLabel = dp.icon_kind ? DEVICE_KIND_LABELS_ES[dp.icon_kind] : 'Automático';
      return `${dp.name} ${iconLabel}`.toLowerCase().includes(q);
    });
    const sorted = [...filtered].sort((a, b) => {
      let cmp: number;
      if (passiveSortKey === 'nodes') {
        cmp = a.node_count - b.node_count;
      } else if (passiveSortKey === 'icon') {
        const ia = a.icon_kind ? DEVICE_KIND_LABELS_ES[a.icon_kind] : 'Automático';
        const ib = b.icon_kind ? DEVICE_KIND_LABELS_ES[b.icon_kind] : 'Automático';
        cmp = compareText(ia, ib);
      } else {
        cmp = compareText(a.name, b.name);
      }
      return passiveSortDir === 'asc' ? cmp : -cmp;
    });

    const isFiltered = q.length > 0 || activeIconRef.length > 0 || activeProtoRef.length > 0;
    passiveSummary.textContent = isFiltered
      ? `Tipos de dispositivo sin monitoreo (${String(sorted.length)} / ${String(passiveAll.length)})`
      : `Tipos de dispositivo sin monitoreo (${String(passiveAll.length)})`;
    if (isFiltered && sorted.length > 0) {
      passiveDetails.open = true;
    }

    passiveBody.textContent = '';
    if (sorted.length === 0) {
      const tr = hEl('tr');
      const td = hEl('td', 'sb-vault-empty', 'Sin tipos pasivos que coincidan con el filtro.');
      td.colSpan = 4;
      tr.appendChild(td);
      passiveBody.appendChild(tr);
      return;
    }
    for (const dp of sorted) {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', dp.name));
      tr.appendChild(createIconCell(dp));
      tr.appendChild(hEl('td', '', String(dp.node_count)));
      const actTd = hEl('td');
      appendDeviceProfileActions(actTd, dp, passiveRowCleanups);
      tr.appendChild(actTd);
      passiveBody.appendChild(tr);
    }
  }

  const deviceProfilesTable: DataTableHandle<DeviceProfileSummary> = createDataTable<
    DeviceProfileSummary,
    DeviceProfileSortKey
  >({
    ariaLabel: 'Templates de dispositivo',
    searchPlaceholder: 'Buscar template, ícono o protocolo…',
    searchAriaLabel: 'Buscar templates de dispositivo',
    emptyText: 'Sin templates con protocolos configurados.',
    noMatchText: 'Ningún template coincide con el filtro.',
    columns: [
      { key: 'name', label: 'Nombre' },
      { key: 'icon', label: 'Ícono' },
      { key: 'protocols', label: 'Protocolos' },
      { key: 'nodes', label: 'Nodos', defaultDir: 'desc' }
    ],
    trailingColumns: ['Acciones'],
    initialSortKey: 'name',
    initialSortDir: 'asc',
    compare: (a, b, key) => {
      if (key === 'nodes') return a.node_count - b.node_count;
      if (key === 'icon') {
        const ia = a.icon_kind ? DEVICE_KIND_LABELS_ES[a.icon_kind] : 'Automático';
        const ib = b.icon_kind ? DEVICE_KIND_LABELS_ES[b.icon_kind] : 'Automático';
        return compareText(ia, ib);
      }
      if (key === 'protocols') {
        const pa = a.protocols.map((p) => VAULT_PROTOCOL_LABELS_ES[p]).join(', ');
        const pb = b.protocols.map((p) => VAULT_PROTOCOL_LABELS_ES[p]).join(', ');
        return compareText(pa, pb);
      }
      return compareText(a.name, b.name);
    },
    getSearchText: (dp) => {
      const iconLabel = dp.icon_kind ? DEVICE_KIND_LABELS_ES[dp.icon_kind] : 'Automático';
      const protoLabels = dp.protocols.map((p) => VAULT_PROTOCOL_LABELS_ES[p]).join(' ');
      return `${dp.name} ${iconLabel} ${protoLabels} ${dp.protocols.join(' ')}`;
    },
    filters: [
      {
        id: 'protocol',
        ariaLabel: 'Filtrar templates por protocolo',
        options: [
          { value: '', label: 'Todos los protocolos' },
          ...NODE_DEVICE_PROTOCOLS.map((p) => ({
            value: p,
            label: VAULT_PROTOCOL_LABELS_ES[p]
          }))
        ],
        matches: (dp, val) => dp.protocols.some((p) => p === val)
      },
      {
        id: 'icon',
        ariaLabel: 'Filtrar templates por ícono',
        options: [
          { value: '', label: 'Todos los íconos' },
          ...DEVICE_KINDS.map((k) => ({
            value: k,
            label: DEVICE_KIND_LABELS_ES[k]
          }))
        ],
        matches: (dp, val) => (dp.icon_kind ?? '') === val
      }
    ],
    toolbarActions: [newProfileBtn],
    onBeforeRender: () => clearBucket(dpRowCleanups),
    onStateChange: (state) => {
      activeQueryRef = state.query;
      activeProtoRef = state.filters.get('protocol') ?? '';
      activeIconRef = state.filters.get('icon') ?? '';
      renderPassiveTable();
    },
    renderRow: (dp) => {
      const tr = hEl('tr');
      tr.appendChild(hEl('td', '', dp.name));
      tr.appendChild(createIconCell(dp));
      const protoTd = hEl('td');
      const chipRow = hEl('div', 'sb-dp-proto-chips');
      for (const proto of dp.protocols) {
        chipRow.appendChild(
          hEl('span', 'sb-vault-badge sb-vault-badge-template', VAULT_PROTOCOL_LABELS_ES[proto])
        );
      }
      protoTd.appendChild(chipRow);
      tr.appendChild(protoTd);
      tr.appendChild(hEl('td', '', String(dp.node_count)));
      const actTd = hEl('td');
      appendDeviceProfileActions(actTd, dp, dpRowCleanups);
      tr.appendChild(actTd);
      return tr;
    }
  });
  deviceProfilesCard.append(deviceProfilesTable.el, passiveDetails);

  // ---- Card 3 & 4 helper: node overrides / assigned nodes ----
  function makeNodeVaultTable(
    ariaLabel: string,
    emptyText: string,
    bucket: Array<() => void>,
    toolbarActions?: readonly HTMLElement[]
  ): DataTableHandle<NodeVaultTableRow> {
    return createDataTable<NodeVaultTableRow, NodeVaultSortKey>({
      ariaLabel,
      searchPlaceholder: 'Buscar nodo, IP o protocolo…',
      searchAriaLabel: `Buscar en ${ariaLabel}`,
      emptyText,
      noMatchText: 'Ningún equipo coincide con el filtro.',
      columns: [
        { key: 'node', label: 'Nodo' },
        { key: 'ip', label: 'IP' },
        { key: 'protocol', label: 'Protocolo' },
        { key: 'status', label: 'Estado' },
        { key: 'updated', label: 'Actualizado', defaultDir: 'desc' }
      ],
      trailingColumns: ['Acciones'],
      initialSortKey: 'node',
      initialSortDir: 'asc',
      compare: (a, b, key) => {
        if (key === 'ip') return compareText(a.ip, b.ip);
        if (key === 'protocol') return compareText(a.protocolLabel, b.protocolLabel);
        if (key === 'status') return compareText(a.statusLabel, b.statusLabel);
        if (key === 'updated') return a.profile.updated_at - b.profile.updated_at;
        return compareText(a.nodeName, b.nodeName);
      },
      getSearchText: (row) =>
        `${row.nodeName} ${row.ip} ${row.protocolLabel} ${row.profile.protocol} ${row.statusLabel}`,
      filters: [
        {
          id: 'protocol',
          ariaLabel: 'Filtrar por protocolo',
          options: [
            { value: '', label: 'Todos los protocolos' },
            ...NODE_DEVICE_PROTOCOLS.map((p) => ({
              value: p,
              label: VAULT_PROTOCOL_LABELS_ES[p]
            }))
          ],
          matches: (row, val) => row.profile.protocol === val
        },
        {
          id: 'status',
          ariaLabel: 'Filtrar por estado',
          options: [
            { value: '', label: 'Todos los estados' },
            { value: 'active', label: 'Activo' },
            { value: 'paused', label: 'Pausado' }
          ],
          matches: (row, val) => row.statusKey === val
        }
      ],
      ...(toolbarActions ? { toolbarActions } : {}),
      onBeforeRender: () => clearBucket(bucket),
      renderRow: (row) => {
        const tr = hEl('tr');
        tr.appendChild(hEl('td', '', row.nodeName));
        tr.appendChild(hEl('td', '', row.ip || '—'));
        tr.appendChild(hEl('td', '', row.protocolLabel));
        const stTd = hEl('td');
        stTd.appendChild(
          hEl(
            'span',
            `sb-vault-badge ${row.profile.enabled ? 'sb-vault-badge-ok' : 'sb-vault-badge-muted'}`,
            row.statusLabel
          )
        );
        tr.appendChild(stTd);
        tr.appendChild(hEl('td', '', formatTs(row.profile.updated_at)));
        const actTd = hEl('td');
        appendProfileActions(actTd, row.profile, bucket);
        tr.appendChild(actTd);
        return tr;
      }
    });
  }

  const newOverrideBtn = hEl('button', 'sb-btn sb-btn-primary', '+ Nuevo override');
  newOverrideBtn.type = 'button';
  listen(
    newOverrideBtn,
    'click',
    () => {
      withStepUp(() => {
        openVaultProfileModal({
          root,
          baseUrl: opts.baseUrl,
          fetchFn,
          bindingLevel: 'node',
          onSaved: load,
          onNotify: opts.onNotify,
          onSessionExpired: opts.onSessionExpired
        });
      });
    },
    staticCleanups
  );

  overridesCard.appendChild(
    hEl('h3', 'sb-settings-card-title', 'Overrides de credenciales por nodo')
  );
  overridesCard.appendChild(
    hEl('p', 'sb-settings-card-desc', 'Nodos con clave o parámetros distintos al template global.')
  );
  const overridesTable = makeNodeVaultTable(
    'Overrides de credenciales por nodo',
    'Sin overrides puntuales; todos los nodos heredan el template global.',
    ovRowCleanups,
    [newOverrideBtn]
  );
  overridesCard.appendChild(overridesTable.el);

  assignedNodesCard.appendChild(
    hEl('h3', 'sb-settings-card-title', 'Equipos asignados (heredan template)')
  );
  assignedNodesCard.appendChild(
    hEl(
      'p',
      'sb-settings-card-desc',
      'Nodos con protocolos activos que usan directamente las credenciales del template global.'
    )
  );
  const assignedNodesTable = makeNodeVaultTable(
    'Equipos asignados (heredan template)',
    'No hay equipos asignados todavía.',
    assignedRowCleanups
  );
  assignedNodesCard.appendChild(assignedNodesTable.el);

  function renderStatus(): void {
    statusCard.replaceChildren();
    if (!lastData) {
      statusCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Estado del vault cifrado'));
      statusCard.appendChild(hEl('p', 'sb-settings-card-desc', 'Cargando…'));
      return;
    }
    const row = hEl('div', 'sb-vault-card-head');
    const info = hEl('div', 'sb-vault-card-meta');
    info.appendChild(hEl('h3', 'sb-settings-card-title', 'Vault cifrado'));
    info.appendChild(
      hEl(
        'span',
        'sb-settings-card-desc',
        `AES-256-GCM · v${String(lastData.status.key_version)} · ${String(lastData.status.entry_count)} perfiles`
      )
    );
    row.appendChild(info);
    row.appendChild(
      hEl(
        'span',
        `sb-vault-badge ${isStepUpActive() ? 'sb-vault-badge-ok' : 'sb-vault-badge-muted'}`,
        isStepUpActive() ? 'Step-up activo' : 'Bloqueado (step-up)'
      )
    );
    statusCard.appendChild(row);
    if (lastData.status.previous_key_configured && lastData.status.previous_key_removable) {
      statusCard.appendChild(
        hEl(
          'p',
          'sb-settings-env-note',
          'La rotación finalizó correctamente: ya podés retirar VAULT_MASTER_KEY_PREVIOUS del archivo .env.'
        )
      );
    }
  }

  function renderTables(): void {
    clearBucket(auxCleanups);
    const profiles = lastData?.profiles ?? [];
    const tplByProto = new Map<VaultProtocol, VaultProfileSummary>();
    const nodeOverrides: VaultProfileSummary[] = [];
    for (const p of profiles) {
      if (p.binding_level === 'template') tplByProto.set(p.protocol, p);
      else nodeOverrides.push(p);
    }

    const templateRows: TemplateTableRow[] = VAULT_PROTOCOLS.map((proto) => {
      const existing = tplByProto.get(proto) ?? null;
      const statusKey: TemplateStatusKey = existing
        ? existing.enabled
          ? 'active'
          : 'paused'
        : 'unconfigured';
      const statusLabel = existing ? (existing.enabled ? 'Activo' : 'Pausado') : 'Sin configurar';
      const isHealthyActive = Boolean(
        existing?.enabled && (existing.has_secret || OPTIONAL_AUTH_PROTOCOLS.has(proto))
      );
      return {
        protocol: proto,
        label: VAULT_PROTOCOL_LABELS_ES[proto],
        existing,
        paramsText: existing ? summarizeNonSecret(existing) : 'Sin configurar',
        statusKey,
        statusLabel,
        isHealthyActive,
        updatedAt: existing?.updated_at ?? 0
      };
    });
    templatesTable.setRows(templateRows);

    const liveNodes = opts.getNodes?.() ?? [];
    const resolveNodeName = (ov: VaultProfileSummary): string => {
      const targetIp = stripScheme(ov.last_ip);
      const matched = liveNodes.find(
        (n) => (ov.node_id && n.id === ov.node_id) || (targetIp && stripScheme(n.ip) === targetIp)
      );
      if (matched) {
        return matched.custom_name || matched.name;
      }
      return ov.node_id && !ov.node_id.startsWith('ip:') ? ov.node_id : '—';
    };
    const isRealOverride = (ov: VaultProfileSummary): boolean => {
      if (ov.has_secret) return true;
      const tpl = tplByProto.get(ov.protocol);
      if (!tpl) return true;
      const tplMeta: Readonly<Record<string, unknown>> = tpl.meta_non_secret;
      return Object.entries(ov.meta_non_secret).some(([k, v]) => {
        if (k === 'host' || k === 'hosts' || k === 'urls') return false;
        return tplMeta[k] !== v;
      });
    };

    const realOverrideRows: NodeVaultTableRow[] = [];
    const assignedRows: NodeVaultTableRow[] = [];
    for (const ov of nodeOverrides) {
      const isOverride = isRealOverride(ov);
      const row: NodeVaultTableRow = {
        profile: ov,
        nodeName: resolveNodeName(ov),
        ip: ov.last_ip ?? '',
        protocolLabel: VAULT_PROTOCOL_LABELS_ES[ov.protocol],
        statusKey: ov.enabled ? 'active' : 'paused',
        statusLabel: ov.enabled ? 'Activo' : 'Pausado',
        isOverride
      };
      if (isOverride) realOverrideRows.push(row);
      else assignedRows.push(row);
    }
    overridesTable.setRows(realOverrideRows);
    assignedNodesTable.setRows(assignedRows);

    renderSensors();
    renderAudit();
  }

  function renderSensors(): void {
    sensorsCard.replaceChildren();
    sensorsCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Sensores pasivos'));
    sensorsCard.appendChild(
      hEl(
        'p',
        'sb-settings-card-desc',
        'Tokens Bearer (hash SHA-256) y servidores DHCP autorizados para los sidecars de captura L2.'
      )
    );

    const list = hEl('div');
    for (const tok of lastData?.sensor_tokens ?? []) {
      const row = hEl('div', 'sb-vault-list-row');
      row.appendChild(
        hEl(
          'span',
          'sb-settings-runtime-label',
          `${tok.sensor_id} · creado ${formatTs(tok.created_at)} · último uso ${formatTs(tok.last_used_at)}`
        )
      );
      const revBtn = hEl('button', 'sb-btn sb-btn-ghost', 'Revocar');
      revBtn.type = 'button';
      listen(
        revBtn,
        'click',
        () => {
          withStepUp(async () => {
            try {
              await revokeSensorTokenApi(opts.baseUrl, tok.sensor_id, fetchFn);
              notify('info', `Token "${tok.sensor_id}" revocado.`);
              await load();
            } catch (err) {
              notify('error', err instanceof Error ? err.message : 'Error al revocar');
            }
          });
        },
        auxCleanups
      );
      row.appendChild(revBtn);
      list.appendChild(row);
    }
    sensorsCard.appendChild(list);

    const addRow = hEl('div', 'sb-vault-inline-row');
    const idInput = globalThis.document.createElement('input');
    idInput.type = 'text';
    idInput.name = 'vault_sensor_id';
    idInput.className = 'sb-input';
    idInput.placeholder = 'sensor_id (ej. homelab-lan)';
    idInput.setAttribute('aria-label', 'Identificador del sensor pasivo');
    const createBtn = hEl('button', 'sb-btn sb-btn-primary', 'Crear token');
    createBtn.type = 'button';
    listen(
      createBtn,
      'click',
      () => {
        const sensorId = idInput.value.trim();
        if (!sensorId) {
          notify('warn', 'Ingresá un sensor_id.');
          return;
        }
        withStepUp(async () => {
          try {
            const created = await createSensorTokenApi(opts.baseUrl, sensorId, fetchFn);
            idInput.value = '';
            openTokenOnceModal({
              root,
              sensorId: created.sensor_id,
              tokenOnce: created.token_once,
              onNotify: notify
            });
            await load();
          } catch (err) {
            notify('error', err instanceof Error ? err.message : 'Error al crear token');
          }
        });
      },
      auxCleanups
    );
    addRow.append(idInput, createBtn);
    sensorsCard.appendChild(addRow);

    const dhcpRow = hEl('div', 'sb-vault-inline-row');
    const dhcpInput = globalThis.document.createElement('input');
    dhcpInput.type = 'text';
    dhcpInput.name = 'vault_dhcp_allowlist';
    dhcpInput.className = 'sb-input';
    dhcpInput.placeholder = '192.168.88.0/24=192.168.88.1';
    dhcpInput.setAttribute('aria-label', 'Servidores DHCP autorizados');
    dhcpInput.value = (lastData?.sensor_dhcp_allowlist ?? []).join(', ');
    const dhcpBtn = hEl('button', 'sb-btn sb-btn-ghost', 'Guardar DHCP');
    dhcpBtn.type = 'button';
    listen(
      dhcpBtn,
      'click',
      () => {
        const listVal = dhcpInput.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        withStepUp(async () => {
          try {
            await saveSensorDhcpAllowlistApi(opts.baseUrl, listVal, fetchFn);
            notify('ok', 'Servidores DHCP autorizados actualizados.');
            await load();
          } catch (err) {
            notify('error', err instanceof Error ? err.message : 'Error al guardar DHCP');
          }
        });
      },
      auxCleanups
    );
    dhcpRow.append(dhcpInput, dhcpBtn);
    sensorsCard.appendChild(
      hEl('span', 'sb-vault-field-label', 'Servidores DHCP autorizados (CIDR=IP, coma)')
    );
    sensorsCard.appendChild(dhcpRow);
  }

  function renderAudit(): void {
    auditCard.replaceChildren();
    auditCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Auditoría reciente'));
    if (lastAudit.length === 0) {
      auditCard.appendChild(hEl('p', 'sb-settings-card-desc', 'Sin eventos registrados aún.'));
      return;
    }
    const list = hEl('div');
    for (const item of lastAudit) {
      const row = hEl('div', 'sb-vault-list-row');
      const target = item.target_key ? ` (${item.target_key})` : '';
      const fields = item.fields.length > 0 ? ` [${item.fields.join(', ')}]` : '';
      row.appendChild(
        hEl(
          'span',
          'sb-settings-runtime-label',
          `${formatTs(item.ts)} · ${item.actor} · ${item.action} · ${item.scope}${target}${fields}`
        )
      );
      row.appendChild(
        hEl(
          'span',
          `sb-vault-badge ${item.result === 'ok' ? 'sb-vault-badge-ok' : 'sb-vault-badge-muted'}`,
          item.result
        )
      );
      list.appendChild(row);
    }
    auditCard.appendChild(list);
  }

  async function load(): Promise<void> {
    try {
      const [profiles, audit, deviceProfiles] = await Promise.all([
        fetchVaultProfilesApi(opts.baseUrl, {}, fetchFn),
        fetchVaultAuditApi(opts.baseUrl, 50, fetchFn),
        fetchDeviceProfilesApi(opts.baseUrl, fetchFn)
      ]);
      lastData = profiles;
      stepUpExpiresAt = profiles.step_up_expires_at;
      lastAudit = audit.items;
      lastDeviceProfiles = deviceProfiles.profiles;
      templatesCard.hidden = false;
      deviceProfilesCard.hidden = false;
      overridesCard.hidden = false;
      assignedNodesCard.hidden = false;
      sensorsCard.hidden = false;
      auditCard.hidden = false;
      renderStatus();
      renderTables();
      deviceProfilesTable.setRows(lastDeviceProfiles.filter((dp) => dp.protocols.length > 0));
    } catch (err) {
      clearBucket(auxCleanups);
      templatesCard.hidden = true;
      deviceProfilesCard.hidden = true;
      overridesCard.hidden = true;
      assignedNodesCard.hidden = true;
      sensorsCard.hidden = true;
      auditCard.hidden = true;
      const msg = err instanceof Error ? err.message : 'No se pudo cargar el vault';
      statusCard.replaceChildren();
      statusCard.appendChild(hEl('h3', 'sb-settings-card-title', 'Estado del vault cifrado'));
      statusCard.appendChild(hEl('p', 'sb-settings-env-note', msg));
      const retryBtn = hEl('button', 'sb-btn sb-btn-ghost', 'Reintentar');
      retryBtn.type = 'button';
      listen(retryBtn, 'click', () => void load(), auxCleanups);
      statusCard.appendChild(retryBtn);
      notify('error', msg);
    }
  }

  return {
    el: root,
    load,
    destroy: () => {
      templatesTable.destroy();
      deviceProfilesTable.destroy();
      overridesTable.destroy();
      assignedNodesTable.destroy();
      clearBucket(staticCleanups);
      clearBucket(tplRowCleanups);
      clearBucket(dpRowCleanups);
      clearBucket(passiveRowCleanups);
      clearBucket(ovRowCleanups);
      clearBucket(assignedRowCleanups);
      clearBucket(auxCleanups);
    }
  };
}
