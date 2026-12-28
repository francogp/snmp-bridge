import { describe, expect, it } from 'vite-plus/test';

import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { ARP_HEADER_H, computeLayout, type NodePosition } from '../src/ui/layout.ts';
import { nodeSize, RACK_EAR_W } from '../src/ui/nodeGeometry.ts';

function makeNode(
  id: string,
  name: string,
  type: TopologyNode['type'],
  ip: string | null = null,
  status: TopologyNode['status'] = 'up'
): TopologyNode {
  return {
    id,
    name,
    type,
    ip,
    status
  };
}

function assertNoOverlaps(
  nodes: readonly TopologyNode[],
  positions: Readonly<Record<string, NodePosition>>
): void {
  const placed = nodes.filter((n) => positions[n.id] !== undefined);
  for (let i = 0; i < placed.length; i += 1) {
    const a = placed[i];
    const pa = a ? positions[a.id] : undefined;
    if (!a || !pa) continue;
    const sa = nodeSize(a);
    for (let j = i + 1; j < placed.length; j += 1) {
      const b = placed[j];
      const pb = b ? positions[b.id] : undefined;
      if (!b || !pb) continue;
      const sb = nodeSize(b);
      const overlapX = Math.abs(pa.x - pb.x) < (sa.w + sb.w) / 2;
      const overlapY = Math.abs(pa.y - pb.y) < (sa.h + sb.h) / 2;
      expect(
        overlapX && overlapY,
        `Overlap between ${a.id} (${String(pa.x)},${String(pa.y)}) and ${b.id} (${String(pb.x)},${String(pb.y)})`
      ).toBe(false);
    }
  }
}

function assertCorridorClear(
  parentPos: NodePosition,
  widePos: NodePosition,
  compactNodes: readonly TopologyNode[],
  positions: Readonly<Record<string, NodePosition>>
): void {
  for (const c of compactNodes) {
    const cp = positions[c.id];
    expect(cp).toBeDefined();
    if (!cp) continue;
    const sz = nodeSize(c);
    const inY = cp.y + sz.h / 2 > parentPos.y && cp.y - sz.h / 2 < widePos.y;
    if (!inY) continue;
    const hitsX = parentPos.x > cp.x - sz.w / 2 && parentPos.x < cp.x + sz.w / 2;
    expect(hitsX, `Corridor x=${String(parentPos.x)} crosses compact node ${c.id}`).toBe(false);
  }
}

function buildAsymmetricFixture(): {
  nodes: TopologyNode[];
  links: TopologyLink[];
  parentId: string;
  wideId: string;
  compactIds: string[];
} {
  const nodes: TopologyNode[] = [
    makeNode('switch:parent', 'Switch-ITT', 'switch', '192.168.88.3'),
    makeNode('router:wide', 'OFI-CEVT', 'router', '192.168.0.1'),
    makeNode('switch:c1', 'Dev-IT', 'switch', '192.168.88.2'),
    makeNode('switch:c2', 'Web-Srv', 'switch', '192.168.88.4'),
    makeNode('switch:c3', 'Tel-1', 'switch', '192.168.100.7'),
    makeNode('switch:c4', 'Tel-2', 'switch', '192.168.100.8')
  ];
  const links: TopologyLink[] = [
    { source: 'switch:parent', target: 'router:wide', status: 'up', label: 'SFP1' },
    { source: 'switch:parent', target: 'switch:c1', status: 'up', label: 'SFP2' },
    { source: 'switch:parent', target: 'switch:c2', status: 'up', label: 'SFP3' },
    { source: 'switch:parent', target: 'switch:c3', status: 'up', label: 'SFP10' },
    { source: 'switch:parent', target: 'switch:c4', status: 'up', label: 'SFP20' }
  ];
  for (let i = 1; i <= 6; i += 1) {
    const gid = `switch:g${String(i)}`;
    nodes.push(makeNode(gid, `Leaf-${String(i)}`, 'switch', `192.168.1.${String(10 + i)}`));
    links.push({ source: 'router:wide', target: gid, status: 'up', label: `P${String(i)}` });
  }
  return {
    nodes,
    links,
    parentId: 'switch:parent',
    wideId: 'router:wide',
    compactIds: ['switch:c1', 'switch:c2', 'switch:c3', 'switch:c4']
  };
}

