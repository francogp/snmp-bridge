/**
 * Side detail panel DOM renderer (XSS-safe via textContent).
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { buildNodeFields } from './detailFields.ts';
import { appendDetailSections } from './detailTables.ts';
import { hEl } from './svgDom.ts';

export function renderDetailPanel(
  panel: HTMLElement,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  onClose: () => void
): void {
  panel.textContent = '';
  const head = hEl('div', 'sb-dp-head');
  const titleText = node.name.trim().length > 0 ? node.name : node.id;
  if (titleText.trim().length === 0) {
    throw new Error('Topology node is missing required identifier');
  }
  head.appendChild(hEl('div', 'sb-dp-title', titleText));
  const closeBtn = hEl('button', 'sb-dp-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Cerrar detalle');
  closeBtn.addEventListener('click', onClose, { once: true });
  head.appendChild(closeBtn);
  panel.appendChild(head);

  const kv = hEl('div', 'sb-dp-kv');
  for (const f of buildNodeFields(node, linkInfo)) {
    if (f.k === 'Nombre') continue;
    kv.appendChild(hEl('div', 'sb-dp-k', f.k));
    kv.appendChild(hEl('div', 'sb-dp-v', f.v));
  }
  panel.appendChild(kv);
  appendDetailSections(panel, node);
  panel.style.display = 'block';
}
