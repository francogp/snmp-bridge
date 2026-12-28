import { describe, expect, it } from 'vite-plus/test';

import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { computeLayout, type NodePosition } from '../src/ui/layout.ts';
import { WAN_LATERAL_OFFSET_X, placeWanNodes } from '../src/ui/layoutAnchors.ts';
import { nodeSize } from '../src/ui/nodeGeometry.ts';
import { computeWanLabelPosition } from '../src/ui/rendererLinkLabels.ts';
import { buildLinkPath } from '../src/ui/rendererLinkPaths.ts';

describe('lateral WAN layout for downstream routers', () => {
  it('places WAN cards to the left of all routers without sibling overlap', () => {
    const nodes: TopologyNode[] = [
      { id: 'rRoot', name: 'Internet-ITT', type: 'router', status: 'up' },
      { id: 'wan:rRoot:isp', name: 'ISP-1', type: 'wan', status: 'up' },
      { id: 'sw', name: 'Switch-ITT', type: 'switch', status: 'up' },
      { id: 'swLeft', name: 'Desarrollo-IT', type: 'switch', status: 'up' },
      { id: 'rDown', name: 'OFI-CEVT-001361', type: 'router', status: 'up' },
      { id: 'wan:rDown:1', name: 'SFP-1-WAN', type: 'wan', status: 'up' },
      { id: 'wan:rDown:2', name: 'WAN-Bridge', type: 'wan', status: 'up' }
    ];
    const links: TopologyLink[] = [
      { source: 'wan:rRoot:isp', target: 'rRoot', status: 'up' },
      { source: 'rRoot', target: 'sw', label: 'Port7', status: 'up' },
      { source: 'sw', target: 'swLeft', label: 'SFP1', status: 'up' },
      { source: 'sw', target: 'rDown', label: 'SFP2', status: 'up' },
      { source: 'wan:rDown:1', target: 'rDown', label: 'SFP-1-WAN', status: 'up' },
      { source: 'wan:rDown:2', target: 'rDown', label: 'WAN-Bridge', status: 'up' }
    ];

    const layout = computeLayout(nodes, links, new Set(['sw']), false);
    const rootPos = layout.positions.rRoot!;
    const rootWanPos = layout.positions['wan:rRoot:isp']!;
    expect(rootWanPos.lateralWan).toBe(true);
    expect(rootWanPos.x).toBeLessThan(rootPos.x);

    const downPos = layout.positions.rDown!;
    const downWan1 = layout.positions['wan:rDown:1']!;
    const downWan2 = layout.positions['wan:rDown:2']!;
    const swLeftPos = layout.positions.swLeft!;
    expect(downWan1.lateralWan).toBe(true);
    expect(downWan2.lateralWan).toBe(true);
    expect(downWan1.x).toBeLessThan(downPos.x);
    expect(downWan2.x).toBe(downWan1.x);
    expect(downWan2.y).toBeGreaterThan(downWan1.y);

    const rDownW = nodeSize(nodes.find((n) => n.id === 'rDown')!).w;
    const wan1W = nodeSize(nodes.find((n) => n.id === 'wan:rDown:1')!).w;
    const swLeftW = nodeSize(nodes.find((n) => n.id === 'swLeft')!).w;
    expect(downPos.x - rDownW / 2 - (downWan1.x + wan1W / 2)).toBe(WAN_LATERAL_OFFSET_X);
    expect(downWan1.x - wan1W / 2).toBeGreaterThan(swLeftPos.x + swLeftW / 2);

    const manualPositions = new Map<string, NodePosition>([
      ['rDown', { x: 500, y: 300 }],
      ['rRoot', { x: 500, y: 120 }]
    ]);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    placeWanNodes(
      nodes.filter((n) => n.type === 'wan'),
      nodes.filter((n) => n.type === 'router'),
      links,
      byId,
      manualPositions
    );
    expect(manualPositions.get('wan:rDown:1')?.lateralWan).toBe(true);
  });

  it('routes lateral WAN link horizontally from WAN right edge to router left edge', () => {
    const wanNode: TopologyNode = { id: 'wan:r:1', name: 'SFP-1-WAN', type: 'wan', status: 'up' };
    const routerNode: TopologyNode = { id: 'r', name: 'OFI-CEVT', type: 'router', status: 'up' };
    const srcW = nodeSize(wanNode).w;
    const srcH = nodeSize(wanNode).h;
    const tgtW = nodeSize(routerNode).w;
    const a = { x: 100, y: 200, lateralWan: true };
    const b = { x: 400, y: 200 };

    const { pathD } = buildLinkPath(a, b, wanNode, routerNode, false);
    expect(pathD).toBe(`M ${a.x + srcW / 2},${a.y} H ${b.x - tgtW / 2}`);

    const labelPos = computeWanLabelPosition(a, b, srcW, srcH, tgtW, true);
    expect(labelPos.x).toBe((a.x + srcW / 2 + b.x - tgtW / 2) / 2);
    expect(labelPos.y).toBe(a.y);

    const topLabelPos = computeWanLabelPosition({ x: 100, y: 60 }, b, srcW, srcH, tgtW, false);
    expect(topLabelPos.x).toBe(100);
    expect(topLabelPos.y).toBeGreaterThan(60 + srcH / 2);
  });
});