describe('computeLayout generic sibling compaction', () => {
  it('places compact siblings in an upper split band and centers the wide subtree below', () => {
    const { nodes, links, parentId, wideId, compactIds } = buildAsymmetricFixture();
    const layout = computeLayout(nodes, links, new Set([parentId, wideId]), true);
    const parentPos = layout.positions[parentId];
    const widePos = layout.positions[wideId];
    expect(parentPos).toBeDefined();
    expect(widePos).toBeDefined();
    if (!parentPos || !widePos) return;

    const compactNodes = nodes.filter((n) => compactIds.includes(n.id));
    for (const c of compactNodes) {
      const cp = layout.positions[c.id];
      expect(cp).toBeDefined();
      if (!cp) continue;
      expect(cp.y).toBeLessThan(widePos.y);
    }

    expect(Math.abs(widePos.x - parentPos.x)).toBeLessThan(1);

    // Uncompacted single-row width would include wide (6 switches) + 4 compact siblings side by side.
    const wideOnlyLayout = computeLayout(
      nodes.filter((n) => !compactIds.includes(n.id)),
      links.filter((l) => !compactIds.includes(l.target)),
      new Set([parentId, wideId]),
      true
    );
    const compactOnlyWidth = compactNodes.reduce((sum, n) => sum + nodeSize(n).w + 32, 0);
    const uncompactedEstimate =
      wideOnlyLayout.bounds.maxX - wideOnlyLayout.bounds.minX + compactOnlyWidth;
    const actualWidth = layout.bounds.maxX - layout.bounds.minX;
    expect(actualWidth).toBeLessThan(uncompactedEstimate * 0.8);

    assertNoOverlaps(nodes, layout.positions);
    assertCorridorClear(parentPos, widePos, compactNodes, layout.positions);
  });

  it('keeps alignment and avoids overlaps when the wide child has lateralWan cards', () => {
    const { nodes, links, parentId, wideId, compactIds } = buildAsymmetricFixture();
    nodes.push(makeNode('wan:wide:1', 'WAN-1', 'wan', '181.98.22.146'));
    nodes.push(makeNode('wan:wide:2', 'WAN-2', 'wan', '181.98.22.147'));
    links.push({ source: 'wan:wide:1', target: wideId, status: 'up', label: 'SFP-1-WAN' });
    links.push({ source: 'wan:wide:2', target: wideId, status: 'up', label: 'WAN-Bridge' });

    const layout = computeLayout(nodes, links, new Set([parentId, wideId]), true);
    const parentPos = layout.positions[parentId];
    const widePos = layout.positions[wideId];
    expect(parentPos).toBeDefined();
    expect(widePos).toBeDefined();
    if (!parentPos || !widePos) return;

    expect(Math.abs(widePos.x - parentPos.x)).toBeLessThan(1);
    const compactNodes = nodes.filter((n) => compactIds.includes(n.id));
    assertNoOverlaps(nodes, layout.positions);
    assertCorridorClear(parentPos, widePos, compactNodes, layout.positions);
  });

  it('places parent direct hosts and arpSections in the upper band beside compact siblings when compacted', () => {
    const { nodes, links, parentId, wideId, compactIds } = buildAsymmetricFixture();
    nodes.push(makeNode('host:live1', 'Live-1', 'host', '192.168.88.50', 'up'));
    nodes.push(makeNode('host:arp1', 'Arp-1', 'host', '192.168.88.51', 'arp'));
    links.push({ source: parentId, target: 'host:live1', status: 'up' });
    links.push({ source: parentId, target: 'host:arp1', status: 'arp' });

    const layout = computeLayout(nodes, links, new Set([parentId, wideId]), true);
    const parentPos = layout.positions[parentId];
    const livePos = layout.positions['host:live1'];
    const widePos = layout.positions[wideId];
    expect(parentPos && livePos && widePos).toBeTruthy();
    if (!parentPos || !livePos || !widePos) return;

    // Hosts stay in the upper band above the wide subtree instead of stretching past its right edge.
    expect(livePos.y).toBeLessThan(widePos.y);
    const arpSec = layout.arpSections.find((s) => s.parentId === parentId);
    expect(arpSec).toBeDefined();
    if (arpSec) {
      expect(arpSec.y + ARP_HEADER_H).toBeLessThan(widePos.y);
    }

    expect(Math.abs(widePos.x - parentPos.x)).toBeLessThan(1);
    const compactNodes = nodes.filter((n) => compactIds.includes(n.id));
    assertNoOverlaps(nodes, layout.positions);
    assertCorridorClear(
      parentPos,
      widePos,
      [...compactNodes, ...nodes.filter((n) => n.id === 'host:live1')],
      layout.positions
    );
  });

  it('keeps direct hosts close above a single wide infra child (e.g. Internet-ITT -> Switch-ITT)', () => {
    const { nodes, links, parentId, wideId } = buildAsymmetricFixture();
    nodes.push(makeNode('router:edge', 'Internet-ITT', 'router', '192.168.88.1'));
    links.push({ source: 'router:edge', target: parentId, status: 'up', label: 'Port7' });
    for (let i = 1; i <= 4; i += 1) {
      const hid = `host:edge-${String(i)}`;
      nodes.push(makeNode(hid, `EdgeHost-${String(i)}`, 'host', `192.168.88.${String(100 + i)}`));
      links.push({ source: 'router:edge', target: hid, status: 'up', label: `ether${String(i)}` });
    }

    const layout = computeLayout(nodes, links, new Set(['router:edge', parentId, wideId]), true);
    const edgePos = layout.positions['router:edge'];
    const swPos = layout.positions[parentId];
    expect(edgePos && swPos).toBeTruthy();
    if (!edgePos || !swPos) return;

    expect(Math.abs(swPos.x - edgePos.x)).toBeLessThan(1);
    const edgeHosts = nodes.filter((n) => n.id.startsWith('host:edge-'));
    for (const h of edgeHosts) {
      const hp = layout.positions[h.id];
      expect(hp).toBeDefined();
      if (!hp) continue;
      expect(hp.y).toBeLessThan(swPos.y);
      expect(Math.abs(hp.x - edgePos.x)).toBeLessThan(600);
    }
    assertNoOverlaps(nodes, layout.positions);
    assertCorridorClear(edgePos, swPos, edgeHosts, layout.positions);
  });

  it('keeps homogeneous siblings on a single horizontal row without compacting', () => {
    const nodes: TopologyNode[] = [
      makeNode('switch:root', 'Core', 'switch', '192.168.0.1'),
      makeNode('switch:a', 'A', 'switch', '192.168.0.2'),
      makeNode('switch:b', 'B', 'switch', '192.168.0.3'),
      makeNode('switch:c', 'C', 'switch', '192.168.0.4'),
      makeNode('switch:d', 'D', 'switch', '192.168.0.5')
    ];
    const links: TopologyLink[] = ['switch:a', 'switch:b', 'switch:c', 'switch:d'].map((id) => ({
      source: 'switch:root',
      target: id,
      status: 'up'
    }));
    const layout = computeLayout(nodes, links, new Set(['switch:root']), true);
    const ys = ['switch:a', 'switch:b', 'switch:c', 'switch:d'].map(
      (id) => layout.positions[id]?.y
    );
    expect(new Set(ys).size).toBe(1);
    assertNoOverlaps(nodes, layout.positions);
  });

  it('preserves corridor alignment when the wide child is itself compacted and has direct hosts', () => {
    const { nodes, links, parentId, wideId, compactIds } = buildAsymmetricFixture();
    // Give the wide child direct hosts so its own centerOffsetX shifts relative to naive span/2.
    nodes.push(makeNode('host:w1', 'WideHost-1', 'host', '192.168.0.50', 'up'));
    nodes.push(makeNode('host:w2', 'WideHost-2', 'host', '192.168.0.51', 'up'));
    links.push({ source: wideId, target: 'host:w1', status: 'up' });
    links.push({ source: wideId, target: 'host:w2', status: 'up' });

    const layout = computeLayout(nodes, links, new Set([parentId, wideId]), true);
    const parentPos = layout.positions[parentId];
    const widePos = layout.positions[wideId];
    expect(parentPos && widePos).toBeTruthy();
    if (!parentPos || !widePos) return;

    expect(Math.abs(widePos.x - parentPos.x)).toBeLessThan(1);
    const compactNodes = nodes.filter((n) => compactIds.includes(n.id));
    assertNoOverlaps(nodes, layout.positions);
    assertCorridorClear(parentPos, widePos, compactNodes, layout.positions);
  });

  it('clears the right-side trust rack ear of col 0 before col 1 vertical host rail', () => {
    const parent = makeNode('switch:dev', 'Desarrollo-IT', 'switch', '192.168.88.2');
    const host0: TopologyNode = {
      ...makeNode('host:0', 'developer.cevt', 'host', '192.168.88.11', 'up'),
      saved: true
    };
    const host1: TopologyNode = {
      ...makeNode('host:1', '40:3F:8C:A1:08:95', 'host', null, 'up'),
      saved: true
    };
    const links: TopologyLink[] = [
      { source: parent.id, target: host0.id, status: 'up', label: 'Ether 1' },
      { source: parent.id, target: host1.id, status: 'up', label: 'Ether 5' }
    ];
    const layout = computeLayout([parent, host0, host1], links, new Set([parent.id]), true);
    const p0 = layout.positions[host0.id];
    const p1 = layout.positions[host1.id];
    expect(p0 && p1 && p1.railX !== undefined).toBeTruthy();
    if (!p0 || !p1 || p1.railX === undefined) return;
    // Right edge of col 0 including its RACK_EAR_W trust rack ear must stay strictly left of col 1 rail.
    const earRightEdge0 = p0.x + nodeSize(host0).w / 2 + RACK_EAR_W;
    expect(p1.railX).toBeGreaterThanOrEqual(earRightEdge0 + 10);
  });
});
