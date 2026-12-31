// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyNode } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import { isInactiveOrArpHost } from '../src/ui/layoutHostState.ts';
import { nodeColor } from '../src/ui/nodeColors.ts';
import { renderStandaloneNodeCardSvg, renderTopologyNode } from '../src/ui/rendererCards.ts';
import { svgEl } from '../src/ui/svgDom.ts';
import { openWolConfirmModal, WolHttpError } from '../src/ui/wolModal.ts';

function stubDialogElement(): void {
  const proto = globalThis.HTMLDialogElement.prototype as HTMLDialogElement & {
    __sbStubbed?: boolean;
  };
  if (proto.__sbStubbed) return;
  proto.__sbStubbed = true;
  Object.defineProperty(proto, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
      this.setAttribute('open', '');
    }
  });
  Object.defineProperty(proto, 'close', {
    configurable: true,
    value(this: HTMLDialogElement, value?: string) {
      if (value !== undefined) this.returnValue = value;
      this.open = false;
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    }
  });
}

function makeWolStandbyNode(portStatus: 'up' | 'down' | 'unknown' = 'up'): TopologyNode {
  return {
    id: 'dev:A0:36:BC:AC:E5:1A',
    name: 'Franco-PC',
    type: 'host',
    ip: '192.168.88.250',
    mac: 'A0:36:BC:AC:E5:1A',
    status: 'down',
    source: 'anchored_wol',
    saved: true,
    alert_mode: 'normal',
    wol_enabled: true,
    wol_standby: true,
    anchored_port: {
      switch_id: 'switch',
      if_index: 5,
      port_label: 'Ether 5',
      last_fdb_ts: 1000,
      last_speed_mbps: 1000,
      port_status: portStatus,
      port_speed_mbps: portStatus === 'up' ? 100 : null
    }
  };
}

