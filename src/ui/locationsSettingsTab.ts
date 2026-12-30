/**
 * Admin Settings -> Ubicaciones tab (Option 2: Master-Detail two-column tree editor).
 */
import {
  flattenLocationOptions,
  LOCATION_NAME_MAX_LEN,
  type LocationRecord,
  swapSiblingOrder,
  wouldCreateLocationCycle
} from '../shared/locations.ts';
import type { TopologyNode } from '../shared/types.ts';
import { createLoadingRegion } from './loadingState.ts';
import {
  requestCreateLocation,
  requestDeleteLocation,
  requestLocations,
  requestReorderLocations,
  requestUpdateLocation
} from './locationsApi.ts';
import { hEl as el } from './svgDom.ts';

export interface LocationsSettingsTabOptions {
  readonly fetchFn?: typeof fetch;
  readonly baseUrl?: string;
  readonly getLocations?: () => readonly LocationRecord[];
  readonly getNodes?: () => readonly TopologyNode[];
  readonly onLocationsChanged?: (locations: LocationRecord[]) => void;
  readonly onLocationsReordered?: (locations: LocationRecord[]) => void;
  readonly onNotify?: (message: string, kind: 'ok' | 'err') => void;
}

export interface LocationsSettingsTabHandle {
  readonly element: HTMLElement;
  refresh(locations?: readonly LocationRecord[]): void;
  load(): Promise<void>;
  destroy(): void;
}

function nodeSortLabel(node: TopologyNode): string {
  return (
    node.custom_name?.trim() ||
    node.host_name?.trim() ||
    node.name.trim() ||
    node.router_comment?.trim() ||
    node.id
  );
}

function countDirectChildren(locations: readonly LocationRecord[], parentId: number): number {
  let count = 0;
  for (const loc of locations) {
    if (loc.parent_id === parentId) count += 1;
  }
  return count;
}

function collectNodesByLocation(nodes: readonly TopologyNode[]): Map<number, TopologyNode[]> {
  const map = new Map<number, TopologyNode[]>();
  for (const node of nodes) {
    if (node.location_id === null || node.location_id === undefined) continue;
    const list = map.get(node.location_id);
    if (list) list.push(node);
    else map.set(node.location_id, [node]);
  }
  for (const list of map.values()) {
    list.sort((a, b) => nodeSortLabel(a).localeCompare(nodeSortLabel(b), 'es'));
  }
  return map;
}

