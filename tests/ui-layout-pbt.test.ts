import * as fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';

import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { computeLayout } from '../src/ui/layout.ts';
import { nodeSize } from '../src/ui/nodeGeometry.ts';
import { buildLinkPath } from '../src/ui/rendererLinks.ts';
import { resolvePbtConfig } from './helpers/topologyArbitraries.ts';

const pbtCfg = resolvePbtConfig(100);

interface LayoutTreeInput {
  readonly switchCount: number;
  readonly hostCount: number;
  readonly expandAll: boolean;
}

const layoutTreeArb: fc.Arbitrary<LayoutTreeInput> = fc.record({
  switchCount: fc.integer({ min: 1, max: 5 }),
  hostCount: fc.integer({ min: 0, max: 6 }),
  expandAll: fc.boolean()
});

function buildUiGraph(input: LayoutTreeInput): {
  nodes: TopologyNode[];
  links: TopologyLink[];
} {
  const nodes: TopologyNode[] = [
    { id: 'r0', name: 'CORE-ROUTER', type: 'router', ip: '192.168.88.1', status: 'up' }
  ];
  const links: TopologyLink[] = [];
  for (let i = 0; i < input.switchCount; i++) {
    const swId = `sw${String(i)}`;
    nodes.push({
      id: swId,
      name: `SW-${String(i)}`,
      type: 'switch',
      ip: `192.168.88.${String(10 + i)}`,
      status: 'up'
    });
    links.push({ source: 'r0', target: swId, label: `SFP${String(i + 1)}`, status: 'up' });
  }
  for (let h = 0; h < input.hostCount; h++) {
    const hostId = `h${String(h)}`;
    const parentId = `sw${String(h % input.switchCount)}`;
    nodes.push({
      id: hostId,
      name: `HOST-${String(h)}`,
      type: 'host',
      ip: `192.168.88.${String(50 + h)}`,
      status: 'up'
    });
    links.push({ source: parentId, target: hostId, label: `Port${String(h + 1)}`, status: 'up' });
  }
  return { nodes, links };
}

describe('UI layout PBT — Layer 4b (geometric invariants G1-G3)', () => {
  it('produces finite coordinates and non-overlapping cards with >= 4px gap (G1, G3)', () => {
    fc.assert(
      fc.property(layoutTreeArb, (input) => {
        const { nodes, links } = buildUiGraph(input);
        const result = computeLayout(nodes, links, new Set<string>(), input.expandAll);
        const nodeById = new Map(nodes.map((n) => [n.id, n]));
        const rects: Array<{ id: string; x1: number; y1: number; x2: number; y2: number }> = [];

        for (const [id, pos] of Object.entries(result.positions)) {
          expect(Number.isFinite(pos.x), `Non-finite x for ${id}`).toBe(true);
          expect(Number.isFinite(pos.y), `Non-finite y for ${id}`).toBe(true);
          const n = nodeById.get(id);
          if (!n) continue;
          const sz = nodeSize(n);
          rects.push({
            id,
            x1: pos.x - sz.w / 2,
            y1: pos.y - sz.h / 2,
            x2: pos.x + sz.w / 2,
            y2: pos.y + sz.h / 2
          });
        }

        const minGap = 4;
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i];
            const b = rects[j];
            if (!a || !b) continue;
            const overlapsX = a.x1 < b.x2 + minGap && a.x2 + minGap > b.x1;
            const overlapsY = a.y1 < b.y2 + minGap && a.y2 + minGap > b.y1;
            expect(
              overlapsX && overlapsY,
              `Cards '${a.id}' and '${b.id}' overlap or violate ${String(minGap)}px gap`
            ).toBe(false);
          }
        }
      }),
      pbtCfg
    );
  });

  it('produces valid finite SVG link paths via buildLinkPath (G2)', () => {
    fc.assert(
      fc.property(layoutTreeArb, (input) => {
        const { nodes, links } = buildUiGraph(input);
        const result = computeLayout(nodes, links, new Set<string>(), input.expandAll);
        const nodeById = new Map(nodes.map((n) => [n.id, n]));
        for (const link of links) {
          const a = result.positions[link.source];
          const b = result.positions[link.target];
          if (!a || !b) continue;
          const { pathD, srcH, tgtH } = buildLinkPath(
            a,
            b,
            nodeById.get(link.source),
            nodeById.get(link.target),
            false
          );
          expect(pathD.startsWith('M ')).toBe(true);
          expect(pathD).not.toContain('NaN');
          expect(pathD).not.toContain('Infinity');
          expect(Number.isFinite(srcH) && srcH > 0).toBe(true);
          expect(Number.isFinite(tgtH) && tgtH > 0).toBe(true);
        }
      }),
      pbtCfg
    );
  });
});