describe('Option F anchoring UI & native <dialog> WoL modal', () => {
  beforeEach(() => {
    stubDialogElement();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps anchored online and wol_standby hosts in live colors and primary group', () => {
    const anchoredSnmp: TopologyNode = {
      id: 'dev:24:5E:BE:41:1C:DE',
      name: 'NAS Franco',
      type: 'host',
      status: 'up',
      source: 'anchored+snmpv3'
    };
    const wolNode = makeWolStandbyNode('up');

    expect(nodeColor(anchoredSnmp)).toBe('#16a34a');
    expect(isInactiveOrArpHost(anchoredSnmp)).toBe(false);
    expect(nodeColor(wolNode)).toBe('#06b6d4');
    expect(isInactiveOrArpHost(wolNode)).toBe(false);
  });

  it('renders native <dialog> without role=dialog, focuses Cancel, shows port-down warning, and handles confirm/errors', async () => {
    const root = document.createElement('div');
    root.className = 'sb-topo-root';
    document.body.appendChild(root);

    const node = makeWolStandbyNode('down');
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(new WolHttpError(429, 'Cooldown 20s'))
      .mockResolvedValueOnce({
        ok: true,
        node_id: node.id,
        mac: node.mac ?? '',
        broadcast_addr: '192.168.88.255',
        cooldown_sec: 20
      });

    const promise = openWolConfirmModal({ root, node, onConfirm });
    const dialog = root.querySelector<HTMLDialogElement>('dialog.sb-wol-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('role')).toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBeNull();
    expect(dialog?.getAttribute('closedby')).toBe('any');
    expect(document.activeElement?.textContent).toBe('Cancelar');
    expect(dialog?.querySelector('.sb-wol-warning')?.textContent).toContain('Sin enlace físico');
    expect(dialog?.querySelector('[role="status"]')).toBeNull();

    const confirmBtn = dialog?.querySelector<HTMLButtonElement>('.sb-wol-btn-confirm');
    expect(confirmBtn?.disabled).toBe(false);
    confirmBtn?.click();
    await vi.waitFor(() => {
      expect(confirmBtn?.disabled).toBe(false);
      expect(confirmBtn?.textContent).toBe('Enviar Magic Packet');
      expect(dialog?.querySelector('[role="alert"]')).toBeNull();
      expect(dialog?.open).toBe(true);
    });

    confirmBtn?.click();
    const confirmed = await promise;
    expect(confirmed).toBe(true);
    expect(root.querySelector('dialog.sb-wol-dialog')).toBeNull();
  });

  it('handles keyboard activation and stopPropagation on Option F .sb-anchor-tab', () => {
    const layer = svgEl('g');
    document.body.appendChild(layer);
    const onWakeNode = vi.fn();
    const onSelectNode = vi.fn();
    const node = makeWolStandbyNode('up');

    renderTopologyNode(layer, node, { x: 0, y: 0 }, undefined, 0, 0, {
      expandedParents: new Set(),
      expandAllHosts: false,
      wolStates: new Map([[node.id, 'idle']]),
      onWakeNode,
      isDragging: () => false,
      shouldSelect: () => true,
      onSelectNode,
      onToggleExpand: () => {},
      onHoverNode: () => {},
      onLeaveNode: () => {}
    });

    const tab = layer.querySelector<SVGGElement>('.sb-anchor-tab-interactive');
    expect(tab).not.toBeNull();
    expect(tab?.getAttribute('role')).toBe('button');
    expect(tab?.getAttribute('data-no-pan')).toBe('1');
    expect(tab?.textContent).toContain('WOL 100M');

    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    tab?.dispatchEvent(enterEv);
    expect(onWakeNode).toHaveBeenCalledTimes(1);
    expect(onSelectNode).not.toHaveBeenCalled();

    const spaceEv = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    tab?.dispatchEvent(spaceEv);
    expect(spaceEv.defaultPrevented).toBe(true);
    expect(onWakeNode).toHaveBeenCalledTimes(2);
  });

  it('places the Wake-on-LAN slot above ESTADO Y ALERTAS in the detail panel', () => {
    const panel = document.createElement('aside');
    const node = makeWolStandbyNode('up');
    renderDetailPanel(
      panel,
      node,
      undefined,
      () => {},
      vi.fn().mockResolvedValue(true),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      {
        wolState: 'idle',
        onSaveWolEnabled: vi.fn().mockResolvedValue(true),
        onWakeNode: vi.fn()
      }
    );
    const wolSlot = panel.querySelector('.sb-dp-wol-slot');
    const alertsSlot = panel.querySelector('.sb-dp-alerts-slot');
    expect(wolSlot).not.toBeNull();
    expect(alertsSlot).not.toBeNull();
    expect(wolSlot!.compareDocumentPosition(alertsSlot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );

    // Toggling wol_enabled=true on an existing offline ARP detail session must mount Despertar (WoL)
    const arpBase: TopologyNode = {
      id: 'dev:00:45:E2:D2:64:57',
      name: '192.168.88.36',
      type: 'host',
      ip: '192.168.88.36',
      mac: '00:45:E2:D2:64:57',
      status: 'arp',
      source: 'arp_fallback',
      wol_enabled: false
    };
    const opts = {
      wolState: 'idle' as const,
      onSaveWolEnabled: vi.fn().mockResolvedValue(true),
      onWakeNode: vi.fn()
    };
    const wakePanel = document.createElement('aside');
    renderDetailPanel(
      wakePanel,
      arpBase,
      undefined,
      vi.fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      opts
    );
    expect(wakePanel.querySelector('#sb-dp-panel-info .sb-dp-wol-btn')).toBeNull();
    renderDetailPanel(
      wakePanel,
      { ...arpBase, wol_enabled: true },
      undefined,
      vi.fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      undefined,
      opts
    );
    expect(wakePanel.querySelector('#sb-dp-panel-info .sb-dp-wol-btn')?.textContent).toContain(
      'Despertar (WoL)'
    );
  });

  it('shows interactive WOL badge on ARP-only wol_enabled node and read-only WOL badge on online node', () => {
    const arpWolNode: TopologyNode = {
      id: 'dev:24:5E:BE:41:1C:DE',
      name: 'NAS Franco',
      type: 'host',
      ip: '192.168.88.200',
      mac: '24:5E:BE:41:1C:DE',
      status: 'arp',
      source: 'arp_fallback',
      wol_enabled: true
    };
    const onWakeNode = vi.fn();
    const layer = svgEl('g');
    renderTopologyNode(layer, arpWolNode, { x: 0, y: 0 }, undefined, 0, 0, {
      expandedParents: new Set(),
      expandAllHosts: false,
      onWakeNode,
      isDragging: () => false,
      shouldSelect: () => true,
      onSelectNode: () => {},
      onToggleExpand: () => {},
      onHoverNode: () => {},
      onLeaveNode: () => {}
    });
    const arpTab = layer.querySelector('.sb-anchor-tab-interactive');
    expect(arpTab).not.toBeNull();
    expect(arpTab?.textContent).toContain('WOL');

    const onlineWolNode: TopologyNode = {
      ...arpWolNode,
      status: 'up',
      source: 'fdb+arp'
    };
    const standalone = renderStandaloneNodeCardSvg(onlineWolNode);
    const onlineTab = standalone.querySelector('.sb-anchor-tab');
    expect(onlineTab).not.toBeNull();
    expect(onlineTab?.classList.contains('sb-anchor-tab-interactive')).toBe(false);
    expect(onlineTab?.textContent).toContain('WOL');
  });

  it('marks the visible SVG WOL pill rect and recovers the modal stack if showModal throws', async () => {
    const layer = svgEl('g');
    const node = makeWolStandbyNode('up');
    renderTopologyNode(layer, node, { x: 0, y: 0 }, undefined, 0, 0, {
      expandedParents: new Set(),
      expandAllHosts: false,
      wolStates: new Map([[node.id, 'idle']]),
      onWakeNode: vi.fn(),
      isDragging: () => false,
      shouldSelect: () => true,
      onSelectNode: () => {},
      onToggleExpand: () => {},
      onHoverNode: () => {},
      onLeaveNode: () => {}
    });
    expect(layer.querySelector('.sb-anchor-tab-interactive .sb-anchor-tab-pill')).not.toBeNull();

    const root = document.createElement('div');
    root.className = 'sb-topo-root';
    document.body.appendChild(root);

    const origShowModal = globalThis.HTMLDialogElement.prototype.showModal;
    let calls = 0;
    Object.defineProperty(globalThis.HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        calls += 1;
        if (calls === 1) throw new Error('showModal blocked');
        this.open = true;
        this.setAttribute('open', '');
      }
    });
    try {
      const firstResult = await openWolConfirmModal({
        root,
        node,
        onConfirm: vi.fn()
      });
      expect(firstResult).toBe(false);
      expect(root.querySelector('dialog.sb-wol-dialog')).toBeNull();

      const secondPromise = openWolConfirmModal({
        root,
        node,
        onConfirm: vi.fn()
      });
      const dialog = root.querySelector<HTMLDialogElement>('dialog.sb-wol-dialog');
      expect(dialog).not.toBeNull();
      dialog?.close('cancel');
      await expect(secondPromise).resolves.toBe(false);
    } finally {
      Object.defineProperty(globalThis.HTMLDialogElement.prototype, 'showModal', {
        configurable: true,
        value: origShowModal
      });
    }
  });

  it('opens cleanly on plain HTTP LAN origins where crypto.randomUUID is unavailable', async () => {
    const root = document.createElement('div');
    root.className = 'sb-topo-root';
    document.body.appendChild(root);
    const node = makeWolStandbyNode('up');

    const prevCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {}
    });
    try {
      const promise = openWolConfirmModal({
        root,
        node,
        onConfirm: vi.fn()
      });
      const dialog = root.querySelector<HTMLDialogElement>('dialog.sb-wol-dialog');
      expect(dialog).not.toBeNull();
      dialog?.close('cancel');
      await expect(promise).resolves.toBe(false);
    } finally {
      if (prevCrypto) {
        Object.defineProperty(globalThis, 'crypto', prevCrypto);
      } else {
        Reflect.deleteProperty(globalThis, 'crypto');
      }
    }
  });
});
