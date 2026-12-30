// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { TopologyNode, TopologyPayload } from '../src/shared/types.ts';
import { requestLocations } from '../src/ui/locationsApi.ts';
import { renderTopologySvg } from '../src/ui/renderer.ts';

function makeCallbacks(overrides?: Partial<Parameters<typeof renderTopologySvg>[2]>) {
  return {
    expandedParents: new Set<string>(),
    expandAllHosts: false,
    showStatusEar: true,
    selectedNodeId: null as string | null,
    isDragging: () => false,
    shouldSelect: () => true,
    onSelectNode: vi.fn(),
    onToggleExpand: vi.fn(),
    onHoverNode: vi.fn(),
    onLeaveNode: vi.fn(),
    onFitBounds: vi.fn(),
    ...overrides
  };
}

describe('ui/renderer keyed SVG reconciliation & phase sync', () => {
  it('reuses unchanged node DOM elements and replaces only changed nodes', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const data1: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'R1', type: 'router', status: 'up', cpu_pct: 10 },
        { id: 'sw1', name: 'SW1', type: 'switch', status: 'up', cpu_pct: 20 }
      ],
      links: [{ source: 'r1', target: 'sw1', status: 'up', label: 'ether2' }]
    };
    const cb = makeCallbacks();
    renderTopologySvg(svg, data1, cb);

    const r1First = svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]');
    const sw1First = svg.querySelector('.sb-layer-nodes > g[data-node-id="sw1"]');
    expect(r1First).not.toBeNull();
    expect(sw1First).not.toBeNull();

    // Identical render -> exact same DOM references
    renderTopologySvg(svg, data1, cb);
    expect(svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]')).toBe(r1First);
    expect(svg.querySelector('.sb-layer-nodes > g[data-node-id="sw1"]')).toBe(sw1First);

    // Update only sw1 metric -> r1 stays identical, sw1 is replaced
    const data2: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'R1', type: 'router', status: 'up', cpu_pct: 10 },
        { id: 'sw1', name: 'SW1', type: 'switch', status: 'up', cpu_pct: 55 }
      ],
      links: data1.links
    };
    renderTopologySvg(svg, data2, cb);
    expect(svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]')).toBe(r1First);
    expect(svg.querySelector('.sb-layer-nodes > g[data-node-id="sw1"]')).not.toBe(sw1First);
  });

  it('dispatches fresh node and incomingLink payloads on reused <g> elements (no stale closures)', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const onSelectNode = vi.fn();
    const cb = makeCallbacks({ onSelectNode });

    const data1: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'R1', type: 'router', status: 'up', last_seen_ts: 100 },
        { id: 'sw1', name: 'SW1', type: 'switch', status: 'up', last_seen_ts: 100 }
      ],
      links: [{ source: 'r1', target: 'sw1', status: 'up', label: 'ether2', rx_mbps: 1 }]
    };
    renderTopologySvg(svg, data1, cb);
    const sw1First = svg.querySelector('.sb-layer-nodes > g[data-node-id="sw1"]');

    const data2: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'R1', type: 'router', status: 'up', last_seen_ts: 200 },
        { id: 'sw1', name: 'SW1', type: 'switch', status: 'up', last_seen_ts: 200 }
      ],
      links: [{ source: 'r1', target: 'sw1', status: 'up', label: 'ether2', rx_mbps: 99 }]
    };
    renderTopologySvg(svg, data2, cb);
    const sw1Second = svg.querySelector('.sb-layer-nodes > g[data-node-id="sw1"]');
    expect(sw1Second).toBe(sw1First);

    sw1Second?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 5, clientY: 5 }));
    expect(onSelectNode).toHaveBeenCalledTimes(1);
    const [calledNode, calledLink] = onSelectNode.mock.calls[0] as [
      TopologyNode,
      { rx_mbps?: number } | undefined
    ];
    expect(calledNode.last_seen_ts).toBe(200);
    expect(calledLink?.rx_mbps).toBe(99);
  });

  it('sets negative phase-synced animation-delay on selection aura and keeps node <g> on select toggle', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const data: TopologyPayload = {
      nodes: [{ id: 'r1', name: 'R1', type: 'router', status: 'up', cpu_pct: 10 }],
      links: []
    };
    renderTopologySvg(svg, data, makeCallbacks({ selectedNodeId: 'r1' }));
    const r1El = svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]');
    const aura = svg.querySelector<SVGRectElement>('.sb-selection-aura');
    expect(aura).not.toBeNull();
    const delayMatch = /^-(\d+)ms$/.exec(aura?.style.animationDelay ?? '');
    expect(delayMatch).not.toBeNull();
    const delayMs = Number(delayMatch?.[1] ?? -1);
    expect(delayMs).toBeGreaterThanOrEqual(0);
    expect(delayMs).toBeLessThan(1600);

    // Deselect -> same <g> reused, aura removed
    renderTopologySvg(svg, data, makeCallbacks({ selectedNodeId: null }));
    expect(svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]')).toBe(r1El);
    expect(svg.querySelector('.sb-selection-aura')).toBeNull();
  });

  it('keeps stable hazardPatternId across renders so reused intruder cards stay valid', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const data: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'R1', type: 'router', status: 'up', is_intruder: true, saved: false }
      ],
      links: []
    };
    renderTopologySvg(svg, data, makeCallbacks());
    const pat1 = svg.querySelector('defs pattern')?.getAttribute('id');
    const node1 = svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]');
    expect(pat1).toBeTruthy();

    renderTopologySvg(svg, data, makeCallbacks());
    const pat2 = svg.querySelector('defs pattern')?.getAttribute('id');
    const node2 = svg.querySelector('.sb-layer-nodes > g[data-node-id="r1"]');
    expect(pat2).toBe(pat1);
    expect(node2).toBe(node1);
  });

  it('re-renders a node card when location_parent_name or location_name changes', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const router: TopologyNode = { id: 'r1', name: 'R1', type: 'router', status: 'up' };
    const first: TopologyPayload = {
      nodes: [
        router,
        {
          id: 'h1',
          name: 'honeypot.cevt.ar',
          type: 'host',
          status: 'up',
          location_id: 3,
          location_name: 'Franco',
          location_parent_name: 'Sistemas IT',
          location_path: 'Piso 3 → Sistemas IT → Franco'
        }
      ],
      links: [{ source: 'r1', target: 'h1', status: 'up', label: 'ether8' }]
    };
    renderTopologySvg(svg, first, makeCallbacks({ expandAllHosts: true }));
    const g1 = svg.querySelector('.sb-layer-nodes > g[data-node-id="h1"]');
    expect(g1?.querySelector('.sb-node-loc-pill')?.textContent).toContain('Sistemas … / Franco');

    const renamed: TopologyPayload = {
      nodes: [
        router,
        {
          id: 'h1',
          name: 'honeypot.cevt.ar',
          type: 'host',
          status: 'up',
          location_id: 3,
          location_name: 'Franco',
          location_parent_name: 'IT Core',
          location_path: 'Piso 3 → IT Core → Franco'
        }
      ],
      links: [{ source: 'r1', target: 'h1', status: 'up', label: 'ether8' }]
    };
    renderTopologySvg(svg, renamed, makeCallbacks({ expandAllHosts: true }));
    const g2 = svg.querySelector('.sb-layer-nodes > g[data-node-id="h1"]');
    expect(g2?.querySelector('.sb-node-loc-pill')?.textContent).toContain('IT Core / Franco');
  });

  it('renders B4 pill for root-only location and fails loudly on malformed API payload', async () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const data: TopologyPayload = {
      nodes: [
        { id: 'r1', name: 'R1', type: 'router', status: 'up' },
        {
          id: 'h1',
          name: 'honeypot.cevt.ar',
          type: 'host',
          status: 'up',
          location_id: 1,
          location_name: 'Piso 3',
          location_parent_name: null,
          location_path: 'Piso 3'
        }
      ],
      links: [{ source: 'r1', target: 'h1', status: 'up', label: 'ether8' }]
    };
    renderTopologySvg(svg, data, makeCallbacks({ expandAllHosts: true }));
    expect(svg.querySelector('.sb-node-loc-pill')?.textContent).toBe('Piso 3');

    const badFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ locations: 'not-an-array' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    await expect(requestLocations(badFetch, 'https://example.test')).rejects.toThrow(
      /Invalid locations payload/
    );
  });
});