export function createLocationsSettingsTab(
  opts: LocationsSettingsTabOptions
): LocationsSettingsTabHandle {
  let locations: LocationRecord[] = [...(opts.getLocations?.() ?? [])];
  let selectedId: number | null = locations[0]?.id ?? null;
  let creatingUnderParentId: number | null | undefined = undefined;
  let confirmDeleteId: number | null = null;
  let busy = false;
  let destroyed = false;
  const listenerCleanups: Array<() => void> = [];
  const fetchFn = opts.fetchFn;
  const baseUrl = opts.baseUrl ?? '';
  const loadingRegion = createLoadingRegion({ label: 'Cargando ubicaciones…' });

  const listen = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    handler: (ev: HTMLElementEventMap[K]) => void
  ): void => {
    target.addEventListener(type, handler);
    listenerCleanups.push(() => {
      target.removeEventListener(type, handler);
    });
  };

  const clearListeners = (): void => {
    while (listenerCleanups.length > 0) {
      listenerCleanups.pop()?.();
    }
  };

  const root = el('div', 'sb-loc-tab');
  const grid = el('div', 'sb-loc-grid');
  const masterPane = el('div', 'sb-loc-master');
  const detailPane = el('div', 'sb-loc-detail');
  grid.append(masterPane, detailPane);
  root.append(loadingRegion.announcer, loadingRegion.syncSlot, grid);

  const notify = (msg: string, kind: 'ok' | 'err'): void => {
    opts.onNotify?.(msg, kind);
  };

  const applyLocations = (next: LocationRecord[], reorderOnly = false): void => {
    locations = next;
    if (reorderOnly && opts.onLocationsReordered) {
      opts.onLocationsReordered(next);
    } else {
      opts.onLocationsChanged?.(next);
    }
    if (selectedId !== null && !locations.some((l) => l.id === selectedId)) {
      selectedId = locations[0]?.id ?? null;
    }
    render();
  };

  const renderMaster = (nodesByLoc: ReadonlyMap<number, TopologyNode[]>): void => {
    const prevScrollTop = masterPane.querySelector<HTMLElement>('.sb-loc-tree')?.scrollTop ?? 0;
    masterPane.replaceChildren();
    const header = el('div', 'sb-loc-master-hdr');
    header.append(el('span', 'sb-loc-section-title', 'Árbol de ubicaciones'));
    const addRootBtn = el('button', 'sb-btn sb-loc-btn-sm', '+ Raíz');
    addRootBtn.type = 'button';
    addRootBtn.disabled = busy;
    listen(addRootBtn, 'click', () => {
      creatingUnderParentId = null;
      confirmDeleteId = null;
      render();
    });
    header.append(addRootBtn);
    masterPane.append(header);

    const list = el('div', 'sb-loc-tree');
    // Only the Locations editor uses manual sort_order; other menus/topology stay alphabetical.
    const flat = flattenLocationOptions(locations, { sortByOrder: true });
    if (flat.length === 0) {
      list.append(
        el('div', 'sb-loc-empty', 'Todavía no hay ubicaciones. Creá una raíz para empezar.')
      );
    } else {
      const locById = new Map(locations.map((l) => [l.id, l]));
      const childrenByParent = new Map<number | null, LocationRecord[]>();
      const siblingsByParent = new Map<number | null, number[]>();
      for (const item of flat) {
        const rec = locById.get(item.id);
        if (!rec) continue;
        const parentKey =
          rec.parent_id !== null && locById.has(rec.parent_id) ? rec.parent_id : null;
        const idBucket = siblingsByParent.get(parentKey);
        if (idBucket) idBucket.push(rec.id);
        else siblingsByParent.set(parentKey, [rec.id]);
        const recBucket = childrenByParent.get(parentKey);
        if (recBucket) recBucket.push(rec);
        else childrenByParent.set(parentKey, [rec]);
      }

      const moveSibling = (parentKey: number | null, id: number, delta: -1 | 1): void => {
        if (busy) return;
        const nextOrder = swapSiblingOrder(locations, parentKey, id, delta);
        if (!nextOrder) return;
        busy = true;
        render();
        void requestReorderLocations(parentKey, nextOrder, fetchFn, baseUrl)
          .then((nextLocations) => {
            if (destroyed) return;
            busy = false;
            applyLocations(nextLocations, true);
          })
          .catch((err: unknown) => {
            if (destroyed) return;
            busy = false;
            notify(err instanceof Error ? err.message : 'Error al reordenar ubicaciones', 'err');
            render();
          });
      };

      const visited = new Set<number>();
      const renderNodeItem = (
        rec: LocationRecord,
        parentKey: number | null,
        siblings: readonly number[],
        isRoot: boolean
      ): HTMLLIElement => {
        visited.add(rec.id);
        const li = el('li', isRoot ? 'sb-loc-tree-node is-root' : 'sb-loc-tree-node');
        const sibIdx = siblings.indexOf(rec.id);
        const isActive = creatingUnderParentId === undefined && selectedId === rec.id;

        const rowWrap = el('div', `sb-loc-tree-row${isActive ? ' is-active' : ''}`);
        const selectBtn = el('button', 'sb-loc-tree-select', rec.name);
        selectBtn.type = 'button';
        listen(selectBtn, 'click', () => {
          creatingUnderParentId = undefined;
          confirmDeleteId = null;
          selectedId = rec.id;
          render();
        });

        const metaWrap = el('div', 'sb-loc-tree-meta');
        if (siblings.length > 1) {
          const orderBtns = el('div', 'sb-loc-order-btns');
          const upBtn = el('button', 'sb-loc-order-btn', '↑');
          upBtn.type = 'button';
          upBtn.title = `Subir "${rec.name}"`;
          upBtn.setAttribute('aria-label', `Subir ${rec.name}`);
          upBtn.disabled = busy || sibIdx <= 0;
          listen(upBtn, 'click', () => moveSibling(parentKey, rec.id, -1));

          const downBtn = el('button', 'sb-loc-order-btn', '↓');
          downBtn.type = 'button';
          downBtn.title = `Bajar "${rec.name}"`;
          downBtn.setAttribute('aria-label', `Bajar ${rec.name}`);
          downBtn.disabled = busy || sibIdx >= siblings.length - 1;
          listen(downBtn, 'click', () => moveSibling(parentKey, rec.id, 1));

          orderBtns.append(upBtn, downBtn);
          metaWrap.append(orderBtns);
        }

        const count = nodesByLoc.get(rec.id)?.length ?? 0;
        const badge = el('span', 'sb-loc-tree-count', String(count));
        badge.title = `${String(count)} equipo${count === 1 ? '' : 's'} asignado${count === 1 ? '' : 's'}`;
        metaWrap.append(badge);

        rowWrap.append(selectBtn, metaWrap);
        li.append(rowWrap);
        if ((childrenByParent.get(rec.id)?.length ?? 0) > 0) {
          li.append(renderBranch(rec.id, false));
        }
        return li;
      };

      const renderBranch = (parentKey: number | null, isRoot: boolean): HTMLUListElement => {
        const ul = el('ul', isRoot ? 'sb-loc-tree-root' : 'sb-loc-tree-group');
        const children = childrenByParent.get(parentKey) ?? [];
        const siblings = siblingsByParent.get(parentKey) ?? [];
        for (const rec of children) {
          if (visited.has(rec.id)) continue;
          ul.append(renderNodeItem(rec, parentKey, siblings, isRoot));
        }
        return ul;
      };

      const rootUl = renderBranch(null, true);
      // Emit any disconnected cycle nodes so nothing is silently hidden.
      for (const item of flat) {
        if (visited.has(item.id)) continue;
        const rec = locById.get(item.id);
        if (!rec) continue;
        rootUl.append(renderNodeItem(rec, null, [rec.id], true));
      }
      list.append(rootUl);
    }
    masterPane.append(list);
    list.scrollTop = prevScrollTop;
  };

  const renderParentSelect = (
    currentParentId: number | null,
    excludeId: number | null
  ): HTMLSelectElement => {
    const sel = document.createElement('select');
    sel.className = 'sb-input sb-loc-select';
    sel.name = 'location_parent_id';
    const rootOpt = document.createElement('option');
    rootOpt.value = '';
    rootOpt.textContent = '— Raíz (sin padre) —';
    sel.append(rootOpt);
    for (const opt of flattenLocationOptions(locations)) {
      if (excludeId !== null && wouldCreateLocationCycle(locations, excludeId, opt.id)) {
        continue;
      }
      const o = document.createElement('option');
      o.value = String(opt.id);
      o.textContent = `${'\u00A0\u00A0\u00A0'.repeat(opt.depth)}${opt.depth > 0 ? '└ ' : ''}${opt.name}`;
      sel.append(o);
    }
    sel.value = currentParentId !== null ? String(currentParentId) : '';
    return sel;
  };

  const buildLocationFormFields = (optsForm: {
    readonly initialName: string;
    readonly initialParentId: number | null;
    readonly excludeId: number | null;
    readonly placeholder?: string;
  }): {
    readonly nameLabel: HTMLElement;
    readonly nameInput: HTMLInputElement;
    readonly parentLabel: HTMLElement;
    readonly parentSelect: HTMLSelectElement;
  } => {
    const nameLabel = el('label', 'sb-loc-field');
    nameLabel.append(el('span', 'sb-loc-field-label', 'Nombre'));
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.name = 'location_name';
    nameInput.className = 'sb-input';
    nameInput.maxLength = LOCATION_NAME_MAX_LEN;
    if (optsForm.placeholder) nameInput.placeholder = optsForm.placeholder;
    nameInput.value = optsForm.initialName;
    nameLabel.append(nameInput);

    const parentLabel = el('label', 'sb-loc-field');
    parentLabel.append(el('span', 'sb-loc-field-label', 'Ubicación padre'));
    const parentSelect = renderParentSelect(optsForm.initialParentId, optsForm.excludeId);
    parentLabel.append(parentSelect);
    return { nameLabel, nameInput, parentLabel, parentSelect };
  };

  const bindLocationSubmit = (optsSubmit: {
    readonly form: HTMLFormElement;
    readonly nameInput: HTMLInputElement;
    readonly parentSelect: HTMLSelectElement;
    readonly emptyMsg: string;
    readonly errorFallback: string;
    readonly run: (
      name: string,
      parentId: number | null
    ) => Promise<{ readonly location: LocationRecord; readonly locations: LocationRecord[] }>;
    readonly onSuccess: (res: {
      readonly location: LocationRecord;
      readonly locations: LocationRecord[];
    }) => void;
  }): void => {
    listen(optsSubmit.form, 'submit', (ev: SubmitEvent) => {
      ev.preventDefault();
      if (busy) return;
      const trimmed = optsSubmit.nameInput.value.trim();
      if (!trimmed) {
        notify(optsSubmit.emptyMsg, 'err');
        return;
      }
      const nextParent = optsSubmit.parentSelect.value
        ? Number.parseInt(optsSubmit.parentSelect.value, 10)
        : null;
      busy = true;
      render();
      void optsSubmit
        .run(trimmed, nextParent)
        .then((res) => {
          if (destroyed) return;
          busy = false;
          optsSubmit.onSuccess(res);
          applyLocations(res.locations);
        })
        .catch((err: unknown) => {
          if (destroyed) return;
          busy = false;
          notify(err instanceof Error ? err.message : optsSubmit.errorFallback, 'err');
          render();
        });
    });
  };

  const renderCreateForm = (parentId: number | null): void => {
    const form = el('form', 'sb-loc-form');
    form.append(
      el(
        'h4',
        'sb-loc-detail-title',
        parentId === null ? 'Nueva ubicación raíz' : 'Nueva sub-ubicación'
      )
    );
    const { nameLabel, nameInput, parentLabel, parentSelect } = buildLocationFormFields({
      initialName: '',
      initialParentId: parentId,
      excludeId: null,
      placeholder: 'Ej. Piso 3, Sistemas IT, Rack A'
    });

    const actions = el('div', 'sb-loc-actions');
    const saveBtn = el('button', 'sb-btn sb-btn-primary', 'Crear');
    saveBtn.type = 'submit';
    saveBtn.disabled = busy;
    const cancelBtn = el('button', 'sb-btn', 'Cancelar');
    cancelBtn.type = 'button';
    listen(cancelBtn, 'click', () => {
      creatingUnderParentId = undefined;
      render();
    });
    actions.append(saveBtn, cancelBtn);
    form.append(nameLabel, parentLabel, actions);

    bindLocationSubmit({
      form,
      nameInput,
      parentSelect,
      emptyMsg: 'Ingresá un nombre para la ubicación.',
      errorFallback: 'Error al crear ubicación',
      run: (name, nextParent) => requestCreateLocation(name, nextParent, fetchFn, baseUrl),
      onSuccess: (res) => {
        creatingUnderParentId = undefined;
        selectedId = res.location.id;
        notify(`Ubicación "${res.location.name}" creada.`, 'ok');
      }
    });

    detailPane.append(form);
    queueMicrotask(() => nameInput.focus());
  };

  const renderEditDetail = (loc: LocationRecord, assignedNodes: readonly TopologyNode[]): void => {
    const form = el('form', 'sb-loc-form');
    const hdr = el('div', 'sb-loc-detail-hdr');
    hdr.append(el('h4', 'sb-loc-detail-title', loc.name));
    const addChildBtn = el('button', 'sb-btn sb-loc-btn-sm', '+ Hija');
    addChildBtn.type = 'button';
    addChildBtn.disabled = busy;
    listen(addChildBtn, 'click', () => {
      creatingUnderParentId = loc.id;
      confirmDeleteId = null;
      render();
    });
    hdr.append(addChildBtn);
    form.append(hdr);

    const { nameLabel, nameInput, parentLabel, parentSelect } = buildLocationFormFields({
      initialName: loc.name,
      initialParentId: loc.parent_id,
      excludeId: loc.id
    });

    const actions = el('div', 'sb-loc-actions');
    const saveBtn = el('button', 'sb-btn sb-btn-primary', 'Guardar cambios');
    saveBtn.type = 'submit';
    saveBtn.disabled = busy;

    const delBtn = el('button', 'sb-btn sb-loc-btn-danger', 'Eliminar');
    delBtn.type = 'button';
    delBtn.disabled = busy;
    listen(delBtn, 'click', () => {
      confirmDeleteId = loc.id;
      render();
    });
    actions.append(saveBtn, delBtn);
    form.append(nameLabel, parentLabel, actions);

    bindLocationSubmit({
      form,
      nameInput,
      parentSelect,
      emptyMsg: 'El nombre no puede estar vacío.',
      errorFallback: 'Error al actualizar ubicación',
      run: (name, nextParent) =>
        requestUpdateLocation(loc.id, { name, parent_id: nextParent }, fetchFn, baseUrl),
      onSuccess: (res) => {
        notify(`Ubicación "${res.location.name}" actualizada.`, 'ok');
      }
    });

    detailPane.append(form);

    if (confirmDeleteId === loc.id) {
      const childCount = countDirectChildren(locations, loc.id);
      const assignedCount = assignedNodes.length;
      const confirmBox = el('div', 'sb-loc-confirm');
      const parts: string[] = [];
      if (childCount > 0) {
        parts.push(
          `${String(childCount)} sub-ubicación${childCount === 1 ? '' : 'es'} subirá${childCount === 1 ? '' : 'n'} al nivel superior`
        );
      }
      if (assignedCount > 0) {
        parts.push(
          `${String(assignedCount)} equipo${assignedCount === 1 ? '' : 's'} quedará${assignedCount === 1 ? '' : 'n'} sin ubicación`
        );
      }
      const summary =
        parts.length > 0
          ? `Al eliminar "${loc.name}": ${parts.join(' y ')}.`
          : `¿Eliminar la ubicación "${loc.name}"?`;
      confirmBox.append(el('p', 'sb-loc-confirm-text', summary));
      const cActions = el('div', 'sb-loc-actions');
      const yesBtn = el('button', 'sb-btn sb-loc-btn-danger', 'Confirmar eliminación');
      yesBtn.type = 'button';
      yesBtn.disabled = busy;
      listen(yesBtn, 'click', () => {
        busy = true;
        render();
        void requestDeleteLocation(loc.id, fetchFn, baseUrl)
          .then((res) => {
            if (destroyed) return;
            busy = false;
            confirmDeleteId = null;
            notify(`Ubicación "${loc.name}" eliminada.`, 'ok');
            applyLocations(res.locations);
          })
          .catch((err: unknown) => {
            if (destroyed) return;
            busy = false;
            notify(err instanceof Error ? err.message : 'Error al eliminar ubicación', 'err');
            render();
          });
      });
      const noBtn = el('button', 'sb-btn', 'Cancelar');
      noBtn.type = 'button';
      listen(noBtn, 'click', () => {
        confirmDeleteId = null;
        render();
      });
      cActions.append(yesBtn, noBtn);
      confirmBox.append(cActions);
      detailPane.append(confirmBox);
    }

    const assignedSection = el('div', 'sb-loc-assigned');
    assignedSection.append(
      el('div', 'sb-loc-section-title', `Equipos asignados (${String(assignedNodes.length)})`)
    );
    if (assignedNodes.length === 0) {
      assignedSection.append(el('div', 'sb-loc-empty', 'Ningún equipo asignado todavía.'));
    } else {
      const ul = el('ul', 'sb-loc-node-list');
      for (const n of assignedNodes) {
        const li = el('li', 'sb-loc-node-item');
        li.append(el('span', 'sb-loc-node-name', nodeSortLabel(n)));
        if (n.ip) li.append(el('span', 'sb-loc-node-ip', n.ip));
        ul.append(li);
      }
      assignedSection.append(ul);
    }
    detailPane.append(assignedSection);
  };

  const render = (): void => {
    clearListeners();
    const nodesByLoc = collectNodesByLocation(opts.getNodes?.() ?? []);
    renderMaster(nodesByLoc);
    detailPane.replaceChildren();
    if (creatingUnderParentId !== undefined) {
      renderCreateForm(creatingUnderParentId);
      return;
    }
    const current = selectedId !== null ? locations.find((l) => l.id === selectedId) : undefined;
    if (!current) {
      detailPane.append(
        el('div', 'sb-loc-empty', 'Seleccioná una ubicación del árbol o creá una nueva raíz.')
      );
      return;
    }
    renderEditDetail(current, nodesByLoc.get(current.id) ?? []);
  };

  const load = async (): Promise<void> => {
    busy = true;
    loadingRegion.setState('refreshing');
    render();
    try {
      const next = await requestLocations(fetchFn, baseUrl);
      if (destroyed) return;
      busy = false;
      loadingRegion.setState('idle');
      applyLocations(next);
    } catch (err: unknown) {
      if (destroyed) return;
      busy = false;
      loadingRegion.setState('idle');
      notify(err instanceof Error ? err.message : 'Error al cargar ubicaciones', 'err');
      render();
    }
  };

  render();

  return {
    element: root,
    refresh(nextLocations?: readonly LocationRecord[]): void {
      if (destroyed) return;
      if (nextLocations) locations = [...nextLocations];
      if (selectedId !== null && !locations.some((l) => l.id === selectedId)) {
        selectedId = locations[0]?.id ?? null;
      }
      render();
    },
    load,
    destroy(): void {
      destroyed = true;
      clearListeners();
      loadingRegion.destroy();
    }
  };
}
