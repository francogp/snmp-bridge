/**
 * Option A per-node display name source radio selector for the detail panel.
 * Renders all four choices (Auto + custom/router/host) in read-write or disabled read-only mode.
 */
import {
  DEFAULT_NODE_NAME_ORDER,
  type NodeNamePreference,
  type NodeNameSource,
  type ResolvedNodeNameSource,
  resolveEffectiveNameSource,
  resolveNodeNameCandidates
} from '../shared/nodeDisplayName.ts';
import type { TopologyNode } from '../shared/types.ts';
import { hEl } from './svgDom.ts';

export type SaveNameSourceHandler = (
  nodeId: string,
  nameSource: NodeNamePreference
) => Promise<boolean>;

const SOURCE_LABELS: Readonly<Record<NodeNameSource, string>> = {
  custom: 'Personalizado (Local)',
  router: 'Router (DHCP / ARP)',
  host: 'Equipo (hostname)'
};

const RESOLVED_SHORT_LABELS: Readonly<Record<ResolvedNodeNameSource, string>> = {
  custom: 'Local',
  router: 'Router',
  host: 'Equipo',
  fallback: 'Fallback'
};

interface RadioRowSpec {
  readonly value: NodeNamePreference;
  readonly label: string;
  readonly valueText: string;
  readonly empty: boolean;
}

function buildRowSpecs(
  node: TopologyNode,
  nameOrder: readonly NodeNameSource[]
): readonly RadioRowSpec[] {
  const candidates = resolveNodeNameCandidates(node);
  const autoResolved = resolveEffectiveNameSource({ ...node, name_source: 'auto' }, nameOrder);
  const autoShort = RESOLVED_SHORT_LABELS[autoResolved.source];
  return [
    {
      value: 'auto',
      label: `Automático (${autoShort})`,
      valueText: autoResolved.name,
      empty: false
    },
    {
      value: 'custom',
      label: SOURCE_LABELS.custom,
      valueText: candidates.custom || 'Sin definir',
      empty: candidates.custom.length === 0
    },
    {
      value: 'router',
      label: SOURCE_LABELS.router,
      valueText: candidates.router || 'Sin dato',
      empty: candidates.router.length === 0
    },
    {
      value: 'host',
      label: SOURCE_LABELS.host,
      valueText: candidates.host || 'Sin dato',
      empty: candidates.host.length === 0
    }
  ];
}

export function appendNameSourceSelector(
  host: HTMLElement,
  node: TopologyNode,
  nameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER,
  onSaveNameSource?: SaveNameSourceHandler,
  readOnly = false
): () => void {
  const wrap = hEl('div', 'sb-dp-name-source');
  const title = hEl('div', 'sb-dp-section-title', 'Nombre visible en el mapa');
  wrap.appendChild(title);

  const list = hEl('div', 'sb-ns-list');
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-label', 'Origen del nombre visible');

  const selectedPref: NodeNamePreference = node.name_source ?? 'auto';
  const groupName = `sb-ns-${node.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const isInteractive = !readOnly && onSaveNameSource !== undefined;
  const rows = buildRowSpecs(node, nameOrder);
  const inputs: HTMLInputElement[] = [];
  const listeners: Array<() => void> = [];
  let busy = false;
  let disposed = false;

  const setDisabledAll = (disabled: boolean): void => {
    for (let i = 0; i < inputs.length; i += 1) {
      const input = inputs[i];
      const spec = rows[i];
      if (!input || !spec) continue;
      input.disabled = disabled || !isInteractive || spec.empty;
    }
  };

  for (const spec of rows) {
    const row = hEl('label', 'sb-ns-row');
    if (spec.empty) row.classList.add('is-empty');
    if (spec.value === selectedPref) row.classList.add('is-active');
    if (!isInteractive) row.classList.add('is-readonly');

    const input = document.createElement('input');
    input.type = 'radio';
    input.className = 'sb-ns-radio';
    input.name = groupName;
    input.value = spec.value;
    input.checked = spec.value === selectedPref;
    input.disabled = !isInteractive || spec.empty;
    inputs.push(input);

    const textWrap = hEl('span', 'sb-ns-text');
    textWrap.append(
      hEl('span', 'sb-ns-label', spec.label),
      hEl('span', 'sb-ns-val', spec.valueText)
    );
    row.append(input, textWrap);

    if (isInteractive && !spec.empty) {
      const onChange = (): void => {
        if (!input.checked || busy || disposed) return;
        const prevPref: NodeNamePreference = node.name_source ?? 'auto';
        if (spec.value === prevPref) return;
        const revertChecked = (): void => {
          for (let i = 0; i < inputs.length; i += 1) {
            const candidate = inputs[i];
            const rowSpec = rows[i];
            if (!candidate || !rowSpec) continue;
            candidate.checked = rowSpec.value === prevPref;
          }
        };
        busy = true;
        setDisabledAll(true);
        void Promise.resolve(onSaveNameSource(node.id, spec.value))
          .then((ok) => {
            if (!ok && !disposed) revertChecked();
          })
          .catch(() => {
            if (!disposed) revertChecked();
          })
          .finally(() => {
            busy = false;
            if (!disposed) setDisabledAll(false);
          });
      };
      input.addEventListener('change', onChange);
      listeners.push(() => {
        input.removeEventListener('change', onChange);
      });
    }
    list.appendChild(row);
  }

  wrap.appendChild(list);
  host.appendChild(wrap);
  return () => {
    disposed = true;
    for (const off of listeners) off();
  };
}
